/**
 * Connection-test page (`/`) for the local API relay.
 *
 * The markup shows the effective relay settings; the inline script fills it
 * from `window.__LOCALAPI_DATA__` and sends one real request to `/_test`.
 */

import { RelayError } from '../core/errors.js'
import { readJsonObject, sameOrigin, sendJson } from '../core/http.js'
import { deploymentModel } from '../core/models.js'
import { resolveWorkspace, runConversation } from '../core/session.js'
import { shell } from './shell.js'

const INDEX_BODY = `
<main>
  <section class="card">
    <div class="status" id="status"><span class="dot" id="dot"></span><span id="statusText">正在检查…</span><small id="statusHint"></small></div>
    <dl class="kv">
      <dt>base_url</dt><dd><div class="row"><code id="apiBase"></code><button class="link" id="copyBase" type="button">复制</button></div></dd>
      <dt>Claude 兼容</dt><dd><div class="row"><code id="anthropicBase"></code><button class="link" id="copyAnthropic" type="button">复制</button></div></dd>
      <dt>API 密钥</dt><dd id="apiKey"></dd>
      <dt>模型</dt><dd id="model"></dd>
      <dt>工作区</dt><dd id="workspace"></dd>
      <dt>权限</dt><dd id="permissions"></dd>
      <dt>并发 / 超时</dt><dd id="limits"></dd>
      <dt>请求日志</dt><dd id="logPath"></dd>
      <dt>回复缓存</dt><dd id="replyCache"></dd>
    </dl>
  </section>

  <section class="card">
    <h2>连接测试</h2>
    <p class="note">发送一条真实请求：会在默认工作区新建一个对话，运行结束后只返回最终答复。会话会保留在 DSH 的对话列表中。</p>
    <textarea id="prompt" spellcheck="false" placeholder="只回复两个字符：ok"></textarea>
    <div class="row" style="margin-top:10px">
      <button class="primary" id="run" type="button">发送测试请求</button>
      <button id="health" type="button">重新检查</button>
      <span class="msg" id="msg"></span>
    </div>
    <pre class="out" id="out"></pre>
    <div class="meta" id="meta"></div>
  </section>
</main>`

const INDEX_SCRIPT = `
const data = window.__LOCALAPI_DATA__ || {};
const $ = (id) => document.getElementById(id);
const setText = (id, value) => { $(id).textContent = value; };

setText('apiBase', data.apiBase || '');
setText('anthropicBase', data.anthropicBase || '');
$('apiKey').textContent = data.apiKey || '';
setText('workspace', data.workspace || '');
setText('model', data.model || '');
setText('permissions', data.permissions || '');
setText('limits', data.limits || '');
setText('logPath', data.logPath || '已关闭');
setText('replyCache', data.replyCache || '已关闭');
$('prompt').value = data.testPrompt || '只回复两个字符：ok';

function copyFrom(id, button) {
  const text = ($(id).textContent || '').trim();
  navigator.clipboard.writeText(text).then(() => {
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = '复制'; }, 1200);
  }).catch(() => {
    const range = document.createRange();
    range.selectNodeContents($(id));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

$('copyBase').addEventListener('click', () => copyFrom('apiBase', $('copyBase')));
$('copyAnthropic').addEventListener('click', () => copyFrom('anthropicBase', $('copyAnthropic')));

function setStatus(ok, text, hint) {
  $('dot').className = 'dot ' + (ok ? 'ok' : 'bad');
  $('statusText').textContent = text;
  $('statusHint').textContent = hint || '';
}

async function checkHealth() {
  try {
    const response = await fetch('/health', { cache: 'no-store' });
    const value = await response.json();
    setStatus(response.ok, response.ok ? '运行中' : '异常', value && value.version ? 'v' + value.version : '');
  } catch (error) {
    setStatus(false, '不可达', String(error && error.message || error));
  }
}
checkHealth();
$('health').addEventListener('click', () => { checkHealth(); showMsg('', ''); });

function showMsg(text, kind) {
  const node = $('msg');
  node.textContent = text || '';
  node.className = 'msg' + (kind ? ' ' + kind : '');
}

$('run').addEventListener('click', async () => {
  const prompt = $('prompt').value.trim();
  if (!prompt) { showMsg('请先填写测试内容', 'bad'); return; }
  $('run').disabled = true;
  $('out').textContent = '';
  $('meta').textContent = '';
  showMsg('运行中，可能需要几十秒…', 'busy');
  const started = Date.now();
  try {
    const response = await fetch('/_test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      showMsg((value.error && value.error.message) || ('HTTP ' + response.status), 'bad');
      return;
    }
    showMsg('成功', 'ok');
    $('out').textContent = value.content || '(空)';
    const parts = ['耗时 ' + (value.elapsedMs || 0) + ' ms'];
    if (value.sessionId) parts.push('会话 ' + value.sessionId);
    if (value.usage) parts.push('tokens ' + (value.usage.total_tokens || 0));
    if (value.model) parts.push('模型 ' + value.model);
    $('meta').textContent = parts.join(' · ');
  } catch (error) {
    showMsg(String(error && error.message || error), 'bad');
  } finally {
    $('run').disabled = false;
    showMsg($('msg').textContent, $('msg').className.replace('msg', '').trim());
  }
});
`

