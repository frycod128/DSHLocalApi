/**
 * Relay integration test.
 *
 * The plugin is imported as-is and bound to a real loopback listener; only the
 * Cordis host services (workspace registry, session controller, sessions) are
 * faked, so every assertion goes through the same HTTP path a client uses. The
 * reply cache, the request log, and the browser config console are covered.
 *
 * Run with: node --test test/
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { after } from 'node:test'
import vm from 'node:vm'

// os.homedir() reads these on every call; point it at a throwaway directory so
// the plugin never touches the real ~/.dsh/localapi state.
const home = await mkdtemp(join(tmpdir(), 'localapi-cache-test-'))
process.env.USERPROFILE = home
process.env.HOME = home

const { apply } = await import('../index.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The plugin-owned config store this test profile starts without. */
const storeFile = join(home, '.dsh', 'localapi', 'config.json')
/** Path of the faked first-use workspace a Host resolves when none is configured. */
const defaultWorkspacePath = join(home, 'default-workspace')

/** One fake Session with a scripted final answer, turn reason, and event log. */
function createSession() {
  return {
    answer: '',
    reason: 'completed',
    events: [],
    append(type, data, options) {
      this.events.push({ type, data, options })
    },
    snapshotEvents() {
      return [
        {
          type: 'assistant/message',
          data: {
            message: { content: [{ type: 'text', text: this.answer }] },
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          },
        },
        { type: 'turn/end', data: { reason: { kind: this.reason } } },
      ]
    },
  }
}

/**
 * Build a minimal Cordis-like context plus bookkeeping for assertions.
 * @param {{delayMs?: number}} [options] Prompt delay, used to overlap requests.
 */
function createHost(options = {}) {
  const sessions = new Map()
  const stored = new Set()
  const archived = new Set()
  const prompts = []
  const logs = []
  const cleanups = []
  let created = 0
  const persistence = {
    stat: async (sessionId) => {
      if (options.statError === true) throw new Error('storage unavailable')
      return stored.has(sessionId)
        ? { header: { id: sessionId }, formatStatus: 'current', revision: 'test' }
        : undefined
    },
  }
  const agentPresets = { defaultId: 'standard' }
  const defaultWorkspace = { id: 'ws-default', path: defaultWorkspacePath, title: 'default-workspace' }
  const ctx = {
    logger: {
      info(message) { logs.push(message) },
      warn() {},
      error() {},
    },
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'agentPresets') return agentPresets
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
      }
      if (name === 'workspaceController') {
        return {
          initializeDefault: async () => ({ workspace: { workspaceId: defaultWorkspace.id } }),
        }
      }
      return undefined
    },
    effect(register) { cleanups.push(register()) },
    sessions: { get: (id) => sessions.get(id), flush: async () => true },
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async (directory) => ({ id: 'ws-test', path: directory, title: 'test' }),
      get: (id) => {
        if (id === defaultWorkspace.id) return defaultWorkspace
        return id === 'ws-test' ? { id: 'ws-test', path: 'test', title: 'test' } : undefined
      },
      list: () => [],
      get archivedSessionIds() { return [...archived] },
      unarchiveSession: async (sessionId) => { archived.delete(sessionId) },
      archiveSession: async (sessionId) => { archived.add(sessionId) },
    },
    sessionController: {
      create: async (request = {}) => {
        created += 1
        const sessionId = typeof request.sessionId === 'string' && request.sessionId !== ''
          ? request.sessionId
          : `sess-${created}`
        sessions.set(sessionId, createSession())
        stored.add(sessionId)
        return { sessionId }
      },
      prompt: async ({ sessionId, content }) => {
        const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
        prompts.push(text)
        const session = sessions.get(sessionId)
        const truncate = text.startsWith('LONG:')
        session.reason = truncate ? 'max-tokens' : 'completed'
        session.answer = truncate ? '截断的答复' : `答：${text}`
        if (options.delayMs !== undefined) await sleep(options.delayMs)
      },
      wait: async ({ sessionId }) => {
        const session = sessions.get(sessionId)
        return {
          reason: 'completed',
          output: {
            records: [{
              type: 'event',
              event: {
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text: session.answer }] } },
              },
            }],
          },
        }
      },
      cancel: () => {},
    },
  }
  return {
    ctx,
    prompts,
    logs,
    sessions,
    createdCount: () => created,
    isArchived: (sessionId) => archived.has(sessionId),
    archive: (sessionId) => { archived.add(sessionId) },
    /** Forget a Session on both the live store and durable storage. */
    removeSession(sessionId) {
      sessions.delete(sessionId)
      stored.delete(sessionId)
    },
    async dispose() {
      for (const dispose of cleanups.reverse()) await dispose()
    },
  }
}

/**
 * Start the relay on an ephemeral loopback port.
 * @param {Record<string, unknown>} [config] Loader config overrides.
 */
async function startRelay(config = {}) {
  const host = createHost(config.__host)
  const loader = { ...config }
  delete loader.__host
  await apply(host.ctx, {
    port: 0,
    workspacePath: join(home, 'workspace'),
    logRequests: false,
    requestTimeoutMs: 20000,
    maxConcurrentRuns: 0,
    cachePath: join(home, 'cache.jsonl'),
    ...loader,
  })
  const line = host.logs.find((entry) => entry.includes('listening on http://127.0.0.1:'))
  const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(line ?? '')?.[1])
  assert.ok(Number.isInteger(port) && port > 0, `relay did not report a port: ${line}`)
  return { ...host, port }
}

/** POST one JSON request and read it back as JSON. */
async function request(port, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/deepseekharness${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test', ...headers },
    body: JSON.stringify(body),
  })
  return {
    status: response.status,
    cache: response.headers.get('x-dsh-cache'),
    sessionId: response.headers.get('x-dsh-session-id'),
    body: await response.json(),
  }
}

/**
 * Replace the plugin-owned config store before a relay starts.
 * @param {Record<string, unknown>} values Stored overrides.
 */
