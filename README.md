# 本地 API 中转（@local/localapi）

启用后在本机回环地址上启动一个 **OpenAI 兼容**的 HTTP 接口，把每个模型请求转成 DSH「默认工作区」里的一个**新对话**：后台运行、无人值守、使用「工作区内修改」权限。对话结束后把助手的最终文本按 OpenAI Chat Completions 格式返回（`ping` 探测在本地直接应答，不创建对话）。

- 默认地址：`http://127.0.0.1:8790/deepseekharness`
- Claude 兼容地址：`http://127.0.0.1:8790/deepseekharness/anthropic`（`POST /v1/messages`）
- 密钥：默认 **任意非空字符串** 即可（`apiKeyMode: exact` 时才精确比对 `sk-localapikey`）
- 模型名：默认 **任意非空字符串**，实际模型由 DSH 决定（`modelMode: exact` 时才校验 DSH 模型目录）
- 图片：OpenAI `image_url` / Anthropic `image` 会转成 Harness 附件随提示词下发（png/jpeg/webp/gif，单张 ≤10 MiB、每次 ≤8 张、合计 ≤24 MiB）
- ping：最后一条 user 文本恰好是 `ping` 时本地回 `pong`，不创建对话、不请求模型
- 只监听 `127.0.0.1`，只接受本机回环请求
- 每个模型请求 = 一个新对话（`ping` 探测除外）；服务本身不保存多轮状态
- 浏览器控制台：`http://127.0.0.1:8790/` 是连接测试页，`http://127.0.0.1:8790/log` 是请求日志页，`http://127.0.0.1:8790/config` 是配置页（改端口后自动跳转到新地址）
- 请求日志：默认写入 `~/.dsh/localapi/requests.jsonl`，按大小轮转，可用 `/log` 在线查询；配置页的「清空日志」可删除当前日志与 `.1` 轮转文件
- 回复缓存：默认开启，提示词与图片内容完全一致时直接回放历史答复；默认写入 `~/.dsh/localapi/cache.jsonl`，按 LRU 淘汰；配置页的「清空缓存」可立即删除缓存文件

## 启用

1. 在 **插件** 页面安装本地目录（本包），启用 `@local/localapi`。
2. 启用成功后日志会打印实际监听地址；`GET http://127.0.0.1:8790/deepseekharness/health` 返回 `{"ok":true,...}` 即表示已就绪。

## 配置

插件**不写 DSH 的 profile 配置**。配置分三层，后者覆盖前者：

```
内置默认值  <  Loader 行 config（只读，作初始值）  <  ~/.dsh/localapi/config.json
```

两种改法：

1. **浏览器（推荐）**：打开 `http://127.0.0.1:<port>/config` 修改并保存。保存只把与默认值不同的项写进插件自己的 `~/.dsh/localapi/config.json`，然后在进程内关闭并重新绑定监听器；改端口或路径前缀时页面会拿着返回的 `redirect` 自动跳转到新地址，无需重载 DSH 插件、也不改动 `cordis.patch.yml`。
2. **手改 JSON**：直接编辑 `~/.dsh/localapi/config.json`（完整或只写要改的键）。手改后需要让插件重新读一次文件：停用/启用插件，或再保存一次配置页。

`/config` 页面只把与默认值不同的项填进表单：**没有填写的输入框是空白的，灰色占位文字就是实际生效的取值**（`workspacePath`、`agentPreset`、`modelName`、`logPath`、`cachePath` 由 DSH 在运行时解析成实际的路径、预设 id、模型 id 与文件路径）；**没有单独设置过的下拉框显示实际生效的选项**。保存时留空的输入框和保持默认项的下拉框不会写入 `config.json`，因此清空某项、再保存，就会回到 Loader 行或内置默认值。点「恢复默认」会把输入框清空、下拉框选回实际生效的选项，保存后生效。如果只想给一次性初始值，也可以写 Loader 行的 `config`（例如 bundle 的 `cordis.patch.yml`）；它不会被浏览器保存覆盖写回。

