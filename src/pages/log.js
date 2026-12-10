/**
 * Request-log page (`/log`) for the local API relay.
 *
 * Records arrive as a view model from the relay and are escaped here; the page
 * itself has no inline script.
 */

import { sendHtml, sendJson } from '../core/http.js'
import { queryLog } from '../features/log.js'
import { escapeHtml, shell } from './shell.js'

/**
 * Render one request-log record card.
 * @param {object} record Presentable record.
 * @returns {string} HTML fragment.
 */
function renderLogItem(record) {
  const status = Number(record.status) || 0
  const meta = []
  if (record.category) meta.push(record.category === 'api' ? 'API' : '服务器')
  if (record.route) meta.push(`路由 ${escapeHtml(record.route)}`)
  if (record.auth) meta.push(`密钥 ${escapeHtml(record.auth)}`)
  if (record.cache) meta.push(`缓存 <code>${escapeHtml(record.cache)}</code>`)
  if (record.cacheRepair) meta.push(`缓存修复 <code>${escapeHtml(record.cacheRepair)}</code>`)
  if (record.error) meta.push(`错误 <code>${escapeHtml(record.error)}</code>`)
  const bodies = []
  if (record.request !== undefined) bodies.push(['请求体', record.request])
  if (record.response !== undefined) bodies.push(['答复体', record.response])
  const preview = (value) => {
    const text = JSON.stringify(value, null, 2)
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…（完整内容见 /log?format=json）` : text
  }
  const details = bodies.length === 0 ? '' : `<details><summary>请求 / 答复</summary>${bodies
    .map(([title, value]) => `<pre class="out">${escapeHtml(title)}\n${escapeHtml(preview(value))}</pre>`)
    .join('')}</details>`
  return `<article class="log-item">
  <div class="log-head">
    <span class="t">${escapeHtml(record.time)}</span>
    <span class="m">${escapeHtml(record.method)}</span>
    <span class="p">${escapeHtml(record.path)}</span>
    <span class="s ${record.ok ? 'ok' : 'bad'}">${status} · ${escapeHtml(record.ms ?? 0)} ms</span>
  </div>
  ${meta.length === 0 ? '' : `<div class="meta">${meta.join(' · ')}</div>`}
  ${details}
</article>`
}

/**
 * Render or serialize the `/log` console page.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {URLSearchParams} searchParams Request query.
 * @param {import('node:http').ServerResponse} res Response to write.
 * @returns {Promise<void>} settlement after the answer.
 */
export async function logPage(options, searchParams, res) {
  const data = await queryLog(options, searchParams)
  if (searchParams.get('format') === 'json') {
    sendJson(res, 200, data)
    return
  }
  sendHtml(res, renderLogPage(data))
}

/**
 * Render the request-log page.
 * @param {object} data Log view model from the relay.
 * @returns {string} HTML document.
 */
export function renderLogPage(data) {
  const earliest = data.earliest === undefined ? '' : `<div class="earliest">最早一条记录：<b>${escapeHtml(data.earliest.time)}</b>
    · ${escapeHtml(data.earliest.method)} <code>${escapeHtml(data.earliest.path)}</code>
    · ${escapeHtml(data.earliest.status)} · ${escapeHtml(data.earliest.ms ?? 0)} ms</div>`
  const notice = data.notice === undefined ? '' : `<p class="msg bad">${escapeHtml(data.notice)}</p>`
  const rows = data.records.length === 0
    ? '<p class="note">没有符合条件的记录。</p>'
    : data.records.map(renderLogItem).join('')
  const body = `
<main>
  <section class="card">
    <h2>请求日志</h2>
    <form class="row" method="get" action="/log">
      <label for="scope">范围</label>
      <select id="scope" name="scope" style="width:auto">
        <option value="api"${data.scope === 'api' ? ' selected' : ''}>仅 API 请求</option>
        <option value="all"${data.scope === 'all' ? ' selected' : ''}>全部（含控制台/健康检查）</option>
      </select>
      <label for="date">日期（含当天，向更早查询）</label>
      <input id="date" name="date" type="date" value="${escapeHtml(data.date)}" style="width:auto">
      <label for="limit">条数</label>
      <input id="limit" name="limit" type="number" min="1" max="200" step="1" value="${escapeHtml(data.limit)}" style="width:auto">
      <button class="primary" type="submit">查询</button>
      <a href="/log?format=json&amp;scope=${escapeHtml(data.scope)}">JSON</a>
    </form>
    <p class="note">日志文件 <code>${escapeHtml(data.logPath)}</code>${data.logEnabled ? '' : '（当前已关闭记录）'}；
      共 ${escapeHtml(data.total)} 条（API ${escapeHtml(data.apiCount)} · 服务器 ${escapeHtml(data.serverCount)}），
      当前范围「${data.scope === 'all' ? '全部' : '仅 API'}」，日期 ≤ ${escapeHtml(data.date)} 命中 ${escapeHtml(data.matched)} 条，
      本次显示最新 ${escapeHtml(data.records.length)} 条（上限 ${escapeHtml(data.maxLimit)}）。</p>
    ${notice}
    ${earliest}
  </section>
  <section class="card">
    <h2>记录（最新在前）</h2>
    <div class="log-list">${rows}</div>
  </section>
</main>`
  return shell('本地 API 中转 · 日志', 'log', body, { date: data.date, limit: data.limit, scope: data.scope }, '')
}
