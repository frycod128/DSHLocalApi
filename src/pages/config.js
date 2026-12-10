/**
 * Config editor page (`/config`) for the local API relay.
 *
 * The page shows the effective relay settings and saves them through
 * `POST /_config`. The plugin-owned store is the only file written: the DSH
 * profile's `cordis.patch.yml` is never touched.
 */

import { shell } from './shell.js'

const CONFIG_BODY = `
<main>
  <section class="card">
    <h2>配置</h2>
    <p class="note">保存后写入插件自己的配置文件 <code>~/.dsh/localapi/config.json</code>（由本插件负责维护，不会改动 DSH 桌面主配置 <code>cordis.patch.yml</code>），并在进程内重新绑定监听。改动端口或路径前缀时，页面会自动跳到新地址。<br>输入框里显示的是当前生效的取值；清空某项再保存会删除这一覆盖项，回落到 Loader 行或内置默认值。</p>
    <form id="form" autocomplete="off">
      <div class="field number"><label for="port">端口</label><input id="port" name="port" type="number" min="0" max="65535" step="1"><div class="hint">0–65535，<code>0</code> 表示由系统分配（就地重绑时沿用当前端口）。修改后服务改在新端口监听，页面自动跳转。</div></div>
      <div class="field"><label for="basePath">路径前缀</label><input id="basePath" name="basePath" type="text" spellcheck="false"><div class="hint">base_url 的路径部分，例如 <code>/deepseekharness</code>。</div></div>
      <div class="field"><label for="apiKey">API 密钥</label><input id="apiKey" name="apiKey" type="text" spellcheck="false" class="mono"><div class="hint">精确模式（<code>exact</code>）下必须完全匹配的值；任意模式（默认 <code>any</code>）下只用作文档里的占位示例。清空则回落到 Loader 行或内置值。</div></div>
      <div class="field"><label for="apiKeyMode">密钥校验</label><select id="apiKeyMode" name="apiKeyMode"><option value="any">any（任意非空字符串均可）</option><option value="exact">exact（必须等于上面的密钥）</option></select><div class="hint">默认 <code>any</code>：任何非空的 <code>Authorization: Bearer …</code> 或 <code>x-api-key</code> 都放行；<code>exact</code> 才是精确匹配（要求密钥非空）。</div></div>
      <div class="field"><label for="modelMode">模型名匹配</label><select id="modelMode" name="modelMode"><option value="any">any（任意非空字符串，模型由 DSH 决定）</option><option value="exact">exact（必须在 DSH 的模型目录里）</option></select><div class="hint">默认 <code>any</code>：请求里的 <code>model</code> 只回显；<code>exact</code> 会按 DSH 模型目录校验，目录外的模型名返回 400 并列出可用 id。</div></div>
      <div class="field"><label for="workspacePath">工作区目录</label><input id="workspacePath" name="workspacePath" type="text" spellcheck="false" class="mono"><div class="hint">留空使用 DSH 默认工作区；填写时必须是已存在的绝对目录。</div></div>
      <div class="field"><label for="agentPreset">Agent 预设</label><input id="agentPreset" name="agentPreset" type="text" spellcheck="false"><div class="hint">留空使用 DSH 默认预设，例如 <code>standard</code>。</div></div>
      <div class="field"><label for="modelName">模型名（回显）</label><input id="modelName" name="modelName" type="text" spellcheck="false"><div class="hint">任意模式下请求未带 <code>model</code> 时回显它，也是没有模型目录时的列表项；实际模型始终由 DSH 会话决定。</div></div>
      <div class="field"><label for="sandboxMode">沙箱模式</label><select id="sandboxMode" name="sandboxMode"><option value="workspace-write">workspace-write（工作区内修改）</option><option value="read-only">read-only（只读）</option><option value="danger-full-access">danger-full-access（完全访问）</option></select><div class="hint">会话的沙箱模式；默认「工作区内修改」。</div></div>
      <div class="field"><label for="approvalPolicy">审批策略</label><select id="approvalPolicy" name="approvalPolicy"><option value="never">never（越权直接拒绝，适合后台）</option><option value="ask">ask（需要有人应答，否则失败关闭）</option></select><div class="hint">默认 <code>never</code>：无人值守时不等待审批。</div></div>
      <div class="field number"><label for="requestTimeoutMs">单次超时（ms）</label><input id="requestTimeoutMs" name="requestTimeoutMs" type="number" min="1000" step="1000"><div class="hint">超时会取消该回合并返回 504。</div></div>
      <div class="field number"><label for="maxBodyBytes">请求体上限（字节）</label><input id="maxBodyBytes" name="maxBodyBytes" type="number" min="1024" step="1024"><div class="hint">默认 16777216（16 MiB）；图片按 base64 计入，单张上限 10 MiB。</div></div>
      <div class="field number"><label for="maxConcurrentRuns">并发上限</label><input id="maxConcurrentRuns" name="maxConcurrentRuns" type="number" min="0" step="1"><div class="hint">同时运行的对话数，<code>0</code> 表示不限制。</div></div>
      <div class="field"><label for="logRequests">请求日志</label><select id="logRequests" name="logRequests"><option value="true">开启（每个请求一行 JSON）</option><option value="false">关闭</option></select><div class="hint">记录请求体与答复体（每侧最多 32 KiB），成功与失败都写一行；不记录会话中间过程。</div></div>
      <div class="field"><label for="logPath">日志路径</label><input id="logPath" name="logPath" type="text" spellcheck="false" class="mono"><div class="hint">留空写入 <code>~/.dsh/localapi/requests.jsonl</code>；超过大小后轮转为 <code>.1</code>。</div></div>
      <div class="field number"><label for="logMaxBytes">日志上限（字节）</label><input id="logMaxBytes" name="logMaxBytes" type="number" min="4096" step="4096"><div class="hint">超过后把当前文件改名为 <code>.1</code> 并重新开始，最小 4096，默认 8388608。</div></div>
      <div class="field"><label for="replyCache">回复缓存</label><select id="replyCache" name="replyCache"><option value="true">开启（相同输入直接回放）</option><option value="false">关闭</option></select><div class="hint">输入完全一致时直接返回历史答复，不再请求模型；匹配依据是拼接后的提示词与图片内容（不含 model 等字段）。</div></div>
      <div class="suboptions" id="cacheChildren"__CACHE_HIDDEN__>
        <p class="note">「回复缓存」的子选项：仅在回复缓存开启时可见可选；关闭回复缓存时它们不生效。</p>
        <div class="field"><label for="cachePath">缓存路径</label><input id="cachePath" name="cachePath" type="text" spellcheck="false" class="mono"__CACHE_DISABLED__><div class="hint">留空写入 <code>~/.dsh/localapi/cache.jsonl</code>；删除该文件即可清空缓存。</div></div>
        <div class="field number"><label for="cacheMaxEntries">缓存条数上限</label><input id="cacheMaxEntries" name="cacheMaxEntries" type="number" min="1" step="1"__CACHE_DISABLED__><div class="hint">超出后丢弃最久未命中的条目，默认 500。</div></div>
        <div class="field sub"><label for="cacheUnarchiveOnHit">命中时取消归档</label><select id="cacheUnarchiveOnHit" name="cacheUnarchiveOnHit"__CACHE_DISABLED__><option value="true">开启（命中时恢复为活跃对话）</option><option value="false">关闭</option></select><div class="hint">缓存命中的对话如果已被归档，命中时自动取消归档，让它重新出现在对话列表里。默认开启。</div></div>
        <div class="field sub"><label for="cacheRestoreMissingOnHit">命中时恢复缺失对话</label><select id="cacheRestoreMissingOnHit" name="cacheRestoreMissingOnHit"__CACHE_DISABLED__><option value="true">开启（不存在时重建该对话）</option><option value="false">关闭</option></select><div class="hint">命中缓存的对话已被删除、不存在或不合法而无法识别到对话列表时，用缓存里的提示词与答复重建一个对话。默认关闭；开启后重建的状态跟随上面的「命中时取消归档」：开启则恢复为活跃对话，关闭则恢复为归档状态。</div></div>
      </div>
      <div class="row" style="margin-top:16px">
        <button class="primary" id="save" type="submit">保存</button>
        <span class="msg" id="msg"></span>
      </div>
    </form>
  </section>
</main>`