相关设置折叠为子选项，仅在父项处于对应状态时显示：`apiKey` 归在 `apiKeyMode` 下（仅 `exact`）；`agentPreset` 与 `modelName` 归在 `modelMode` 下（`agentPreset` 仅 `exact`，`modelName` 始终显示）；`approvalPolicy` 归在 `sandboxMode` 下（仅 `workspace-write`）；`logPath`、`logMaxBytes` 归在 `logRequests` 下（仅开启）；`cachePath`、`cacheMaxEntries`、`cacheUnarchiveOnHit`、`cacheRestoreMissingOnHit` 归在 `replyCache` 下（仅开启）；`cacheClearMissingOnHit` 又归在 `cacheRestoreMissingOnHit` 下（仅该项关闭时显示，同时随 `replyCache` 关闭一并折叠）。隐藏时字段保留已保存的值，不会被清空；切换父项与点「恢复默认」都会同步子选项组的显示与可用状态。「缓存条数上限」与「日志上限（字节）」右侧各有一个不属于表单字段的按钮：按下后立刻删除当前生效的缓存文件并清空已载入的索引（`POST /_cache`），或删除当前日志文件与 `.1` 轮转文件（`POST /_log`，清空请求本身不记入日志）；两者都不会修改表单里未保存的修改。

| 键 | 默认值 | 说明 |
|---|---|---|
| `port` | `8790` | 监听端口，`0` 表示由系统分配；配置页就地重绑时会沿用当前已绑定的端口 |
| `basePath` | `/deepseekharness` | URL 前缀，即 base_url 的路径部分 |
| `apiKey` | `sk-localapikey` | `exact` 模式下要求完全匹配的值；`any` 模式下只是文档里的占位示例 |
| `apiKeyMode` | `any` | `any`：任何非空的 `Authorization: Bearer …` 或 `x-api-key` 都放行；`exact`：必须等于 `apiKey`，且 `apiKey` 不能为空 |
| `modelMode` | `any` | `any`：请求里的 `model` 只回显，模型由 DSH 决定；`exact`：必须是 DSH 模型目录里的 id |
| `workspacePath` | 未设置 | 指定对话所在目录；未设置时使用 DSH 的默认工作区 |
| `agentPreset` | 未设置 | 指定 Agent 预设；未设置时使用 DSH 默认预设 |
| `modelName` | 未设置 | `any` 模式下请求未带 `model` 时的回显值，也是没有模型目录时的列表项；实际模型始终是 DSH 当前默认模型 |
| `sandboxMode` | `workspace-write` | 沙箱模式：`read-only` / `workspace-write` / `danger-full-access` |
| `approvalPolicy` | `never` | 审批策略：`never` 表示越权操作直接拒绝、不弹窗；`ask` 需要有人应答，否则会以“需要输入”结束 |
| `requestTimeoutMs` | `600000` | 单次运行的等待上限，超时会取消该回合并返回 504 |
| `maxBodyBytes` | `16777216` | 请求体上限；图片按 base64 计入，默认 16 MiB |
| `maxConcurrentRuns` | `4` | 同时运行数上限，超出返回 429；`0` 表示不限制 |
| `logRequests` | `true` | 是否记录请求日志 |
| `logPath` | `""` | 日志文件路径；空字符串表示 `~/.dsh/localapi/requests.jsonl` |
| `logMaxBytes` | `8388608` | 单个日志文件的大小上限，最小 4096 |
| `replyCache` | `true` | 是否复用历史答复；关闭后每次都新建对话并请求模型 |
| `cachePath` | `""` | 缓存文件路径；空字符串表示 `~/.dsh/localapi/cache.jsonl` |
| `cacheMaxEntries` | `500` | 缓存条数上限；超出后按最久未命中淘汰并重写文件 |
| `cacheUnarchiveOnHit` | `true` | 命中时若原对话已归档，自动取消归档 |
| `cacheRestoreMissingOnHit` | `false` | 命中时若原对话已消失，用缓存内容重建一个新对话 |
| `cacheClearMissingOnHit` | `false` | `cacheRestoreMissingOnHit` 的子选项：该项关闭时，命中缓存但对话已消失会删除对应条目，并把这次请求按未命中重新运行模型 |