async function seedStore(values) {
  await mkdir(dirname(storeFile), { recursive: true })
  await writeFile(storeFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8')
}

/**
 * Read the plugin-owned config store.
 * @returns {Promise<Record<string, unknown>>} stored overrides.
 */
async function readStoreFile() {
  return JSON.parse(await readFile(storeFile, 'utf8'))
}

/**
 * Read the data block embedded in one console page.
 * @param {string} html Page markup.
 * @returns {Record<string, any>} page data.
 */
function pageData(html) {
  const match = /<script>window\.__LOCALAPI_DATA__ = ([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match !== null, 'the page carries its data block')
  return JSON.parse(match[1])
}

/**
 * Ask the OS for a loopback port that is free right now.
 * @returns {Promise<number>} port number.
 */
function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = net.createServer()
    probe.once('error', rejectPort)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolvePort(port))
    })
  })
}

/**
 * Wait until a predicate holds.
 * @param {() => boolean} predicate Condition to poll.
 * @param {number} [timeoutMs] Maximum wait.
 */
async function waitForCondition(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error('condition was not met in time')
}

/**
 * Wait until a file exists and is non-empty.
 * @param {string} path File to poll.
 * @returns {Promise<string>} file contents.
 */
async function waitForFile(path) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const text = await readFile(path, 'utf8').catch(() => undefined)
    if (typeof text === 'string' && text.trim() !== '') return text
    await sleep(25)
  }
  throw new Error(`${path} was not written in time`)
}

/**
 * Run the config page's inline script against a minimal DOM, so the browser
 * rules (gray placeholders, default select options, restore-defaults) can be
 * asserted without a browser. Only the APIs that script touches are faked.
 * @param {string} html Rendered config page.
 * @returns {{data: Record<string, any>, nodes: Map<string, Record<string, any>>, listeners: Map<string, Function>, requests: any[]}} mounted page.
 */
function mountConfigPage(html) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.equal(scripts.length, 2, 'the page carries a data block and one script')
  const data = JSON.parse(scripts[0].replace(/^window\.__LOCALAPI_DATA__ = /, ''))
  const nodes = new Map()
  const listeners = new Map()
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    if (nodes.has(id)) continue
    const tag = new RegExp(`<(\\w+)[^>]*\\bid="${id}"`).exec(html)?.[1]?.toUpperCase() ?? 'DIV'
    const inner = tag === 'SELECT'
      ? new RegExp(`<select[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html)?.[1] ?? ''
      : ''
    const options = [...inner.matchAll(/<option value="([^"]*)"/g)].map((match) => ({ value: match[1] }))
    nodes.set(id, {
      id,
      tagName: tag,
      value: '',
      placeholder: '',
      hidden: false,
      disabled: false,
      className: '',
      textContent: '',
      options,
      selectedIndex: options.length === 0 ? -1 : 0,
      addEventListener(type, handler) { listeners.set(`${id}:${type}`, handler) },
    })
  }
  const requests = []
  const sandbox = {
    window: { __LOCALAPI_DATA__: data },
    document: { getElementById: (id) => nodes.get(id) ?? null },
    location: { origin: 'http://127.0.0.1:1', reload() {} },
    fetch: async (url, init) => {
      requests.push({ url, init })
      return { ok: true, status: 200, json: async () => ({ ok: true, redirect: null }) }
    },
    setTimeout,
    console,
  }
  vm.runInNewContext(scripts[1], sandbox)
  return { data, nodes, listeners, requests }
}

const openAiBody = (content, extra = {}) => ({
  model: 'test-model',
  messages: [{ role: 'user', content }],
  ...extra,
})

test('an identical request replays the stored answer without a new conversation', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('你好'))
  assert.equal(first.status, 200)
  assert.equal(first.cache, null)
  assert.equal(first.body.choices[0].message.content, '答：你好')
  assert.equal(relay.prompts.length, 1)
  assert.equal(relay.createdCount(), 1)

  // A different model name and sampling values do not change the model input.
  const second = await request(relay.port, '/v1/chat/completions', openAiBody('你好', {
    model: 'another-model',
    temperature: 0.9,
    max_tokens: 64,
  }))
  assert.equal(second.status, 200)
  assert.equal(second.cache, 'hit')
  assert.equal(second.body.choices[0].message.content, '答：你好')
  assert.deepEqual(second.body.usage, first.body.usage)
  assert.equal(relay.prompts.length, 1, 'the cache hit must not run a conversation')
  assert.equal(relay.createdCount(), 1)
})

test('a different system prompt or user text is a miss', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const base = await request(relay.port, '/v1/chat/completions', openAiBody('同一个问题'))
  assert.equal(base.cache, null)

  const system = await request(relay.port, '/v1/chat/completions', {
    model: 'test-model',
    messages: [
      { role: 'system', content: '你是另一个助手' },
      { role: 'user', content: '同一个问题' },
    ],
  })
  assert.equal(system.cache, null)
  assert.equal(system.body.choices[0].message.content, '答：你是另一个助手\n\n同一个问题')

  const other = await request(relay.port, '/v1/chat/completions', openAiBody('另一个问题'))
  assert.equal(other.cache, null)
  assert.equal(relay.prompts.length, 3)
})

test('the Anthropic dialect shares the same cache', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  await request(relay.port, '/v1/chat/completions', openAiBody('共享缓存'))
  const anthropic = await request(relay.port, '/anthropic/v1/messages', {
    model: 'claude-test',
    max_tokens: 128,
    messages: [{ role: 'user', content: '共享缓存' }],
  })
  assert.equal(anthropic.status, 200)
  assert.equal(anthropic.cache, 'hit')
  assert.equal(anthropic.body.type, 'message')
  assert.equal(anthropic.body.content[0].text, '答：共享缓存')
  assert.equal(relay.prompts.length, 1)
})

test('a streaming request replays the cached text as SSE', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  await request(relay.port, '/v1/chat/completions', openAiBody('流式缓存'))
  const response = await fetch(`http://127.0.0.1:${relay.port}/deepseekharness/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    body: JSON.stringify(openAiBody('流式缓存', { stream: true, stream_options: { include_usage: true } })),
  })
  const text = await response.text()
  assert.equal(response.headers.get('x-dsh-cache'), 'hit')
  assert.ok(text.includes('答：流式缓存'))
  assert.ok(text.includes('[DONE]'))
  assert.equal(relay.prompts.length, 1)
})

