/**
 * Config editor page (`/config`) for the local API relay.
 *
 * The form only carries the settings stored as overrides; every other field is
 * blank and shows the value actually in force as a gray placeholder, a select
 * instead shows the effective option. Settings that only matter for one parent
 * choice live in sub-option groups: the markup carries placeholder tokens that
 * `renderConfigPage` replaces with the effective parent state, so the first
 * paint already matches the inline script. The page saves through `POST
 * /_config`, and its "清空缓存" and "清空日志" buttons drop cached replies and the
 * request log through `POST /_cache` and `POST /_log`. The plugin-owned store is
 * the only file written by a save: the DSH profile's `cordis.patch.yml` is never
 * touched.
 */

import { resolve as resolvePath } from 'node:path'
import { deploymentModel } from '../core/models.js'
import { cacheTarget } from '../features/cache.js'
import { EDITABLE_KEYS, sameConfigValue } from '../features/config.js'
import { logTarget } from '../features/log.js'
import { workspaceForDisplay } from './console.js'
import { shell } from './shell.js'

const CONFIG_BODY = `
<main>
  <section class="card">
    <h2>配置</h2>
    <p class="note">保存后写入插件自己的配置文件 <code>~/.dsh/localapi/config.json</code>（由本插件负责维护，不会改动 DSH 桌面主配置 <code>cordis.patch.yml</code>），并在进程内重新绑定监听。改动端口或路径前缀时，页面会自动跳到新地址。<br>表单只回填已保存的覆盖项：留空的输入框里，灰色占位文字就是实际生效的取值；没有单独设置过的下拉框显示实际生效的选项。保存时留空的输入框和保持默认项的下拉框不会写入配置文件，所以清空某一项再保存就会回落到 Loader 行或内置默认值。</p>
    <form id="form" autocomplete="off">
      <div class="field number"><label for="port">端口</label><input id="port" name="port" type="number" min="0" max="65535" step="1"><div class="hint">0–65535，<code>0</code> 表示由系统分配（就地重绑时沿用当前端口）。改动后服务改在新端口监听，页面自动跳转；灰色字是配置里实际生效的取值。</div></div>
      <div class="field"><label for="basePath">路径前缀</label><input id="basePath" name="basePath" type="text" spellcheck="false"><div class="hint">base_url 的路径部分，例如 <code>/deepseekharness</code>；灰色字是当前实际前缀。</div></div>
      <div class="field"><label for="apiKeyMode">密钥校验</label><select id="apiKeyMode" name="apiKeyMode"><option value="any">any（任意非空字符串均可）</option><option value="exact">exact（必须等于下面的密钥）</option></select><div class="hint">默认 <code>any</code>：任何非空的 <code>Authorization: Bearer …</code> 或 <code>x-api-key</code> 都放行；<code>exact</code> 才是精确匹配（要求密钥非空）。</div></div>
      <div class="suboptions" id="apiKeyChildren"__APIKEY_HIDDEN__>
        <div class="field"><label for="apiKey">API 密钥</label><input id="apiKey" name="apiKey" type="text" spellcheck="false" class="mono"__APIKEY_DISABLED__><div class="hint">精确模式（<code>exact</code>）下必须完全匹配的值；任意模式（默认 <code>any</code>）下只用作文档里的占位示例。留空使用灰色字显示的实际默认值。</div></div>
      </div>
      <div class="field"><label for="modelMode">模型名匹配</label><select id="modelMode" name="modelMode"><option value="any">any（任意非空字符串，模型由 DSH 决定）</option><option value="exact">exact（必须在 DSH 的模型目录里）</option></select><div class="hint">默认 <code>any</code>：请求里的 <code>model</code> 只回显；<code>exact</code> 会按 DSH 模型目录校验，目录外的模型名返回 400 并列出可用 id。</div></div>
      <div class="suboptions" id="modelChildren">
        <div class="field" id="agentPresetField"__AGENTPRESET_HIDDEN__><label for="agentPreset">Agent 预设</label><input id="agentPreset" name="agentPreset" type="text" spellcheck="false"__AGENTPRESET_DISABLED__><div class="hint">留空使用 DSH 默认预设，灰色字是实际生效的预设 id。</div></div>
        <div class="field"><label for="modelName">模型名（回显）</label><input id="modelName" name="modelName" type="text" spellcheck="false"><div class="hint">留空回显 DSH 当前默认模型，灰色字即该模型；实际模型始终由 DSH 会话决定。</div></div>
      </div>
      <div class="field"><label for="workspacePath">工作区目录</label><input id="workspacePath" name="workspacePath" type="text" spellcheck="false" class="mono"><div class="hint">留空使用 DSH 默认工作区，灰色字就是 DSH 解析出的默认目录；填写时必须是已存在的绝对目录。</div></div>
      <div class="field"><label for="sandboxMode">沙箱模式</label><select id="sandboxMode" name="sandboxMode"><option value="workspace-write">workspace-write（工作区内修改）</option><option value="read-only">read-only（只读）</option><option value="danger-full-access">danger-full-access（完全访问）</option></select><div class="hint">会话的沙箱模式；默认「工作区内修改」，没有单独设置时下拉框显示实际生效的选项。</div></div>
      <div class="suboptions" id="approvalChildren"__APPROVAL_HIDDEN__>
        <div class="field"><label for="approvalPolicy">审批策略</label><select id="approvalPolicy" name="approvalPolicy"__APPROVAL_DISABLED__><option value="never">never（越权直接拒绝，适合后台）</option><option value="ask">ask（需要有人应答，否则失败关闭）</option></select><div class="hint">默认 <code>never</code>：无人值守时不等待审批。</div></div>
      </div>
      <div class="field number"><label for="requestTimeoutMs">单次超时（ms）</label><input id="requestTimeoutMs" name="requestTimeoutMs" type="number" min="1000" step="1000"><div class="hint">超时会取消该回合并返回 504；灰色字是当前实际超时。</div></div>
      <div class="field number"><label for="maxBodyBytes">请求体上限（字节）</label><input id="maxBodyBytes" name="maxBodyBytes" type="number" min="1024" step="1024"><div class="hint">默认 16777216（16 MiB）；图片按 base64 计入，单张上限 10 MiB。</div></div>
      <div class="field number"><label for="maxConcurrentRuns">并发上限</label><input id="maxConcurrentRuns" name="maxConcurrentRuns" type="number" min="0" step="1"><div class="hint">同时运行的对话数，<code>0</code> 表示不限制。</div></div>
      <div class="field"><label for="logRequests">请求日志</label><select id="logRequests" name="logRequests"><option value="true">开启（每个请求一行 JSON）</option><option value="false">关闭</option></select><div class="hint">记录请求体与答复体（每侧最多 32 KiB），成功与失败都写一行；不记录会话中间过程。</div></div>
      <div class="suboptions" id="logChildren"__LOGCHILDREN_HIDDEN__>
        <div class="field"><label for="logPath">日志路径</label><input id="logPath" name="logPath" type="text" spellcheck="false" class="mono"__LOGCHILDREN_DISABLED__><div class="hint">留空写入灰色字显示的实际日志文件（默认 <code>~/.dsh/localapi/requests.jsonl</code>）；超过大小后轮转为 <code>.1</code>。</div></div>
        <div class="field number"><label for="logMaxBytes">日志上限（字节）</label><div class="control"><input id="logMaxBytes" name="logMaxBytes" type="number" min="4096" step="4096"__LOGCHILDREN_DISABLED__><button id="clearLog" type="button" class="danger"__LOGCHILDREN_DISABLED__>清空日志</button></div><div class="hint">超过后把当前文件改名为 <code>.1</code> 并重新开始，最小 4096，默认 8388608。「清空日志」会删除当前日志文件与 <code>.1</code> 轮转文件，清空操作本身不记入日志。<span class="msg" id="logMsg" role="status"></span></div></div>
      </div>
      <div class="field"><label for="replyCache">回复缓存</label><select id="replyCache" name="replyCache"><option value="true">开启（相同输入直接回放）</option><option value="false">关闭</option></select><div class="hint">输入完全一致时直接返回历史答复，不再请求模型；匹配依据是拼接后的提示词与图片内容（不含 model 等字段）。</div></div>
      <div class="suboptions" id="cacheChildren"__CACHE_HIDDEN__>
        <p class="note">「回复缓存」的子选项：仅在回复缓存开启时可见可选；关闭回复缓存时它们不生效。</p>
        <div class="field"><label for="cachePath">缓存路径</label><input id="cachePath" name="cachePath" type="text" spellcheck="false" class="mono"__CACHE_DISABLED__><div class="hint">留空写入灰色字显示的实际缓存文件（默认 <code>~/.dsh/localapi/cache.jsonl</code>）；也可以直接删除该文件清空缓存。</div></div>
        <div class="field number"><label for="cacheMaxEntries">缓存条数上限</label><div class="control"><input id="cacheMaxEntries" name="cacheMaxEntries" type="number" min="1" step="1"__CACHE_DISABLED__><button id="clearCache" type="button" class="danger"__CACHE_DISABLED__>清空缓存</button></div><div class="hint">超出后丢弃最久未命中的条目，默认 500。「清空缓存」会删除当前生效的缓存文件并清空内存索引，之后的相同输入重新请求模型。<span class="msg" id="cacheMsg" role="status"></span></div></div>
        <div class="field sub"><label for="cacheUnarchiveOnHit">命中时取消归档</label><select id="cacheUnarchiveOnHit" name="cacheUnarchiveOnHit"__CACHE_DISABLED__><option value="true">开启（命中时恢复为活跃对话）</option><option value="false">关闭</option></select><div class="hint">缓存命中的对话如果已被归档，命中时自动取消归档，让它重新出现在对话列表里。默认开启。</div></div>
        <div class="field sub"><label for="cacheRestoreMissingOnHit">命中时恢复缺失对话</label><select id="cacheRestoreMissingOnHit" name="cacheRestoreMissingOnHit"__CACHE_DISABLED__><option value="true">开启（不存在时重建该对话）</option><option value="false">关闭</option></select><div class="hint">命中缓存的对话已被删除、不存在或不合法而无法识别到对话列表时，用缓存里的提示词与答复重建一个对话。默认关闭；开启后重建的状态跟随上面的「命中时取消归档」：开启则恢复为活跃对话，关闭则恢复为归档状态。关闭后，下面会出现「同步缓存清除」，决定是否直接删除失效的条目。</div></div>
        <div class="suboptions nested" id="cacheClearMissingField"__CACHE_CLEAR_HIDDEN__><div class="field sub nested"><label for="cacheClearMissingOnHit">同步缓存清除</label><select id="cacheClearMissingOnHit" name="cacheClearMissingOnHit"__CACHE_CLEAR_DISABLED__><option value="true">开启（删除条目并重新请求模型）</option><option value="false">关闭</option></select><div class="hint">命中缓存的对话已被删除、不存在或不合法时，删除对应的缓存条目，并把这次请求按“没有缓存”处理：重新运行模型，新答复照常写回缓存。默认关闭；<b>仅在「命中时恢复缺失对话」关闭时显示并生效</b>，父项开启时由重建对话接管。存储读不出来时视为「未知」，不会删除条目。</div></div></div>
      </div>
      <div class="row" style="margin-top:16px">
        <button class="primary" id="save" type="submit">保存</button>
        <button id="defaults" type="button">恢复默认</button>
        <span class="msg" id="msg"></span>
      </div>
    </form>
  </section>
</main>`