## 接口

| 方法与路径 | 说明 |
|---|---|
| `POST {basePath}/v1/chat/completions` | OpenAI 兼容主接口，支持 `stream: true`（SSE） |
| `POST {basePath}/anthropic/v1/messages` | Claude / Anthropic 兼容接口，支持 `stream: true`（SSE） |
| `POST {basePath}/anthropic/v1/messages/count_tokens` | token 估算（见下） |
| `GET {basePath}/v1/models` | 模型列表；`anthropic` 前缀下返回 Anthropic 形状 |
| `GET {basePath}/health`（或 `/health`） | 就绪检查 |
| `GET /`（或 `{basePath}`） | 浏览器控制台：连接测试页 |
| `GET /log`（或 `/logs`） | 浏览器控制台：请求日志查询；`?format=json` 返回视图模型 |
| `GET /config` | 浏览器控制台：配置页（只回填覆盖项，留空显示实际生效值） |
| `POST /_config` | 保存配置：写插件自有存储并就地重绑监听（要求同源请求） |
| `POST /_cache` | 清空回复缓存：删除生效的缓存文件并清空内存索引（要求同源请求） |
| `POST /_log` | 清空请求日志：删除当前日志文件与 `.1` 轮转文件（要求同源请求） |
| `GET /info` | 发现文档 JSON：地址、端点、当前行为（含 `apiKeyMode` / `modelMode` / 回复缓存）与配置存储 |

浏览器控制台只接受回环请求、不需要 API key；写接口 `POST /_test`（连接测试）、`POST /_config`（保存配置）、`POST /_cache`（清空缓存）与 `POST /_log`（清空日志）另外要求同源请求，因此第三方页面无法驱动。其余 API 接口按 `apiKeyMode` 校验凭据。

### 路径匹配

`{basePath}` 之后可以跟任意额外路径，只要末尾命中端点即可，例如下面这些都能到达同一个接口：

```
/deepseekharness/v1/chat/completions
/deepseekharness/chat/completions
/deepseekharness/openai/v1/chat/completions
/deepseekharness/anything/else/v1/chat/completions
```

路径中出现 `anthropic` 段时切换到 Claude 兼容方言：

```
/deepseekharness/anthropic/v1/messages
/deepseekharness/proxy/anthropic/v1/messages
```

控制台页面只在路由空间根部匹配：`/`、`/log`（`/logs`）、`/config`、`/info`、`/_test`、`/_config`、`/_cache`、`/_log`、`/icon.svg`（带 `basePath` 前缀也可以），前面多出的路径段不会被当作控制台页面。不认识的路径返回 404，并在错误信息里给出可用的路由。

### curl

```bash
curl http://127.0.0.1:8790/deepseekharness/v1/chat/completions \
  -H "Authorization: Bearer sk-localapikey" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-harness","messages":[{"role":"user","content":"用一句话说明这个目录里有什么"}]}'
```

### OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8790/deepseekharness/v1", api_key="sk-localapikey")
print(client.chat.completions.create(
    model="deepseek-harness",
    messages=[{"role": "user", "content": "看一下这个工作区，列出三个文件"}],
).choices[0].message.content)
```

> base_url 末尾写不写 `/v1` 都可以：中转按路径后缀匹配端点，同时接受 `/v1/chat/completions` 与 `/chat/completions`；不带前缀的 `/v1/chat/completions`（直接用 `http://127.0.0.1:8790`）同样有效。

### Claude / Anthropic 兼容

把 base_url 指向 `http://127.0.0.1:8790/deepseekharness/anthropic`，客户端会请求 `/v1/messages`。认证按 Anthropic 习惯用 `x-api-key`（也接受 `Authorization: Bearer`），`anthropic-version` 头不校验。

```bash
curl http://127.0.0.1:8790/deepseekharness/anthropic/v1/messages \
  -H "x-api-key: sk-localapikey" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-3-5-sonnet","max_tokens":256,
       "system":"你是简洁的助手",
       "messages":[{"role":"user","content":"用一句话说明这个目录里有什么"}]}'
```