test('identical concurrent requests share one run', async (t) => {
  const relay = await startRelay({ maxConcurrentRuns: 1, __host: { delayMs: 200 } })
  t.after(() => relay.dispose())

  const body = openAiBody('并发同一个问题')
  const first = request(relay.port, '/v1/chat/completions', body)
  await sleep(50)
  const second = request(relay.port, '/v1/chat/completions', body)
  const [a, b] = await Promise.all([first, second])

  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(a.body.choices[0].message.content, '答：并发同一个问题')
  assert.equal(b.body.choices[0].message.content, '答：并发同一个问题')
  assert.equal(relay.prompts.length, 1, 'only one conversation may run')
  assert.equal(relay.createdCount(), 1)
  assert.deepEqual([a.cache, b.cache].filter(Boolean), ['shared'])
})

test('the cache survives a restart', async (t) => {
  const cachePath = join(home, 'persist.jsonl')
  const first = await startRelay({ cachePath })
  await request(first.port, '/v1/chat/completions', openAiBody('重启后仍然命中'))
  await first.dispose()
  // The cache append is queued off the answer, so allow it to settle.
  await sleep(100)
  assert.equal(first.prompts.length, 1)

  const stored = await readFile(cachePath, 'utf8')
  assert.match(stored, /"v":1/)
  assert.match(stored, /重启后仍然命中/)

  const second = await startRelay({ cachePath })
  t.after(() => second.dispose())
  const hit = await request(second.port, '/v1/chat/completions', openAiBody('重启后仍然命中'))
  assert.equal(hit.cache, 'hit')
  assert.equal(hit.body.choices[0].message.content, '答：重启后仍然命中')
  assert.equal(second.prompts.length, 0, 'a restart must reuse the stored answer')
})

test('the oldest entries are evicted at cacheMaxEntries', async (t) => {
  const cachePath = join(home, 'bounded.jsonl')
  const first = await startRelay({ cachePath, cacheMaxEntries: 2 })
  await request(first.port, '/v1/chat/completions', openAiBody('第一条'))
  await request(first.port, '/v1/chat/completions', openAiBody('第二条'))
  await request(first.port, '/v1/chat/completions', openAiBody('第三条'))
  await first.dispose()
  await sleep(100)

  const second = await startRelay({ cachePath, cacheMaxEntries: 2 })
  t.after(() => second.dispose())
  assert.equal((await request(second.port, '/v1/chat/completions', openAiBody('第二条'))).cache, 'hit')
  assert.equal((await request(second.port, '/v1/chat/completions', openAiBody('第三条'))).cache, 'hit')
  assert.equal((await request(second.port, '/v1/chat/completions', openAiBody('第一条'))).cache, null)
  assert.equal(second.prompts.length, 1)
})

test('image bytes participate in the cache key', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const withImage = (data) => ({
    model: 'vision-model',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '比较这两张图' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
      ],
    }],
  })

  const first = await request(relay.port, '/v1/chat/completions', withImage(png))
  assert.equal(first.cache, null)
  const same = await request(relay.port, '/v1/chat/completions', withImage(png))
  assert.equal(same.cache, 'hit')
  const different = await request(relay.port, '/v1/chat/completions', withImage(`${png.replace(/=+$/, '')}AAAA`))
  assert.equal(different.cache, null)
  assert.equal(relay.prompts.length, 2)
  assert.equal(relay.createdCount(), 2)
})

test('a length-truncated answer is not cached', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('LONG:请写很长'))
  assert.equal(first.body.choices[0].finish_reason, 'length')
  const second = await request(relay.port, '/v1/chat/completions', openAiBody('LONG:请写很长'))
  assert.equal(second.cache, null)
  assert.equal(relay.prompts.length, 2)
})

test('replyCache: false disables replay', async (t) => {
  const relay = await startRelay({ replyCache: false })
  t.after(() => relay.dispose())

  await request(relay.port, '/v1/chat/completions', openAiBody('不缓存'))
  const second = await request(relay.port, '/v1/chat/completions', openAiBody('不缓存'))
  assert.equal(second.cache, null)
  assert.equal(relay.prompts.length, 2)
})

test('the console pages and /info expose the cache settings', async (t) => {
  const cachePath = join(home, 'shown.jsonl')
  const relay = await startRelay({ cachePath, cacheMaxEntries: 7 })
  t.after(() => relay.dispose())

  const config = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.ok(config.includes('id="replyCache"'))
  assert.ok(config.includes('id="cachePath"'))
  assert.ok(config.includes('id="cacheMaxEntries"'))
  assert.ok(config.includes('id="cacheChildren"'))
  assert.ok(config.includes('id="cacheUnarchiveOnHit"'))
  assert.ok(config.includes('id="cacheRestoreMissingOnHit"'))
  assert.ok(config.includes('id="cacheClearMissingField"'))
  assert.ok(config.includes('id="cacheClearMissingOnHit"'))
  assert.ok(config.includes('id="clearCache"'))
  // The button follows the entry-limit input inside the same cache child row.
  const limitAt = config.indexOf('id="cacheMaxEntries"')
  const clearAt = config.indexOf('id="clearCache"')
  assert.ok(limitAt > 0 && clearAt > limitAt, 'the clear button follows the entry limit')
  assert.ok(clearAt < config.indexOf('id="cacheUnarchiveOnHit"'), 'the button stays in the cache group')
  assert.ok(!config.includes('id="cacheChildren" hidden'), 'the sub-options show while the cache is on')
  // The clear sub-option is the restore option's child, so it shows while that
  // parent is off (the default).
  assert.ok(!config.includes('id="cacheClearMissingField" hidden'))
  assert.ok(!/id="cacheClearMissingOnHit"[^>]*disabled/.test(config))

  const info = await (await fetch(`http://127.0.0.1:${relay.port}/info`)).json()
  assert.equal(info.behavior.replyCache, cachePath)
  assert.equal(info.behavior.replyCacheUnarchiveOnHit, true)
  assert.equal(info.behavior.replyCacheRestoreMissingOnHit, false)
  assert.equal(info.behavior.replyCacheClearMissingOnHit, false)
  assert.equal(info.endpoints.cacheClear, '/_cache')
})

