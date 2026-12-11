/**
 * Shared document shell for the local API relay's browser console.
 *
 * Pages are pure strings: `shell` wraps one body and one script in the common
 * document, adds the styles and the brand mark, and embeds the page data as a
 * single JSON block. Values reach the page through that block and are written
 * with `textContent`/`value`, so no configuration value is interpolated into
 * markup.
 */

const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #fbfbfc;
  --fg: #1b1b1f;
  --muted: #6b6b74;
  --line: #e4e4e9;
  --card: #ffffff;
  --soft: #f4f4f7;
  --accent: #3f7bd9;
  --ok: #1f8a4c;
  --warn: #b26a00;
  --danger: #c0392b;
  --mono: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161618;
    --fg: #f2f2f4;
    --muted: #9a9aa3;
    --line: #2c2c32;
    --card: #1d1d21;
    --soft: #232329;
    --accent: #6b9cf0;
    --ok: #4cc38a;
    --warn: #e0a145;
    --danger: #ef7a68;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.page { max-width: 780px; margin: 0 auto; padding: 28px 20px 56px; }
.bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 22px; }
.brand { display: flex; align-items: center; gap: 9px; font-weight: 600; font-size: 15px; }
.brand .mark { width: 20px; height: 20px; }
nav { display: flex; gap: 4px; }
nav a {
  color: var(--muted); text-decoration: none; padding: 5px 11px; border-radius: 7px; font-size: 13px;
}
nav a:hover { background: var(--soft); color: var(--fg); }
nav a.active { background: var(--soft); color: var(--fg); font-weight: 600; }
.card {
  background: var(--card); border: 1px solid var(--line); border-radius: 12px;
  padding: 18px 18px 16px; margin-bottom: 14px;
}
.card h2 { margin: 0 0 14px; font-size: 13px; font-weight: 600; letter-spacing: .02em; color: var(--muted); text-transform: uppercase; }
.status { display: flex; align-items: center; gap: 9px; font-weight: 600; margin-bottom: 16px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
.dot.ok { background: var(--ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 18%, transparent); }
.dot.bad { background: var(--danger); box-shadow: 0 0 0 3px color-mix(in srgb, var(--danger) 18%, transparent); }
.status small { color: var(--muted); font-weight: 400; }
.kv { display: grid; grid-template-columns: 96px 1fr; gap: 8px 14px; align-items: baseline; }
.kv dt { color: var(--muted); font-size: 13px; }
.kv dd { margin: 0; overflow-wrap: anywhere; }
code, .mono { font-family: var(--mono); font-size: 12.5px; }
code {
  background: var(--soft); border: 1px solid var(--line); border-radius: 6px;
  padding: 2px 6px; display: inline-block; max-width: 100%; overflow-wrap: anywhere;
}
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
button {
  font: inherit; font-size: 13px; cursor: pointer; border-radius: 7px; padding: 6px 13px;
  border: 1px solid var(--line); background: var(--card); color: var(--fg);
}
button:hover:not(:disabled) { border-color: var(--muted); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
button.primary:hover:not(:disabled) { filter: brightness(1.06); }
button:disabled { opacity: .55; cursor: default; }
button.link { border: none; background: none; color: var(--accent); padding: 0 2px; }
button.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, var(--line)); }
button.danger:hover:not(:disabled) { border-color: var(--danger); background: color-mix(in srgb, var(--danger) 8%, var(--card)); }
textarea, input, select {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg);
  border: 1px solid var(--line); border-radius: 8px; padding: 7px 10px;
}
textarea { min-height: 76px; resize: vertical; font-family: var(--mono); font-size: 12.5px; }
input:focus, select:focus, textarea:focus { outline: 2px solid color-mix(in srgb, var(--accent) 45%, transparent); outline-offset: 1px; border-color: var(--accent); }
input::placeholder, textarea::placeholder { color: var(--muted); opacity: .8; }
.field { display: grid; grid-template-columns: 168px 1fr; gap: 6px 16px; align-items: start; padding: 11px 0; border-top: 1px solid var(--line); }
.field:first-of-type { border-top: none; padding-top: 0; }
.field > label { font-weight: 500; padding-top: 6px; }
.field .hint { grid-column: 2; color: var(--muted); font-size: 12px; margin-top: -2px; }
.field .hint code { font-size: 11.5px; }
.field.number input { max-width: 220px; }
/* One control row can carry an inline action beside its input; the hint stays
   under the row because it is a separate grid item. */