- 请求：`system`（字符串或 text 块数组）+ 最后一条 `user` 消息（字符串或 text 块）拼成一个提示词；`max_tokens`、`temperature` 等采样参数不转发（模型与采样由 DSH 决定）。
- 响应：`{"type":"message","role":"assistant","content":[{"type":"text","text":"…"}],"stop_reason":"end_turn","usage":{"input_tokens":…,"output_tokens":…}}`；命中上下文上限时 `stop_reason` 为 `max_tokens`。
- 流式：`stream: true` 时按 Anthropic 事件序列返回 `message_start` → `content_block_start` → `content_block_delta` → `content_block_stop` → `message_delta` → `message_stop`。文本在运行结束后整段下发，不是逐 token 实时转发。
- `count_tokens`：按字符数估算（约 3.5 字符/token），另为每张图片预留 800 token；只用于客户端判断上下文占用，不是精确分词结果。
- 错误：Anthropic 形状 `{"type":"error","error":{"type":"…","message":"…"}}`。

### 图片输入

OpenAI 的 `image_url` / `input_image` 分片与 Anthropic 的 `image` 块都会从最后一条 user 消息里提取（与文本来自同一条消息），并作为 Harness 图片附件随提示词一起下发：

- 支持 `image/png` / `image/jpeg` / `image/webp` / `image/gif`；单张 ≤ 10 MiB、每次最多 8 张、合计 ≤ 24 MiB。
- `data:` URL 必须是 base64；http(s) URL 由中转在本机下载（20 秒超时），媒体类型按响应头 `content-type` 校验。
- 只有图片、没有文字时，提示词使用占位文本「请查看这张图片并回答。」。
- 模型必须支持图片输入。Host 拒绝图片（格式、大小、纯文本模型）时返回 400 `image_rejected`；单张超过 10 MiB 或合计超过 24 MiB 返回 413 `image_too_large`；超过 8 张返回 400 `too_many_images`。
- 请求体上限默认 16 MiB，图片按 base64 计入，可用 `maxBodyBytes` 调整。

OpenAI 形状：

```json
{"model":"deepseek-harness","messages":[{"role":"user","content":[
  {"type":"text","text":"这张图里是什么？"},
  {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}
]}]}
```

Anthropic 形状：

```json
{"model":"claude-3-5-sonnet","max_tokens":256,"messages":[{"role":"user","content":[
  {"type":"image","source":{"type":"base64","media_type":"image/png","data":"..."}},
  {"type":"text","text":"这张图里是什么？"}
]}]}
```

### ping 快速应答

最后一条 user 文本恰好是 `ping`（不区分大小写，且不带图片）时，中转不创建对话、不请求模型，直接返回 `pong`：

- OpenAI：非流式返回 `chat.completion`，流式返回正常的 SSE chunk；响应头带 `x-dsh-ping: true` 与 `x-dsh-latency-ms`，没有 `x-dsh-session-id`。
- Anthropic：非流式返回 `message`，流式返回正常的 Anthropic 事件序列；同样带上述响应头，没有会话头。
- 文本里多出任何内容或带图片时都不算 ping，按普通请求新建对话。

## 请求日志

每个请求都写一行 JSON（`logRequests: true`，默认开），包括失败的请求。位置默认 `~/.dsh/localapi/requests.jsonl`，超过 `logMaxBytes` 后把当前文件改名为 `.1` 并重新开始。模型请求还记录 `auth`（`any` / `exact-ok` / `exact-denied` / `missing`）与可选的 `keySource`（`authorization` / `x-api-key`），便于区分放行与拒绝。

一行记录的形状：

```json
{"time":"…","method":"POST","path":"/deepseekharness/v1/chat/completions","client":"127.0.0.1",
 "route":"openai:chat","dialect":"openai","auth":"any","status":200,"ok":true,"ms":1173,
 "request":{"model":"my-custom-name","messages":[{"role":"user","content":"…"}]},
 "response":{"id":"chatcmpl-…","choices":[{"message":{"content":"ok"}}]}}
```