test('the cache sub-options are hidden and disabled while replyCache is off', async (t) => {
  const relay = await startRelay({ replyCache: false })
  t.after(() => relay.dispose())

  const config = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.match(config, /id="cacheChildren" hidden/)
  assert.match(config, /id="cachePath"[^>]*disabled/)
  assert.match(config, /id="cacheMaxEntries"[^>]*disabled/)
  assert.match(config, /id="clearCache"[^>]*disabled/)
  assert.match(config, /id="cacheUnarchiveOnHit"[^>]*disabled/)
  assert.match(config, /id="cacheRestoreMissingOnHit"[^>]*disabled/)
  assert.match(config, /id="cacheClearMissingField" hidden/)
  assert.match(config, /id="cacheClearMissingOnHit"[^>]*disabled/)

  const info = await (await fetch(`http://127.0.0.1:${relay.port}/info`)).json()
  assert.equal(info.behavior.replyCache, 'disabled')
  assert.equal(info.behavior.replyCacheUnarchiveOnHit, false)
  assert.equal(info.behavior.replyCacheRestoreMissingOnHit, false)
  assert.equal(info.behavior.replyCacheClearMissingOnHit, false)
})

test('the clear sub-option closes with its parent restore', async (t) => {
  const relay = await startRelay({ cacheRestoreMissingOnHit: true, cacheClearMissingOnHit: true })
  t.after(() => relay.dispose())

  const config = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.doesNotMatch(config, /id="cacheChildren" hidden/)
  assert.match(config, /id="cacheClearMissingField" hidden/)
  assert.match(config, /id="cacheClearMissingOnHit"[^>]*disabled/)

  // The parent owns the branch, so a child value stored next to it is reported
  // as not in force.
  const info = await (await fetch(`http://127.0.0.1:${relay.port}/info`)).json()
  assert.equal(info.behavior.replyCacheRestoreMissingOnHit, true)
  assert.equal(info.behavior.replyCacheClearMissingOnHit, false)
})

test('a cache hit unarchives its conversation by default', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('归档后仍然命中'))
  assert.equal(typeof first.sessionId, 'string')
  relay.archive(first.sessionId)
  assert.equal(relay.isArchived(first.sessionId), true)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('归档后仍然命中'))
  assert.equal(hit.cache, 'hit')
  assert.equal(hit.body.choices[0].message.content, '答：归档后仍然命中')
  assert.equal(relay.isArchived(first.sessionId), false, 'the hit must unarchive the conversation')
  assert.equal(relay.prompts.length, 1, 'the repair must not run a model')
  assert.equal(relay.createdCount(), 1)
})

test('cacheUnarchiveOnHit: false keeps an archived conversation archived', async (t) => {
  const relay = await startRelay({ cacheUnarchiveOnHit: false })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('保持归档'))
  relay.archive(first.sessionId)
  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('保持归档'))
  assert.equal(hit.cache, 'hit')
  assert.equal(relay.isArchived(first.sessionId), true)
  assert.equal(relay.prompts.length, 1)
})

test('cacheRestoreMissingOnHit is off by default, so a vanished conversation stays gone', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('被删除后不恢复'))
  relay.removeSession(first.sessionId)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('被删除后不恢复'))
  assert.equal(hit.cache, 'hit')
  assert.equal(hit.body.choices[0].message.content, '答：被删除后不恢复')
  assert.equal(relay.sessions.has(first.sessionId), false)
  assert.equal(relay.createdCount(), 1, 'the default must not rebuild the conversation')
})

test('a cache hit rebuilds a conversation that disappeared when enabled', async (t) => {
  const relay = await startRelay({ cacheRestoreMissingOnHit: true })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('重建这个对话'))
  relay.removeSession(first.sessionId)
  assert.equal(relay.sessions.has(first.sessionId), false)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('重建这个对话'))
  assert.equal(hit.cache, 'hit')
  assert.equal(hit.body.choices[0].message.content, '答：重建这个对话')
  assert.notEqual(hit.sessionId, first.sessionId, 'the rebuilt conversation gets a fresh identity')
  assert.equal(relay.createdCount(), 2, 'the hit must create one replacement conversation')
  assert.equal(relay.prompts.length, 1, 'rebuilding must not run a model')

  const restored = relay.sessions.get(hit.sessionId)
  assert.ok(restored !== undefined)
  const user = restored.events.find((event) => event.type === 'user/message')
  assert.equal(user.data.content[0].text, '重建这个对话')
  const assistant = restored.events.find((event) => event.type === 'assistant/message')
  assert.equal(assistant.data.message.content[0].text, '答：重建这个对话')
  assert.deepEqual(restored.events.map((event) => event.type), [
    'sandbox/mode', 'approval/policy', 'turn/start', 'step/start',
    'user/message', 'assistant/message', 'step/end', 'turn/end',
  ])
  assert.equal(relay.isArchived(hit.sessionId), false)

  // The repaired id is persisted, so the next hit addresses the rebuilt one.
  const again = await request(relay.port, '/v1/chat/completions', openAiBody('重建这个对话'))
  assert.equal(again.cache, 'hit')
  assert.equal(again.sessionId, hit.sessionId)
  assert.equal(relay.createdCount(), 2)
})

test('a rebuilt conversation is archived when unarchive-on-hit is off', async (t) => {
  const relay = await startRelay({ cacheUnarchiveOnHit: false, cacheRestoreMissingOnHit: true })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('重建到归档'))
  relay.removeSession(first.sessionId)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('重建到归档'))
  assert.equal(hit.cache, 'hit')
  assert.equal(relay.createdCount(), 2)
  assert.notEqual(hit.sessionId, first.sessionId)
  assert.equal(relay.sessions.has(hit.sessionId), true)
  assert.equal(relay.isArchived(hit.sessionId), true, 'the rebuilt conversation must stay archived')
})