const CONFIG_SCRIPT = `
const data = window.__LOCALAPI_DATA__ || {};
const config = data.config || {};
const $ = (id) => document.getElementById(id);
const FIELDS = ['port','basePath','apiKey','apiKeyMode','modelMode','workspacePath','agentPreset','modelName','sandboxMode','approvalPolicy','requestTimeoutMs','maxBodyBytes','maxConcurrentRuns','logRequests','logPath','logMaxBytes','replyCache','cachePath','cacheMaxEntries','cacheUnarchiveOnHit','cacheRestoreMissingOnHit'];
const NUMBERS = new Set(['port','requestTimeoutMs','maxBodyBytes','maxConcurrentRuns','logMaxBytes','cacheMaxEntries']);
const BOOLEANS = new Set(['logRequests','replyCache','cacheUnarchiveOnHit','cacheRestoreMissingOnHit']);
const CACHE_CHILDREN = ['cachePath','cacheMaxEntries','cacheUnarchiveOnHit','cacheRestoreMissingOnHit'];

for (const field of FIELDS) {
  const node = $(field);
  if (!node) continue;
  const value = config[field];
  node.value = value === undefined || value === null ? '' : String(value);
}

// The cache sub-options are visible and editable only while the reply cache is
// on. An empty value means "use the plugin default", which has the cache on.
function syncCacheChildren() {
  const enabled = $('replyCache').value !== 'false';
  const group = $('cacheChildren');
  if (group) group.hidden = !enabled;
  for (const field of CACHE_CHILDREN) {
    const node = $(field);
    if (node) node.disabled = !enabled;
  }
}
syncCacheChildren();
$('replyCache').addEventListener('change', syncCacheChildren);

function showMsg(text, kind) {
  const node = $('msg');
  node.textContent = text || '';
  node.className = 'msg' + (kind ? ' ' + kind : '');
}

function collect() {
  const values = {};
  for (const field of FIELDS) {
    const node = $(field);
    if (!node) continue;
    const raw = String(node.value).trim();
    // An empty field means "use the Loader row or the built-in default"; it is
    // not sent, so the saved store stops overriding that setting.
    if (raw === '') continue;
    values[field] = BOOLEANS.has(field) ? raw === 'true' : NUMBERS.has(field) ? Number(raw) : raw;
  }
  return values;
}

async function waitFor(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { mode: 'no-cors', cache: 'no-store' });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return false;
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('save');
  save.disabled = true;
  showMsg('保存中…', 'busy');
  try {
    const response = await fetch('/_config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(collect()),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      showMsg((value.error && value.error.message) || ('HTTP ' + response.status), 'bad');
      return;
    }
    const target = value.redirect || null;
    const originChanged = target !== null && new URL(target).origin !== location.origin;
    if (originChanged) {
      showMsg('已保存，等待新地址 ' + target + ' 就绪…', 'busy');
      const ready = await waitFor(target, 25000);
      if (ready) { location.replace(target); return; }
      showMsg('新地址未就绪：端口可能被占用或被其他实例占用。请改回原端口，或检查 DSH 日志。', 'bad');
      return;
    }
    showMsg('已保存，服务正在重新加载…', 'busy');
    const ready = await waitFor(location.origin + '/health', 25000);
    if (ready) { location.reload(); return; }
    showMsg('服务未在预期时间内恢复，请检查 DSH 日志或端口占用。', 'bad');
  } catch (error) {
    showMsg(String(error && error.message || error), 'bad');
  } finally {
    save.disabled = false;
  }
});
`