- `request` / `response` 是**原样的请求体与答复体**（每侧最多 32 KiB，超出截断并标 `truncated`）；SSE 记原始事件文本，HTML 控制台页只记字节数。
- 不记录中间过程：DSH 会话里的工具调用、文件读写、思考过程都不进日志。
- 失败请求同样有记录，并带 `"error":{"code":…,"message":…}` 与真实 `status`。
- 写日志失败只记一条 `warn`，不会影响 HTTP 应答。
- **清空日志**：配置页「日志上限（字节）」右侧的「清空日志」按钮（等价于 `POST /_log`）删除当前日志文件和 `.1` 轮转文件，返回每个被删文件与其字节数；日志本来就不存在也算成功。清空操作本身不记入日志，因此文件会一直保持为空，直到下一个真实请求重新写入。删除的是当前生效的 `logPath`，请求体里的路径不会作为删除目标；删除按写入队列排序，已排队的记录会被一并删除。

### 在线查询

`GET http://127.0.0.1:8790/log`（等价 `GET /logs`）打开日志页；加 `?format=json` 返回同样的视图模型。JSON 里返回每个记录的完整视图（请求体/答复体仍受 32 KiB 采集上限），不受页面 1200 字符预览的限制。

| 参数 | 默认值 | 说明 |
|---|---|---|
| `scope` | `api` | `api` 只看模型请求；`all` 连控制台页、健康检查等服务器自身请求一起显示 |
| `limit` | `20` | 返回的最新条数，1–200 的整数；大于 200 按 200 处理并在页面提示 |
| `date` | 今天 | `YYYY-MM-DD`，表示“该本地日期及更早”，从这天往回查 |

每条记录带 `category`（`api` / `server`），页面上的范围选择就是按它过滤；默认视图只含 API 请求，健康检查/控制台访问要切到“全部”才出现。旧版本写入的记录没有 `category` 字段，查看时按 `route` 推导：`openai:chat`、`anthropic:messages`、`*:models`、`*:count_tokens` 归为 API，其余（含控制台与健康检查）归为服务器。

页面会固定显示**日志里最早的一条记录**（跨 `.1` 轮转文件），并给出总条数、当前条件命中条数与本次显示的条数；每条记录可展开查看请求体与答复体（页面里每侧预览 1200 字符，完整内容走 `?format=json`）。

## 回复缓存

默认开启。缓存键是**拼接后的提示词文本 + 按顺序的图片字节**的 SHA-256；`model`、`temperature`、`max_tokens`、消息组织方式都不参与匹配，所以同一模型输入换一种写法仍会命中。OpenAI 与 Anthropic 两种方言共享同一份缓存。

- **命中**：直接从 `~/.dsh/localapi/cache.jsonl`（可用 `cachePath` 改）回放答复，不再新建对话；响应头带 `x-dsh-cache: hit`，`x-dsh-session-id` 仍指向最初产生该答复的对话。
- **并发合并**：相同输入在第一个请求还没结束时再次到达，会共用同一次运行，响应头带 `x-dsh-cache: shared`，不会重复请求模型。
- **只缓存正常结束**：只有 `finish_reason: stop` 的答复会写入；截断（`length`）、超时、错误以及需要人工输入的回合不缓存，日志里记 `cache: "skipped"`。
- **持久化与淘汰**：每次成功答复追加一行 JSONL；重启后重新载入。超过 `cacheMaxEntries`（默认 500）时丢弃最久未命中的条目并重写文件。
- **清空缓存**：配置页「缓存条数上限」右侧的「清空缓存」按钮（等价于 `POST /_cache`）立即清空内存索引并删除缓存文件，文件本来就不存在也算成功；之后的相同输入重新运行模型。删除的是当前生效的 `cachePath`，请求体里的路径不会作为删除目标；缓存写入与清空按队列排序，已排队的写入不会在清空后把文件重新建出来。
- **命中修复**：`cacheUnarchiveOnHit`（默认开启）在命中时若原对话已归档会自动取消归档；`cacheRestoreMissingOnHit`（默认关闭）在确认原对话已消失时，用缓存里的提示词与答复重建一个新对话，并把新 id 写回缓存。它的子选项 `cacheClearMissingOnHit`（默认关闭，仅在父项关闭时生效）走另一条路：删除这条失效缓存，并把当前请求当作未命中——重新运行模型，新答复照常写回缓存。两个分支互斥，父项开启时由重建接管；存储读不出来时视为“未知”，既不重建也不删除。
- **并发额度**：缓存命中与合并的请求都不占用 `maxConcurrentRuns` 名额。
- **日志与页面**：请求日志记录 `cache`（`hit` / `shared` / `skipped`）、`cacheKey`（前 16 位）与 `cacheRepair`（`unarchived` / `restored` / `archived` / `cleared`）；被清除的命中按未命中记录（不带 `cache`），只带 `cacheRepair: "cleared"`。`/log` 页会显示缓存标记，`/config` 页提供上面六个配置项和「清空缓存」按钮，`/info.behavior` 暴露 `replyCache`、`replyCacheUnarchiveOnHit`、`replyCacheRestoreMissingOnHit`、`replyCacheClearMissingOnHit`（最后一项只在父项关闭时才为 `true`），`/info.endpoints.cacheClear` 给出清空端点。