test('an unreadable store never rebuilds a conversation', async (t) => {
  const relay = await startRelay({ cacheRestoreMissingOnHit: true, __host: { statError: true } })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('存储读不出来'))
  relay.removeSession(first.sessionId)

  // A storage failure is not proof of deletion: the hit must answer without
  // creating a duplicate conversation.
  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('存储读不出来'))
  assert.equal(hit.cache, 'hit')
  assert.equal(hit.body.choices[0].message.content, '答：存储读不出来')
  assert.equal(relay.createdCount(), 1)
})

test('cacheClearMissingOnHit drops a stale entry and answers as a miss', async (t) => {
  const cachePath = join(home, 'cleared.jsonl')
  const logPath = join(home, 'cleared-requests.jsonl')
  const relay = await startRelay({ cachePath, logPath, logRequests: true, cacheClearMissingOnHit: true })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('删掉后清缓存'))
  assert.equal(first.cache, null)
  assert.equal(typeof first.sessionId, 'string')
  relay.removeSession(first.sessionId)

  // The stale hit is answered as if the input had never been cached: the model
  // runs again and the response carries the new conversation.
  const second = await request(relay.port, '/v1/chat/completions', openAiBody('删掉后清缓存'))
  assert.equal(second.cache, null, 'a dropped entry must not answer as a hit')
  assert.notEqual(second.sessionId, first.sessionId)
  assert.equal(second.body.choices[0].message.content, '答：删掉后清缓存')
  assert.equal(relay.prompts.length, 2, 'the cleared hit must run the model again')
  assert.equal(relay.createdCount(), 2)

  // The fresh answer replaces the stale entry, so the next hit addresses it.
  const third = await request(relay.port, '/v1/chat/completions', openAiBody('删掉后清缓存'))
  assert.equal(third.cache, 'hit')
  assert.equal(third.sessionId, second.sessionId)
  assert.equal(relay.prompts.length, 2)

  await sleep(200)
  const stored = await readFile(cachePath, 'utf8')
  assert.equal(stored.includes(first.sessionId), false, 'the stale entry is gone from the cache file')
  assert.equal(stored.includes(second.sessionId), true)

  const records = (await readFile(logPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((record) => record.route === 'openai:chat')
  assert.equal(records[1].cache, undefined, 'the log must not call the dropped entry a hit')
  assert.equal(records[1].cacheRepair, 'cleared')
  assert.equal(records[1].status, 200)
})

test('cacheRestoreMissingOnHit wins over its clear sub-option', async (t) => {
  const relay = await startRelay({ cacheRestoreMissingOnHit: true, cacheClearMissingOnHit: true })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('父项优先'))
  relay.removeSession(first.sessionId)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('父项优先'))
  assert.equal(hit.cache, 'hit', 'rebuilding keeps the entry, so the hit still replays')
  assert.equal(hit.body.choices[0].message.content, '答：父项优先')
  assert.notEqual(hit.sessionId, first.sessionId)
  assert.equal(relay.createdCount(), 2)
  assert.equal(relay.prompts.length, 1, 'the rebuild must not run a model')

  const again = await request(relay.port, '/v1/chat/completions', openAiBody('父项优先'))
  assert.equal(again.cache, 'hit')
  assert.equal(again.sessionId, hit.sessionId, 'the rebuilt id stays cached')
  assert.equal(relay.createdCount(), 2)
})

test('an unreadable store never clears a cached entry', async (t) => {
  const relay = await startRelay({ cacheClearMissingOnHit: true, __host: { statError: true } })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('未知就不清了'))
  relay.removeSession(first.sessionId)

  const hit = await request(relay.port, '/v1/chat/completions', openAiBody('未知就不清了'))
  assert.equal(hit.cache, 'hit', 'an unknown conversation must not drop the entry')
  assert.equal(hit.body.choices[0].message.content, '答：未知就不清了')
  assert.equal(relay.createdCount(), 1)

  const again = await request(relay.port, '/v1/chat/completions', openAiBody('未知就不清了'))
  assert.equal(again.cache, 'hit')
  assert.equal(relay.prompts.length, 1)
})