/**
 * Render the config editor.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {string} HTML document.
 */
export function configPage(options) {
  return renderConfigPage({
    config: {
      port: options.port,
      basePath: options.basePath,
      apiKey: options.apiKey,
      apiKeyMode: options.apiKeyMode,
      modelMode: options.modelMode,
      workspacePath: options.workspacePath ?? '',
      agentPreset: options.agentPreset ?? '',
      modelName: options.modelName ?? '',
      sandboxMode: options.sandboxMode,
      approvalPolicy: options.approvalPolicy,
      requestTimeoutMs: options.requestTimeoutMs,
      maxBodyBytes: options.maxBodyBytes,
      maxConcurrentRuns: options.maxConcurrentRuns,
      logRequests: options.logRequests,
      logPath: options.logPath,
      logMaxBytes: options.logMaxBytes,
      replyCache: options.replyCache,
      cachePath: options.cachePath,
      cacheMaxEntries: options.cacheMaxEntries,
      cacheUnarchiveOnHit: options.cacheUnarchiveOnHit,
      cacheRestoreMissingOnHit: options.cacheRestoreMissingOnHit,
    },
  })
}

/**
 * Render the config editor document.
 * @param {object} data Page data (`config` holds the effective settings).
 * @returns {string} HTML document.
 */
export function renderConfigPage(data) {
  const cacheOff = data?.config?.replyCache === false
  const body = CONFIG_BODY
    .replaceAll('__CACHE_HIDDEN__', cacheOff ? ' hidden' : '')
    .replaceAll('__CACHE_DISABLED__', cacheOff ? ' disabled' : '')
  return shell('本地 API 中转 · 配置', 'config', body, data, CONFIG_SCRIPT)
}