## 行为

- **过程留在 DSH**：中间的思考、工具调用、文件读写与验证全部发生在 DSH 会话内部，HTTP 只返回**最终答复**（最后一条助手消息的文本）；要查看过程，打开 DSH 里对应的对话即可。
- **位置**：默认工作区（与 GUI 首次启动创建的默认工作区一致）；可用 `workspacePath` 覆盖。会话会正常出现在该工作区的对话列表里。
- **权限**：创建会话后立即写入两条日志记录——沙箱模式 `sandboxMode`、审批策略 `approvalPolicy`。默认是「工作区内修改 + 从不询问」，即可以改工作区里的文件，工作区外的越权请求会被直接拒绝而不是挂起等待。
- **后台运行**：不需要打开该对话，也不依赖浏览器；运行结束后对话保留在列表中，可随时打开继续追问（GUI 里的追问不影响中转接口）。
- **单轮**：只取最后一条 `user` 消息作为提示词，`system` / `developer` 消息按原文拼在它前面；更早的历史不会转发，服务不维护会话状态。Anthropic 方言取顶层 `system` 与最后一条 `user` 消息。图片从最后一条 user 消息提取，见“图片输入”。
- **图片**：OpenAI `image_url` / `input_image` 与 Anthropic `image` 会转成 Harness 附件，与同一条提示词一起下发；只有图片时用占位文本，Host 拒绝图片时返回 400 `image_rejected`。
- **ping**：最后一条 user 文本恰好是 `ping`（不区分大小写、不带图片）时本地返回 `pong`，不创建对话、不请求模型，响应头有 `x-dsh-latency-ms` 与 `x-dsh-ping`。
- **方言**：路径末尾命中 `chat/completions` 走 OpenAI 形状；`messages`、`messages/count_tokens` 走 Anthropic 形状；路径中出现 `anthropic` 段时 `models` 也返回 Anthropic 形状，错误体同样按方言输出。
- **流式**：`stream: true` 时按 SSE 返回，`stream_options.include_usage` 支持用量块；文本是在运行结束后按块下发的（不是逐 token 实时转发）。
- **结果**：返回最后一条助手消息的文本；回合以 `max-tokens` 结束时 OpenAI `finish_reason` 为 `length`、Anthropic `stop_reason` 为 `max_tokens`，否则为 `stop` / `end_turn`。响应头 `X-DSH-Session-Id` 给出对应会话 id（`ping` 快速应答没有该头）。
- **用量**：`usage` 是这一轮所有模型步的合计，OpenAI `prompt_tokens` 含模型侧前缀缓存命中并在 `prompt_tokens_details.cached_tokens` 中单列；Anthropic 换算为 `input_tokens` / `output_tokens`，模型侧缓存命中另列 `cache_read_input_tokens`。
- **配置**：配置页只回填覆盖项，留空的输入框与保持默认项的下拉框不写入存储，保存后回落到 Loader 行或内置默认值；保存只写插件自有文件并就地重绑监听，DSH 的 profile 配置保持不变。
- **日志**：每个请求写一行 JSONL，含请求与答复的有限字节；记录的 `route` / `dialect` 区分 `openai:*`、`anthropic:*` 与 `console:*`；日志故障不影响接口答复。`/log` 页默认只显示 API 请求，`scope=all` 连服务器自身请求一起显示；配置页的「清空日志」删除当前日志与 `.1` 轮转文件。
- **回复缓存**：默认开启，相同模型输入直接回放历史答复，不新建对话、不占用并发数；命中时响应带 `x-dsh-cache: hit`，与正在运行的相同请求合并时带 `shared`。缓存只记录正常结束（`finish_reason: stop`）的答复；截断、超时、错误与需要人工输入的回合不缓存。请求日志记录 `cache` / `cacheKey` / `cacheRepair`。
- **错误**：模型报错 → 502；超时 → 504；运行中请求人工输入/审批 → 409（同时取消该回合，对话仍保留）；密钥缺失/错误 → 401；`modelMode: exact` 下目录外的模型名 → 400（消息列出可用 id）；并发超限 → 429；未知路径 → 404（消息列出可用路由）。