test('the request log records what a cache hit repaired', async (t) => {
  const logPath = join(home, 'repairs.jsonl')
  const relay = await startRelay({ logRequests: true, logPath })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('记录修复'))
  relay.archive(first.sessionId)
  await request(relay.port, '/v1/chat/completions', openAiBody('记录修复'))
  await sleep(200)

  const records = (await readFile(logPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((record) => record.route === 'openai:chat')
  assert.equal(records[1].cache, 'hit')
  assert.equal(records[1].cacheRepair, 'unarchived')

  const view = await (await fetch(`http://127.0.0.1:${relay.port}/log?format=json&scope=api&limit=5`)).json()
  assert.equal(view.records[0].cacheRepair, 'unarchived')
})

test('the request log records cache hits while still answering normally', async (t) => {
  const logPath = join(home, 'requests.jsonl')
  const relay = await startRelay({ logRequests: true, logPath })
  t.after(() => relay.dispose())

  await request(relay.port, '/v1/chat/completions', openAiBody('记录缓存命中'))
  await request(relay.port, '/v1/chat/completions', openAiBody('记录缓存命中'))
  await sleep(200)

  const records = (await readFile(logPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((record) => record.route === 'openai:chat')
  assert.equal(records.length, 2)
  assert.equal(records[0].cache, undefined)
  assert.equal(records[1].cache, 'hit')
  assert.equal(typeof records[1].cacheKey, 'string')
  assert.equal(records[1].status, 200)
  assert.equal(records[1].ok, true)

  const view = await (await fetch(`http://127.0.0.1:${relay.port}/log?format=json&scope=api&limit=5`)).json()
  assert.equal(view.records[0].cache, 'hit')
})

test('the config page opens sub-option groups when their parent enables them', async (t) => {
  const relay = await startRelay({
    apiKeyMode: 'exact',
    modelMode: 'exact',
    sandboxMode: 'read-only',
    logRequests: true,
    replyCache: true,
  })
  t.after(() => relay.dispose())

  const html = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.doesNotMatch(html, /id="apiKeyChildren" hidden/)
  assert.doesNotMatch(html, /id="apiKey"[^>]*disabled/)
  assert.doesNotMatch(html, /id="agentPresetField" hidden/)
  assert.doesNotMatch(html, /id="agentPreset"[^>]*disabled/)
  assert.match(html, /id="approvalChildren" hidden/)
  assert.match(html, /id="approvalPolicy"[^>]*disabled/)
  assert.doesNotMatch(html, /id="logChildren" hidden/)
  assert.doesNotMatch(html, /id="logPath"[^>]*disabled/)
  assert.doesNotMatch(html, /id="logMaxBytes"[^>]*disabled/)
  assert.doesNotMatch(html, /id="clearLog"[^>]*disabled/)
  assert.doesNotMatch(html, /id="cacheChildren" hidden/)
  assert.doesNotMatch(html, /id="cachePath"[^>]*disabled/)
})

test('the config page keeps sub-option groups closed for any/off parents', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const html = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.match(html, /id="apiKeyChildren" hidden/)
  assert.match(html, /id="apiKey"[^>]*disabled/)
  assert.match(html, /id="agentPresetField" hidden/)
  assert.match(html, /id="agentPreset"[^>]*disabled/)
  assert.doesNotMatch(html, /id="approvalChildren" hidden/)
  assert.doesNotMatch(html, /id="approvalPolicy"[^>]*disabled/)
  assert.match(html, /id="logChildren" hidden/)
  assert.match(html, /id="logPath"[^>]*disabled/)
  assert.match(html, /id="logMaxBytes"[^>]*disabled/)
  assert.match(html, /id="clearLog"[^>]*disabled/)
  assert.doesNotMatch(html, /id="cacheChildren" hidden/)
})

test('the config page leaves unset settings blank and reports their actual value', async (t) => {
  const relay = await startRelay({ workspacePath: undefined })
  t.after(() => relay.dispose())

  const data = pageData(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())
  assert.deepEqual(data.config, {}, 'nothing is stored, so no field carries a value')
  assert.equal(data.actual.workspacePath, defaultWorkspacePath, 'the default workspace is resolved through DSH')
  assert.equal(data.actual.agentPreset, 'standard', 'the default preset is resolved through DSH')
  assert.equal(data.actual.modelName, 'deepseek-flash', 'the current model is resolved through DSH')
  assert.equal(data.actual.apiKey, 'sk-localapikey')
  assert.equal(data.actual.basePath, '/deepseekharness')
  assert.equal(data.actual.port, 0)
  assert.equal(data.actual.logRequests, false)
  assert.equal(data.actual.logPath, join(home, '.dsh', 'localapi', 'requests.jsonl'))
  assert.equal(data.actual.cachePath, join(home, 'cache.jsonl'))
})

test('the config page sends stored overrides and hides values equal to the defaults', async (t) => {
  await seedStore({
    port: 0,
    apiKey: 'sk-localapikey',
    sandboxMode: 'workspace-write',
    workspacePath: join(home, 'picked'),
    cacheRestoreMissingOnHit: true,
  })
  t.after(() => rm(storeFile, { force: true }))
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const data = pageData(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())
  assert.deepEqual(data.config, {
    workspacePath: join(home, 'picked'),
    cacheRestoreMissingOnHit: true,
  })
  // Values equal to the effective default stay unset and are shown in gray.
  assert.equal(data.actual.port, 0)
  assert.equal(data.actual.workspacePath, join(home, 'workspace'))
  assert.equal(data.actual.cacheRestoreMissingOnHit, false)
  assert.equal(data.actual.sandboxMode, 'workspace-write')
})

test('the config page renders unset fields as gray actual values and defaults restored', async (t) => {
  await seedStore({ workspacePath: join(home, 'picked') })
  t.after(() => rm(storeFile, { force: true }))
  const relay = await startRelay()
  t.after(() => relay.dispose())

  const page = mountConfigPage(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())

  // An unset text field is empty and shows the actual value in gray.
  assert.equal(page.nodes.get('port').value, '')
  assert.equal(page.nodes.get('port').placeholder, '0')
  assert.equal(page.nodes.get('basePath').value, '')
  assert.equal(page.nodes.get('basePath').placeholder, '/deepseekharness')
  assert.equal(page.nodes.get('apiKey').value, '')
  assert.equal(page.nodes.get('apiKey').placeholder, 'sk-localapikey')
  assert.equal(page.nodes.get('logPath').value, '')
  assert.equal(page.nodes.get('logPath').placeholder, join(home, '.dsh', 'localapi', 'requests.jsonl'))
  // A stored value is filled in; its placeholder still shows the actual default.
  assert.equal(page.nodes.get('workspacePath').value, join(home, 'picked'))
  assert.equal(page.nodes.get('workspacePath').placeholder, join(home, 'workspace'))
  // An unset select shows the actual option as selected.
  assert.equal(page.nodes.get('sandboxMode').value, 'workspace-write')
  assert.equal(page.nodes.get('replyCache').value, 'true')
  assert.equal(page.nodes.get('cacheRestoreMissingOnHit').value, 'false')
  assert.equal(page.nodes.get('cacheClearMissingOnHit').value, 'false')

  // "恢复默认" clears the text fields and selects the actual options.
  page.listeners.get('defaults:click')()
  assert.equal(page.nodes.get('workspacePath').value, '')
  assert.equal(page.nodes.get('replyCache').value, 'true')
  assert.equal(page.nodes.get('cacheRestoreMissingOnHit').value, 'false')
  assert.equal(page.nodes.get('cacheClearMissingOnHit').value, 'false')

  // Submitting sends typed values and select values; the server drops those
  // equal to the defaults, and clears the override the form no longer carries.
  page.nodes.get('cacheMaxEntries').value = '7'
  await page.listeners.get('form:submit')({ preventDefault() {} })
  assert.deepEqual(JSON.parse(page.requests[0].init.body), {
    apiKeyMode: 'any',
    modelMode: 'any',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'never',
    logRequests: false,
    replyCache: true,
    cacheUnarchiveOnHit: true,
    cacheRestoreMissingOnHit: false,
    cacheClearMissingOnHit: false,
    cacheMaxEntries: 7,
  })
})

test('the config page toggles sub-option groups with the parent select', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())
  const page = mountConfigPage(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())
  const hidden = (id) => page.nodes.get(id).hidden
  const disabled = (id) => page.nodes.get(id).disabled
  const change = (id, value) => {
    page.nodes.get(id).value = value
    page.listeners.get(`${id}:change`)()
  }

  // The key only matters for exact matching.
  assert.equal(hidden('apiKeyChildren'), true)
  assert.equal(disabled('apiKey'), true)
  change('apiKeyMode', 'exact')
  assert.equal(hidden('apiKeyChildren'), false)
  assert.equal(disabled('apiKey'), false)
  change('apiKeyMode', 'any')
  assert.equal(hidden('apiKeyChildren'), true)
  assert.equal(disabled('apiKey'), true)

  // The preset follows the model mode; the model echo stays visible.
  assert.equal(hidden('modelChildren'), false)
  assert.equal(hidden('agentPresetField'), true)
  assert.equal(disabled('agentPreset'), true)
  assert.equal(disabled('modelName'), false)
  change('modelMode', 'exact')
  assert.equal(hidden('agentPresetField'), false)
  assert.equal(disabled('agentPreset'), false)
  change('modelMode', 'any')
  assert.equal(hidden('agentPresetField'), true)

  // Approval only appears for the workspace-write sandbox.
  assert.equal(hidden('approvalChildren'), false)
  assert.equal(disabled('approvalPolicy'), false)
  change('sandboxMode', 'read-only')
  assert.equal(hidden('approvalChildren'), true)
  assert.equal(disabled('approvalPolicy'), true)
  change('sandboxMode', 'danger-full-access')
  assert.equal(hidden('approvalChildren'), true)
  change('sandboxMode', 'workspace-write')
  assert.equal(hidden('approvalChildren'), false)

  // Log file settings require the request log to be on.
  assert.equal(hidden('logChildren'), true)
  assert.equal(disabled('logPath'), true)
  assert.equal(disabled('logMaxBytes'), true)
  assert.equal(disabled('clearLog'), true)
  change('logRequests', 'true')
  assert.equal(hidden('logChildren'), false)
  assert.equal(disabled('logPath'), false)
  assert.equal(disabled('logMaxBytes'), false)
  assert.equal(disabled('clearLog'), false)

  // Cache path and limits join the existing children under replyCache.
  assert.equal(hidden('cacheChildren'), false)
  change('replyCache', 'false')
  assert.equal(hidden('cacheChildren'), true)
  for (const field of ['cachePath', 'cacheMaxEntries', 'clearCache', 'cacheUnarchiveOnHit', 'cacheRestoreMissingOnHit', 'cacheClearMissingOnHit']) {
    assert.equal(disabled(field), true)
  }
  change('replyCache', 'true')
  assert.equal(hidden('cacheChildren'), false)
  for (const field of ['cachePath', 'cacheMaxEntries', 'clearCache', 'cacheUnarchiveOnHit', 'cacheRestoreMissingOnHit']) {
    assert.equal(disabled(field), false)
  }

  // The nested clear sub-option needs both owners open: the cache group and its
  // own parent. Closing either one hides it and disables the select.
  assert.equal(hidden('cacheClearMissingField'), false)
  assert.equal(disabled('cacheClearMissingOnHit'), false)
  change('cacheRestoreMissingOnHit', 'true')
  assert.equal(hidden('cacheClearMissingField'), true)
  assert.equal(disabled('cacheClearMissingOnHit'), true)
  change('cacheRestoreMissingOnHit', 'false')
  assert.equal(hidden('cacheClearMissingField'), false)
  assert.equal(disabled('cacheClearMissingOnHit'), false)
  change('replyCache', 'false')
  assert.equal(hidden('cacheClearMissingField'), true)
  assert.equal(disabled('cacheClearMissingOnHit'), true)
  change('replyCache', 'true')
  assert.equal(hidden('cacheClearMissingField'), false)
  assert.equal(disabled('cacheClearMissingOnHit'), false)
})