/**
 * Resolve the workspace for display without delaying the page for long.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string}} state Per-server cache.
 * @returns {Promise<{title?: string, path?: string, error?: string}>} display facts.
 */
export async function workspaceForDisplay(ctx, options, state) {
  try {
    const attempt = resolveWorkspace(ctx, options, state)
    // A late rejection after the display deadline must not become unhandled.
    attempt.catch(() => undefined)
    const workspace = await Promise.race([
      attempt,
      new Promise((resolveTimeout) => {
        const timer = setTimeout(() => resolveTimeout(undefined), 2500)
        timer.unref?.()
      }),
    ])
    if (workspace === undefined) return { error: '首次请求时自动解析' }
    return { title: workspace.title, path: workspace.path }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Render the connection-test page.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, port?: number}} state Per-server state.
 * @returns {Promise<string>} HTML document.
 */
export async function testPage(ctx, options, state) {
  const workspace = await workspaceForDisplay(ctx, options, state)
  const origin = `http://127.0.0.1:${state.port ?? options.port}${options.basePath}`
  return renderTestPage({
    apiBase: origin,
    anthropicBase: `${origin}/anthropic`,
    apiKey: options.apiKeyMode === 'any'
      ? '任意非空字符串均可（未校验）'
      : options.apiKey === 'sk-localapikey' ? 'sk-localapikey（精确匹配）' : '已设置（精确匹配，不显示）',
    workspace: workspace.error !== undefined ? workspace.error : `${workspace.title} — ${workspace.path}`,
    model: options.modelMode === 'any'
      ? `${deploymentModel(ctx, options)}（任意 model 名都回显，实际由 DSH 决定）`
      : `${deploymentModel(ctx, options)}（必须命中 DSH 模型目录）`,
    permissions: `${options.sandboxMode} · 审批 ${options.approvalPolicy}`,
    limits: `并发 ${options.maxConcurrentRuns === 0 ? '不限' : options.maxConcurrentRuns} · 超时 ${Math.round(options.requestTimeoutMs / 1000)} 秒`,
    logPath: options.logRequests
      ? (options.logPath === '' ? '~/.dsh/localapi/requests.jsonl' : options.logPath)
      : '已关闭（logRequests: false）',
    replyCache: options.replyCache
      ? `已开启 · ${options.cachePath === '' ? '~/.dsh/localapi/cache.jsonl' : options.cachePath}`
        + ` · 命中时取消归档 ${options.cacheUnarchiveOnHit ? '开' : '关'}`
        + ` · 命中时恢复缺失对话 ${options.cacheRestoreMissingOnHit ? '开' : '关'}`
        + (options.cacheRestoreMissingOnHit ? '' : ` · 同步缓存清除 ${options.cacheClearMissingOnHit ? '开' : '关'}`)
      : '已关闭（replyCache: false）',
    testPrompt: '只回复两个字符：ok',
  })
}

/**
 * Run one browser-triggered test conversation.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, port?: number}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response.
 */
export async function runTest(ctx, options, state, req, res) {
  if (!sameOrigin(req)) throw new RelayError(403, 'cross-origin request rejected', 'forbidden')
  const body = await readJsonObject(req, 64 * 1024)
  const prompt = typeof body.prompt === 'string' && body.prompt.trim() !== ''
    ? body.prompt.trim()
    : '只回复两个字符：ok'
  if (prompt.length > 4000) throw new RelayError(400, '测试内容过长（上限 4000 字符）', 'invalid_request')
  if (options.maxConcurrentRuns > 0 && state.running >= options.maxConcurrentRuns) {
    throw new RelayError(429, `当前已有 ${state.running} 个对话在运行，请稍后再试`, 'rate_limited')
  }

  const startedAt = Date.now()
  const controller = new AbortController()
  const onClose = () => {
    if (!controller.signal.aborted) {
      controller.abort(new RelayError(499, 'the client disconnected before the run finished', 'client_closed'))
    }
  }
  res.on('close', onClose)
  state.running += 1
  try {
    const result = await runConversation(
      ctx,
      options,
      state,
      [{ type: 'text', text: prompt }],
      controller.signal,
    )
    sendJson(res, 200, {
      ok: true,
      content: result.text,
      model: deploymentModel(ctx, options),
      sessionId: result.sessionId,
      elapsedMs: Date.now() - startedAt,
      usage: result.usage,
    })
  } finally {
    state.running -= 1
    res.off('close', onClose)
  }
}

/**
 * Render the connection-test page document.
 * @param {object} data Page data (base URL, key display, workspace, model, limits).
 * @returns {string} HTML document.
 */
export function renderTestPage(data) {
  return shell('本地 API 中转 · 连接测试', 'test', INDEX_BODY, data, INDEX_SCRIPT)
}