## 限制

- 只接受回环请求，且刻意不返回 CORS 头：浏览器页面无法直接调用。
- 不支持文件输入、多轮上下文、Anthropic 的 tool_use / tool_result 回放（`tool_result` 里的文本会被拼进提示词，工具调用本身不返回给客户端）；图片输入支持 png/jpeg/webp/gif，见“图片输入”。
- 回复缓存命中不会再请求模型，但如果原对话已被归档或被删除，默认会取消归档；可选的重建子选项与同步清除子选项默认都关闭，开启同步清除后，对话已消失的命中会被当作未命中重新运行模型。缓存键只覆盖提示词与图片字节，`model`、`temperature` 等不参与匹配。
- 每个模型请求都会新建一个对话（`ping` 探测除外）；频繁调用会在默认工作区留下较多会话，可自行归档。
- 新建的对话在运行结束后仍保持为活动会话（和你在 GUI 里打开过的对话一样），因此高频长期调用会累积会话对象与内存；DSH 不会自动删除会话。
- 实际模型、预设、工具都由 DSH 会话决定，客户端的 `model` 字段只回显、不路由（除非开了 `modelMode: exact`，那时只做目录校验）。

## 排错

| 现象 | 原因与处理 |
|---|---|
| 启动失败，日志 `cannot listen on 127.0.0.1:8790` | 端口被占用，改 `port` 或结束占用进程 |
| 配置页保存后提示新地址未就绪 | 新端口被占用；改回原端口，或检查 DSH 日志 |
| `503 no default workspace is available` | 该配置里没有可用的默认工作区，设置 `workspacePath` 为已存在的绝对目录 |
| `401 invalid API key` / `missing API key` | `apiKeyMode: exact` 时需 `Authorization: Bearer <apiKey>` 或 `x-api-key: <apiKey>`；`any` 时只需任意非空值 |
| `400 model "…" is not offered` | `modelMode: exact` 下只接受 DSH 模型目录里的 id，错误信息会列出可用值 |
| `400 "model" is required in exact model mode` | `exact` 模式下必须显式给 `model` |
| `400 image_rejected` | 图片格式不受支持，或 Host 拒绝图片（模型不支持图片输入等） |
| `413 image_too_large` | 单张图片超过 10 MiB，或一次请求的图片合计超过 24 MiB |
| `400 too_many_images` | 一次请求超过 8 张图片 |
| `400 localapi: "apiKeyMode: exact" needs a non-empty "apiKey"` | `exact` 模式必须同时配置非空的 `apiKey` |
| `404 no endpoint for …` | 路径末尾没命中端点；参考“路径匹配”一节 |
| `504` | 任务过长，调大 `requestTimeoutMs` 或简化提示词 |
| `409 input_required` | 运行中需要人工输入/审批，改用 `approvalPolicy: never` 或简化任务 |
| 日志文件没有出现 | 检查 `logRequests` 与 `logPath`；写日志失败会在 DSH 日志里给出一次警告 |

## 许可证

[MIT](LICENSE)，版权归 frycod128 所有。