test('the clear button beside the entry limit posts to the cache endpoint', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.dispose())
  const page = mountConfigPage(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())

  await page.listeners.get('clearCache:click')()
  assert.equal(page.requests.length, 1)
  assert.equal(page.requests[0].url, '/_cache')
  assert.equal(page.requests[0].init.method, 'POST')
  assert.equal(page.nodes.get('cacheMsg').className, 'msg ok')
  assert.equal(page.nodes.get('cacheMsg').textContent, '缓存已经是空的。')
  assert.equal(page.nodes.get('clearCache').disabled, false, 'the button is usable again')
})

test('POST /_cache deletes the cache file and forgets the indexed answers', async (t) => {
  const cachePath = join(home, 'clear-cache.jsonl')
  const relay = await startRelay({ cachePath })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('清空缓存'))
  assert.equal(first.status, 200)
  assert.equal(first.cache, null)
  await waitForFile(cachePath)

  const cleared = await fetch(`http://127.0.0.1:${relay.port}/_cache`, { method: 'POST' })
  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { ok: true, path: cachePath, dropped: 1, removed: true })
  await assert.rejects(readFile(cachePath, 'utf8'), { code: 'ENOENT' })

  // Clearing an empty cache is still a success, and a path in the body is never
  // used as the delete target.
  const otherPath = join(home, 'keep.jsonl')
  await writeFile(otherPath, 'keep\n', 'utf8')
  const empty = await fetch(`http://127.0.0.1:${relay.port}/_cache`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: otherPath }),
  })
  assert.deepEqual(await empty.json(), { ok: true, path: cachePath, dropped: 0, removed: false })
  assert.equal(await readFile(otherPath, 'utf8'), 'keep\n')

  // The index was emptied too, so the same input runs the model again.
  const second = await request(relay.port, '/v1/chat/completions', openAiBody('清空缓存'))
  assert.equal(second.cache, null)
  assert.equal(relay.prompts.length, 2)
})