.field .control { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.field .hint .msg { display: block; margin: 4px 0 0; }
.field .hint .msg:empty { display: none; }
.suboptions { margin: 0 0 4px 4px; padding-left: 14px; border-left: 2px solid var(--line); }
.suboptions .field { padding: 10px 0; }
/* A nested sub-option sits one level deeper than its group: the second rail, the
   branch tick and the narrower label column put its control under the control of
   the row that owns it, so it reads as that row's child, not one more sibling. */
.suboptions .suboptions { margin: 0 0 2px 4px; }
.suboptions .field.nested { grid-template-columns: 148px 1fr; padding-top: 6px; position: relative; }
.suboptions .field.nested::before {
  content: ''; position: absolute; left: -16px; top: 22px; width: 16px; height: 1px;
  background: var(--line);
}
.suboptions .field[hidden] + .field { border-top: none; padding-top: 0; }
.suboptions .note { margin: 0; padding: 2px 0 8px; }
.suboptions[hidden], .field[hidden] { display: none; }
.note { color: var(--muted); font-size: 12.5px; margin: 0 0 14px; }
pre.out {
  margin: 12px 0 0; padding: 12px; background: var(--soft); border: 1px solid var(--line);
  border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--mono);
  font-size: 12.5px; min-height: 20px;
}
pre.out:empty { display: none; }
.msg { margin-top: 12px; font-size: 13px; }
.msg.ok { color: var(--ok); }
.msg.bad { color: var(--danger); }
.msg.busy { color: var(--warn); }
.meta { display: flex; gap: 16px; flex-wrap: wrap; color: var(--muted); font-size: 12px; margin-top: 8px; }
.log-list { display: grid; gap: 10px; }
.log-item { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; background: var(--bg); }
.log-head { display: flex; gap: 10px; flex-wrap: wrap; align-items: baseline; font-size: 12.5px; }
.log-head .t { font-family: var(--mono); color: var(--muted); }
.log-head .m { font-weight: 600; }
.log-head .p { font-family: var(--mono); overflow-wrap: anywhere; }
.log-head .s { margin-left: auto; font-weight: 600; }
.s.ok { color: var(--ok); }
.s.bad { color: var(--danger); }
.log-item details { margin-top: 8px; }
.log-item summary { cursor: pointer; color: var(--muted); font-size: 12px; }
.log-item pre { margin: 8px 0 0; }
.earliest { border: 1px dashed var(--line); border-radius: 10px; padding: 10px 12px; margin-top: 14px; font-size: 12.5px; }
.earliest b { color: var(--accent); }
footer { color: var(--muted); font-size: 12px; margin-top: 22px; line-height: 1.7; }
footer a { color: inherit; }
@media (max-width: 560px) {
  .field { grid-template-columns: 1fr; }
  .field .hint { grid-column: 1; }
  .suboptions .field.nested { grid-template-columns: 1fr; }
  .kv { grid-template-columns: 1fr; gap: 2px; }
  .kv dd { margin-bottom: 8px; }
}
`

const MARK = `<svg class="mark" viewBox="0 0 36 36" fill="none" aria-hidden="true"><path d="M28.2 21.4a10.6 10.6 0 1 1-.7-10.2" stroke="currentColor" stroke-width="3" stroke-linecap="round" opacity=".85"/><path d="M27.2 7.6v4.9h-4.9" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity=".85"/><circle cx="18" cy="18" r="2.6" fill="currentColor"/></svg>`

/**
 * Serialize data for inline script placement without allowing a `</script>`
 * sequence to end the block early.
 * @param {unknown} value JSON-serializable payload.
 * @returns {string} safe JSON literal.
 */
function inlineJson(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
}

/**
 * Wrap one page body in the shared shell.
 * @param {string} title Document title.
 * @param {string} active Nav key of the current page: `test`, `log` or `config`.
 * @param {string} body Page markup.
 * @param {unknown} data Payload exposed as `window.__LOCALAPI_DATA__`.
 * @param {string} script Page script body.
 * @returns {string} complete HTML document.
 */
export function shell(title, active, body, data, script) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<title>${title}</title>
<style>${STYLES}</style>
</head>
<body>
<div class="page">
  <header class="bar">
    <div class="brand">${MARK}<span>本地 API 中转</span></div>
    <nav>
      <a href="/"${active === 'test' ? ' class="active"' : ''}>连接测试</a>
      <a href="/log"${active === 'log' ? ' class="active"' : ''}>日志</a>
      <a href="/config"${active === 'config' ? ' class="active"' : ''}>配置</a>
    </nav>
  </header>
  ${body}
  <footer>
    中间的工具调用、文件读写与验证都在 DSH 会话内部完成，接口只返回最终答复。<br>
    服务只监听 127.0.0.1，只接受本机回环连接。
  </footer>
</div>
<script>window.__LOCALAPI_DATA__ = ${inlineJson(data)}</script>
${script === '' ? '' : `<script>${script}</script>`}
</body>
</html>`
}

/**
 * Escape one value for HTML text or an attribute.
 * @param {unknown} value Value to escape.
 * @returns {string} escaped text.
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}