const CONFIG_SCRIPT = `
const data = window.__LOCALAPI_DATA__ || {};
const config = data.config || {};
const actual = data.actual || {};
const $ = (id) => document.getElementById(id);
const FIELDS = ['port','basePath','apiKey','apiKeyMode','modelMode','workspacePath','agentPreset','modelName','sandboxMode','approvalPolicy','requestTimeoutMs','maxBodyBytes','maxConcurrentRuns','logRequests','logPath','logMaxBytes','replyCache','cachePath','cacheMaxEntries','cacheUnarchiveOnHit','cacheRestoreMissingOnHit','cacheClearMissingOnHit'];
const NUMBERS = new Set(['port','requestTimeoutMs','maxBodyBytes','maxConcurrentRuns','logMaxBytes','cacheMaxEntries']);
const BOOLEANS = new Set(['logRequests','replyCache','cacheUnarchiveOnHit','cacheRestoreMissingOnHit','cacheClearMissingOnHit']);

// Sub-option groups: the parent select decides whether the group (and the
// settings inside it) is visible and editable.
const CONDITIONAL_GROUPS = [
  { group: 'apiKeyChildren', parent: 'apiKeyMode', show: 'exact', fields: ['apiKey'] },
  { group: 'approvalChildren', parent: 'sandboxMode', show: 'workspace-write', fields: ['approvalPolicy'] },
  { group: 'logChildren', parent: 'logRequests', show: 'true', fields: ['logPath', 'logMaxBytes', 'clearLog'] },
  { group: 'cacheChildren', parent: 'replyCache', show: 'true', fields: ['cachePath', 'cacheMaxEntries', 'clearCache', 'cacheUnarchiveOnHit', 'cacheRestoreMissingOnHit', 'cacheClearMissingOnHit'] },
];

// A setting inside an always-visible group can still depend on the parent.
// The 'group' key names the sub-option group a field is nested in: that group
// being closed keeps the field out of reach whatever its own parent says.
const CONDITIONAL_FIELDS = [
  { field: 'agentPreset', container: 'agentPresetField', parent: 'modelMode', show: 'exact' },
  { field: 'cacheClearMissingOnHit', container: 'cacheClearMissingField', parent: 'cacheRestoreMissingOnHit', show: 'false', group: 'cacheChildren' },
];

// The text shown in gray for a field with no stored value: the value actually in
// force then, resolved by the relay (paths, default workspace, preset, model).
function actualText(field) {
  const value = actual[field];
  return value === undefined || value === null ? '' : String(value);
}

// A select cannot be blank, so "unset" is shown by selecting the actual value.
function selectActual(field) {
  const node = $(field);
  if (!node) return;
  const value = actualText(field);
  if (value !== '') node.value = value;
  if (node.value === '' && node.options.length > 0) node.selectedIndex = 0;
}

for (const field of FIELDS) {
  const node = $(field);
  if (!node) continue;
  const configured = Object.hasOwn(config, field) && config[field] !== undefined && config[field] !== null;
  if (node.tagName === 'SELECT') {
    if (configured) node.value = String(config[field]);
    else selectActual(field);
  } else {
    node.value = configured ? String(config[field]) : '';
    // Keep the actual value as the placeholder, so clearing a field shows what
    // will be used before it is saved.
    node.placeholder = actualText(field);
  }
}

// Show each sub-option group exactly when its parent holds the enabling value.
// Hidden groups keep the stored values of their fields: only visibility and
// editability change, so toggling a parent never drops a saved setting.
function syncConditionals() {
  const groupsOpen = new Map();
  for (const rule of CONDITIONAL_GROUPS) {
    const parent = $(rule.parent);
    const visible = parent !== null && parent.value === rule.show;
    groupsOpen.set(rule.group, visible);
    const group = $(rule.group);
    if (group) group.hidden = !visible;
    for (const field of rule.fields) {
      const node = $(field);
      if (node) node.disabled = !visible;
    }
  }
  for (const rule of CONDITIONAL_FIELDS) {
    const parent = $(rule.parent);
    // A nested field follows its own parent only while the group around it is open.
    const grouped = rule.group === undefined || groupsOpen.get(rule.group) === true;
    const visible = grouped && parent !== null && parent.value === rule.show;
    const container = $(rule.container);
    if (container) container.hidden = !visible;
    const node = $(rule.field);
    if (node) node.disabled = !visible;
  }
}

syncConditionals();
for (const parent of ['apiKeyMode', 'modelMode', 'sandboxMode', 'logRequests', 'replyCache', 'cacheRestoreMissingOnHit']) {
  $(parent).addEventListener('change', syncConditionals);
}

// Several rows show an immediate action's result right where the action is, so
// the message helpers take the target element id.
function showMsgAt(id, text, kind) {
  const node = $(id);
  node.textContent = text || '';
  node.className = 'msg' + (kind ? ' ' + kind : '');
}

function showMsg(text, kind) { showMsgAt('msg', text, kind); }

// The cache and log rows own their own feedback lines: clearing is an immediate
// action, not part of the form save.
function showCacheMsg(text, kind) { showMsgAt('cacheMsg', text, kind); }
function showLogMsg(text, kind) { showMsgAt('logMsg', text, kind); }

// Human-readable byte count for the log-clear result.
function formatBytes(bytes) {
  if (!(bytes > 0)) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value = value / 1024; unit += 1; }
  return unit === 0 ? value + ' B' : value.toFixed(1) + ' ' + units[unit];
}

function collect() {
  const values = {};
  for (const field of FIELDS) {
    const node = $(field);
    if (!node) continue;
    const raw = String(node.value).trim();
    // An empty field means "use the actual default" shown in gray; it is not
    // sent, so the saved config keeps following that default.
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

$('defaults').addEventListener('click', () => {
  for (const field of FIELDS) {
    const node = $(field);
    if (!node) continue;
    if (node.tagName === 'SELECT') selectActual(field);
    else node.value = '';
  }
  syncConditionals();
  showMsg('已恢复为实际默认值，保存后生效', 'busy');
});

// "清空缓存" acts at once: it drops the indexed entries and deletes the cache
// file in force, without touching the form or its unsaved edits. The server
// reports the entry count and whether the file existed, so "already empty" can
// be told apart from "cleared".
$('clearCache').addEventListener('click', async () => {
  const button = $('clearCache');
  if (button.disabled) return;
  button.disabled = true;
  showCacheMsg('正在清空…', 'busy');
  try {
    const response = await fetch('/_cache', { method: 'POST' });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      showCacheMsg((value.error && value.error.message) || ('HTTP ' + response.status), 'bad');
      return;
    }
    const dropped = Number(value.dropped) || 0;
    const removed = value.removed === true;
    const path = typeof value.path === 'string' && value.path !== '' ? value.path : '缓存文件';
    const done = [];
    if (removed) done.push('删除缓存文件 ' + path);
    if (dropped > 0) done.push('清空 ' + dropped + ' 条已载入的缓存');
    showCacheMsg(done.length === 0 ? '缓存已经是空的。' : '已' + done.join('，并') + '。', 'ok');
  } catch (error) {
    showCacheMsg(String(error && error.message || error), 'bad');
  } finally {
    syncConditionals();
  }
});

// "清空日志" deletes the current JSONL log and its ".1" rotation. The dispatcher
// marks this call as not loggable, so the files stay gone instead of being
// recreated by the clear request itself.
$('clearLog').addEventListener('click', async () => {
  const button = $('clearLog');
  if (button.disabled) return;
  button.disabled = true;
  showLogMsg('正在清空…', 'busy');
  try {
    const response = await fetch('/_log', { method: 'POST' });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      showLogMsg((value.error && value.error.message) || ('HTTP ' + response.status), 'bad');
      return;
    }
    const removed = Array.isArray(value.removed) ? value.removed : [];
    if (removed.length === 0) {
      showLogMsg('日志已经是空的。', 'ok');
      return;
    }
    const names = removed
      .map((file) => (typeof file?.name === 'string' ? file.name : ''))
      .filter((name) => name !== '');
    const size = formatBytes(Number(value.bytes) || 0);
    showLogMsg('已删除 ' + removed.length + ' 个日志文件（' + names.join('、') + '，共 ' + size + '）。', 'ok');
  } catch (error) {
    showLogMsg(String(error && error.message || error), 'bad');
  } finally {
    syncConditionals();
  }
});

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
 *
 * Only settings that differ from the effective defaults are sent as field
 * values; every other field stays empty and shows the value in force as a gray
 * placeholder (a select instead shows the effective option). `actual` therefore
 * carries the value used when a field is left unset, resolved through DSH where
 * the default is dynamic: the default workspace, preset, model, and the two
 * default file paths. Sub-option groups start hidden and disabled according to
 * the effective parent value, so the initial markup already matches the browser
 * script; a hidden field keeps its stored value.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{baseOptions: typeof DEFAULTS, workspaceId?: string}} state Per-server state.
 * @returns {Promise<string>} HTML document.
 */
export async function configPage(ctx, options, state) {
  const base = state.baseOptions
  const overrides = {}
  for (const key of EDITABLE_KEYS) {
    const value = options[key]
    // An empty string is how logPath/cachePath (and a hand-edited apiKey)
    // spell "use the default", so it is not an override to show or keep.
    if (typeof value === 'string' && value.trim() === '') continue
    if (!sameConfigValue(value, base[key])) overrides[key] = value
  }
  return renderConfigPage({
    config: overrides,
    actual: await actualConfigValues(ctx, base, state),
  })
}

/**
 * Report the actual value of every editable setting when it is left unset.
 * A setting whose default DSH decides is resolved through the Host instead of
 * being described: the default workspace path, the default preset id, the
 * current model, and the resolved log and cache files.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} base Effective defaults (built-ins plus the Loader row).
 * @param {{workspaceId?: string}} state Per-server state.
 * @returns {Promise<Record<string, string | number | boolean>>} values in force.
 */
export async function actualConfigValues(ctx, base, state) {
  let workspacePath
  if (base.workspacePath === undefined) {
    // Resolve exactly as a request would, but bounded so the page still opens
    // when the Host cannot answer promptly.
    const workspace = await workspaceForDisplay(ctx, base, state)
    workspacePath = workspace.path ?? workspace.error ?? ''
  } else {
    workspacePath = resolvePath(base.workspacePath)
  }
  return {
    port: base.port,
    basePath: base.basePath,
    apiKey: base.apiKey,
    apiKeyMode: base.apiKeyMode,
    modelMode: base.modelMode,
    workspacePath,
    agentPreset: base.agentPreset ?? defaultAgentPreset(ctx),
    modelName: deploymentModel(ctx, base),
    sandboxMode: base.sandboxMode,
    approvalPolicy: base.approvalPolicy,
    requestTimeoutMs: base.requestTimeoutMs,
    maxBodyBytes: base.maxBodyBytes,
    maxConcurrentRuns: base.maxConcurrentRuns,
    logRequests: base.logRequests,
    logPath: logTarget(base),
    logMaxBytes: base.logMaxBytes,
    replyCache: base.replyCache,
    cachePath: cacheTarget(base),
    cacheMaxEntries: base.cacheMaxEntries,
    cacheUnarchiveOnHit: base.cacheUnarchiveOnHit,
    cacheRestoreMissingOnHit: base.cacheRestoreMissingOnHit,
    cacheClearMissingOnHit: base.cacheClearMissingOnHit,
  }
}

/**
 * The preset id DSH uses when a session requests no preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @returns {string} default preset id, or an empty string when unavailable.
 */
export function defaultAgentPreset(ctx) {
  try {
    const id = ctx.get('agentPresets')?.defaultId
    if (typeof id === 'string' && id !== '') return id
  } catch {
    // A composition without the registry leaves the preset choice to the Host.
  }
  return ''
}

/**
 * Render the config editor document.
 *
 * `config` holds only the settings stored as overrides; `actual` holds the
 * value each unset field shows in gray (and each unset select shows selected).
 * The effective value therefore decides the initial visibility of a sub-option
 * group: an override wins over the actual default for its parent setting. A
 * nested sub-option is only offered when every owner is open: its group and its
 * own parent setting.
 * @param {object} data Page data (`config`, `actual`).
 * @returns {string} HTML document.
 */
export function renderConfigPage(data) {
  const overrides = data?.config ?? {}
  const actual = data?.actual ?? {}
  const valueOf = (key) => (Object.hasOwn(overrides, key) ? overrides[key] : actual[key])
  const visibility = (parent, show) => (String(valueOf(parent)) === show
    ? { hidden: '', disabled: '' }
    : { hidden: ' hidden', disabled: ' disabled' })
  // Nested settings need every owning condition open, exactly like the script.
  const together = (...states) => ({
    hidden: states.some((state) => state.hidden !== '') ? ' hidden' : '',
    disabled: states.some((state) => state.disabled !== '') ? ' disabled' : '',
  })
  const apiKey = visibility('apiKeyMode', 'exact')
  const agentPreset = visibility('modelMode', 'exact')
  const approval = visibility('sandboxMode', 'workspace-write')
  const logs = visibility('logRequests', 'true')
  const cache = visibility('replyCache', 'true')
  const cacheClear = together(cache, visibility('cacheRestoreMissingOnHit', 'false'))
  const body = CONFIG_BODY
    .replaceAll('__APIKEY_HIDDEN__', apiKey.hidden)
    .replaceAll('__APIKEY_DISABLED__', apiKey.disabled)
    .replaceAll('__AGENTPRESET_HIDDEN__', agentPreset.hidden)
    .replaceAll('__AGENTPRESET_DISABLED__', agentPreset.disabled)
    .replaceAll('__APPROVAL_HIDDEN__', approval.hidden)
    .replaceAll('__APPROVAL_DISABLED__', approval.disabled)
    .replaceAll('__LOGCHILDREN_HIDDEN__', logs.hidden)
    .replaceAll('__LOGCHILDREN_DISABLED__', logs.disabled)
    .replaceAll('__CACHE_HIDDEN__', cache.hidden)
    .replaceAll('__CACHE_DISABLED__', cache.disabled)
    .replaceAll('__CACHE_CLEAR_HIDDEN__', cacheClear.hidden)
    .replaceAll('__CACHE_CLEAR_DISABLED__', cacheClear.disabled)
  return shell('本地 API 中转 · 配置', 'config', body, data, CONFIG_SCRIPT)
}