test('POST /_cache rejects a cross-origin page', async (t) => {
  const cachePath = join(home, 'cross-origin.jsonl')
  const relay = await startRelay({ cachePath })
  t.after(() => relay.dispose())

  const response = await fetch(`http://127.0.0.1:${relay.port}/_cache`, {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
  })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, 'forbidden')
})

test('the config page offers a clear-log button beside the log size limit', async (t) => {
  const relay = await startRelay({ logRequests: true, logPath: join(home, 'shown-log.jsonl') })
  t.after(() => relay.dispose())

  const config = await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text()
  assert.ok(config.includes('id="clearLog"'))
  assert.ok(config.includes('id="logMsg"'))
  const limitAt = config.indexOf('id="logMaxBytes"')
  const clearAt = config.indexOf('id="clearLog"')
  assert.ok(limitAt > 0 && clearAt > limitAt, 'the clear button follows the log size limit')
  assert.ok(clearAt < config.indexOf('id="cacheChildren"'), 'the button stays in the log group')

  const info = await (await fetch(`http://127.0.0.1:${relay.port}/info`)).json()
  assert.equal(info.endpoints.logClear, '/_log')
})

test('the clear-log button posts to the log endpoint', async (t) => {
  const relay = await startRelay({ logRequests: true, logPath: join(home, 'mount-log.jsonl') })
  t.after(() => relay.dispose())
  const page = mountConfigPage(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())

  await page.listeners.get('clearLog:click')()
  assert.equal(page.requests.length, 1)
  assert.equal(page.requests[0].url, '/_log')
  assert.equal(page.requests[0].init.method, 'POST')
  assert.equal(page.nodes.get('logMsg').className, 'msg ok')
  assert.equal(page.nodes.get('logMsg').textContent, '日志已经是空的。')
  assert.equal(page.nodes.get('clearLog').disabled, false, 'the button is usable again')
})

test('POST /_log deletes the log and its rotated file without logging itself', async (t) => {
  const logPath = join(home, 'clear-log.jsonl')
  const relay = await startRelay({ logRequests: true, logPath, cachePath: join(home, 'clear-log-cache.jsonl') })
  t.after(() => relay.dispose())

  const first = await request(relay.port, '/v1/chat/completions', openAiBody('清空日志'))
  assert.equal(first.status, 200)
  const text = await waitForFile(logPath)
  // A rotated older file is cleared together with the current one.
  await writeFile(`${logPath}.1`, text, 'utf8')

  const cleared = await fetch(`http://127.0.0.1:${relay.port}/_log`, { method: 'POST' })
  assert.equal(cleared.status, 200)
  const body = await cleared.json()
  assert.equal(body.ok, true)
  assert.equal(body.path, logPath)
  assert.deepEqual(body.removed.map((file) => file.name).sort(), ['clear-log.jsonl', 'clear-log.jsonl.1'])
  assert.ok(body.bytes > 0)
  await assert.rejects(readFile(logPath, 'utf8'), { code: 'ENOENT' })
  await assert.rejects(readFile(`${logPath}.1`, 'utf8'), { code: 'ENOENT' })

  // The clear request itself is not recorded, so the log stays gone.
  await sleep(100)
  await assert.rejects(readFile(logPath, 'utf8'), { code: 'ENOENT' })

  // Clearing an empty log is still a success.
  const empty = await fetch(`http://127.0.0.1:${relay.port}/_log`, { method: 'POST' })
  assert.deepEqual(await empty.json(), { ok: true, path: logPath, removed: [], bytes: 0 })

  // Recording keeps working after the clear: only the next request is written.
  await request(relay.port, '/v1/chat/completions', openAiBody('清空日志后继续记录'))
  const reopened = await waitForFile(logPath)
  const lines = reopened.split('\n').filter((line) => line.trim() !== '')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).route, 'openai:chat')
})

test('POST /_log rejects a cross-origin page', async (t) => {
  const logPath = join(home, 'cross-origin-log.jsonl')
  await writeFile(logPath, 'keep\n', 'utf8')
  const relay = await startRelay({ logRequests: true, logPath })
  t.after(() => relay.dispose())

  const response = await fetch(`http://127.0.0.1:${relay.port}/_log`, {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
  })
  assert.equal(response.status, 403)
  assert.equal(await readFile(logPath, 'utf8'), 'keep\n')
})

test('saving keeps only overrides and falls back to the default layer', async (t) => {
  await seedStore({ workspacePath: join(home, 'picked'), cacheMaxEntries: 9 })
  t.after(() => rm(storeFile, { force: true }))
  const relay = await startRelay({ port: await freePort() })
  t.after(() => relay.dispose())

  const listening = () => relay.logs.filter((line) => line.includes('listening on http://127.0.0.1:')).length
  const before = listening()

  const response = await fetch(`http://127.0.0.1:${relay.port}/_config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      apiKeyMode: 'any',
      modelMode: 'any',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
      logRequests: false,
      replyCache: true,
      cacheUnarchiveOnHit: true,
      cacheRestoreMissingOnHit: false,
      cacheClearMissingOnHit: true,
      cacheMaxEntries: 7,
    }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).redirect, null)

  await waitForCondition(() => listening() > before)
  assert.deepEqual(
    await readStoreFile(),
    { cacheMaxEntries: 7, cacheClearMissingOnHit: true },
    'defaults and cleared fields are not persisted',
  )

  const page = pageData(await (await fetch(`http://127.0.0.1:${relay.port}/config`)).text())
  assert.deepEqual(page.config, { cacheMaxEntries: 7, cacheClearMissingOnHit: true })
  assert.equal(page.actual.cacheClearMissingOnHit, false, 'the stored child is shown, not the default')
  assert.equal(page.actual.workspacePath, join(home, 'workspace'), 'the cleared field falls back to the Loader row')

  // The reload resolved against the Loader row: its log/cache behaviour survives.
  const info = await (await fetch(`http://127.0.0.1:${relay.port}/info`)).json()
  assert.equal(info.behavior.requestLog, 'disabled')
  assert.equal(info.behavior.replyCache, join(home, 'cache.jsonl'))
  assert.equal(info.behavior.replyCacheClearMissingOnHit, true)
})

after(async () => {
  await rm(home, { recursive: true, force: true })
})
