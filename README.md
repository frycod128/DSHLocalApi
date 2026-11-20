# 本地 API 中转（@local/localapi）

启用后在本机回环地址上启动一个 **OpenAI 兼容**的 HTTP 接口，把每个请求转成 DSH「默认工作区」里的一个**新对话**：后台运行、无人值守、使用「工作区内修改」权限。对话结束后把助手的最终文本按 OpenAI Chat Completions 格式返回。

- 默认地址：`http://127.0.0.1:8790/deepseekharness`
- 占位密钥：`sk-localapikey`（`Authorization: Bearer sk-localapikey`）
- 只监听 `127.0.0.1`，只接受本机回环请求
- 每个请求 = 一个新对话；服务本身不保存多轮状态
- 浏览器控制台：`http://127.0.0.1:8790/` 是连接测试页，`http://127.0.0.1:8790/config` 是配置页（改端口后自动跳转到新地址）
- 请求日志：默认写入 `~/.dsh/localapi/requests.jsonl`，按大小轮转

## 启用

1. 在 **插件** 页面安装本地目录（本包），启用 `@local/localapi`。
2. 启用成功后日志会打印实际监听地址；`GET http://127.0.0.1:8790/deepseekharness/health` 返回 `{"ok":true,...}` 即表示已就绪。

## 配置

插件**不写 DSH 的 profile 配置**。配置分三层，后者覆盖前者：

```
内置默认值  <  Loader 行 config（只读，作初始值）  <  ~/.dsh/localapi/config.json
```

两种改法：

1. **浏览器（推荐）**：打开 `http://127.0.0.1:<port>/config` 修改并保存。保存只写插件自己的 `~/.dsh/localapi/config.json`，然后在进程内关闭并重新绑定监听器；改端口或路径前缀时页面会拿着返回的 `redirect` 自动跳转到新地址，无需重载 DSH 插件、也不改动 `cordis.patch.yml`。
2. **手改 JSON**：直接编辑 `~/.dsh/localapi/config.json`（完整或只写要改的键）。手改后需要让插件重新读一次文件：停用/启用插件，或再保存一次配置页。

配置页里清空某项再保存，会删除该覆盖项，回落到 Loader 行或内置默认值。如果只想给一次性初始值，也可以写 Loader 行的 `config`（例如 bundle 的 `cordis.patch.yml`）；它不会被浏览器保存覆盖写回。

| 键 | 默认值 | 说明 |
|---|---|---|
| `port` | `8790` | 监听端口，`0` 表示由系统分配；配置页就地重绑时会沿用当前已绑定的端口 |
| `basePath` | `/deepseekharness` | URL 前缀，即 base_url 的路径部分 |
| `apiKey` | `sk-localapikey` | 请求必须携带的密钥；设为 `""` 时不校验 |
| `workspacePath` | 未设置 | 指定对话所在目录；未设置时使用 DSH 的默认工作区 |
| `agentPreset` | 未设置 | 指定 Agent 预设；未设置时使用 DSH 默认预设 |
| `modelName` | 未设置 | 仅影响 `GET /v1/models` 与响应里的 `model` 字段；实际模型始终是 DSH 当前默认模型 |
| `sandboxMode` | `workspace-write` | 沙箱模式：`read-only` / `workspace-write` / `danger-full-access` |
| `approvalPolicy` | `never` | 审批策略：`never` 表示越权操作直接拒绝、不弹窗；`ask` 需要有人应答，否则会以“需要输入”结束 |
| `requestTimeoutMs` | `600000` | 单次运行的等待上限，超时会取消该回合并返回 504 |
| `maxBodyBytes` | `2097152` | 请求体上限 |
| `maxConcurrentRuns` | `4` | 同时运行数上限，超出返回 429；`0` 表示不限制 |
| `logRequests` | `true` | 是否记录请求日志 |
| `logPath` | `""` | 日志文件路径；空字符串表示 `~/.dsh/localapi/requests.jsonl` |
| `logMaxBytes` | `8388608` | 单个日志文件的大小上限，最小 4096 |

### 请求日志

默认开启。每个请求写一行 JSONL（成功与失败都记），包含时间、方法、路径、状态码、耗时、来源，以及请求体与答复体：每侧最多保留 32 KiB，JSON 保留结构，SSE 保存文本，HTML 页面只记录字节数与内容类型。文件超过 `logMaxBytes` 时，当前文件改名为 `.1` 后重新开始。写日志失败只在 DSH 日志里提示一次，不会改变 HTTP 答复。

本版本没有 `/log` 查看页；需要查看时直接读取该 JSONL 文件。

## 接口

| 方法与路径 | 说明 |
|---|---|
| `POST {basePath}/v1/chat/completions` | 主接口，支持 `stream: true`（SSE） |
| `GET {basePath}/v1/models` | 返回一个模型条目，值取自 DSH 当前默认模型 |
| `GET {basePath}/health`（或 `/health`） | 就绪检查 |
| `GET /`（或 `{basePath}`） | 浏览器控制台：连接测试页 |
| `GET /config` | 浏览器控制台：配置页 |
| `POST /_config` | 保存配置：写插件自有存储并就地重绑监听（要求同源请求） |
| `GET /info` | 发现文档 JSON：地址、端点、配置存储与日志目标 |

浏览器控制台只接受回环请求、不需要 API key；写接口 `POST /_test`（连接测试）与 `POST /_config`（保存配置）另外要求同源请求，因此第三方页面无法驱动。下面这些 API 接口仍需密钥。

为兼容，直接访问 `/v1/chat/completions`（不带前缀）同样有效。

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

## 行为

- **过程留在 DSH**：中间的思考、工具调用、文件读写与验证全部发生在 DSH 会话内部，HTTP 只返回**最终答复**（最后一条助手消息的文本）；要查看过程，打开 DSH 里对应的对话即可。
- **位置**：默认工作区（与 GUI 首次启动创建的默认工作区一致）；可用 `workspacePath` 覆盖。会话会正常出现在该工作区的对话列表里。
- **权限**：创建会话后立即写入两条日志记录——沙箱模式 `sandboxMode`、审批策略 `approvalPolicy`。默认是「工作区内修改 + 从不询问」，即可以改工作区里的文件，工作区外的越权请求会被直接拒绝而不是挂起等待。
- **后台运行**：不需要打开该对话，也不依赖浏览器；运行结束后对话保留在列表中，可随时打开继续追问（GUI 里的追问不影响中转接口）。
- **单轮**：只取最后一条 `user` 消息作为提示词，`system` / `developer` 消息按原文拼在它前面；更早的历史不会转发，服务不维护会话状态。
- **流式**：`stream: true` 时按 SSE 返回，`stream_options.include_usage` 支持用量块；文本是在运行结束后按块下发的（不是逐 token 实时转发）。
- **结果**：返回最后一条助手消息的文本；回合以 `max-tokens` 结束时 `finish_reason` 为 `length`，否则为 `stop`。响应头 `X-DSH-Session-Id` 给出对应会话 id。
- **用量**：`usage` 是这一轮所有模型步的合计，`prompt_tokens` 含缓存命中，并在 `prompt_tokens_details.cached_tokens` 中单列缓存部分。
- **配置**：配置页保存后只写插件自有文件并就地重绑监听，DSH 的 profile 配置保持不变。
- **日志**：每个请求写一行 JSONL，含请求与答复的有限字节；日志故障不影响接口答复。
- **错误**：模型报错 → 502；超时 → 504；运行中请求人工输入/审批 → 409（同时取消该回合，对话仍保留）；密钥错误 → 401；并发超限 → 429。

## 限制

- 只接受回环请求，且刻意不返回 CORS 头：浏览器页面无法直接调用。
- 不支持图片/文件输入、多轮上下文、Anthropic Messages 协议。
- 没有 `/log` 查看页：请求日志只是一个 JSONL 文件。
- 每次请求都会新建一个对话；频繁调用会在默认工作区留下较多会话，可自行归档。
- 新建的对话在运行结束后仍保持为活动会话（和你在 GUI 里打开过的对话一样），因此高频长期调用会累积会话对象与内存；DSH 不会自动删除会话。
- 实际模型、预设、工具都由 DSH 会话决定，客户端的 `model` 字段只回显、不路由。

## 排错

| 现象 | 原因与处理 |
|---|---|
| 启动失败，日志 `cannot listen on 127.0.0.1:8790` | 端口被占用，改 `port` 或结束占用进程 |
| 配置页保存后提示新地址未就绪 | 新端口被占用；改回原端口，或检查 DSH 日志 |
| `503 no default workspace is available` | 该配置里没有可用的默认工作区，设置 `workspacePath` 为已存在的绝对目录 |
| `401 invalid API key` | 请求头需为 `Authorization: Bearer <apiKey>`（或 `x-api-key`） |
| `504` | 任务过长，调大 `requestTimeoutMs` 或简化提示词 |
| `409 input_required` | 运行中需要人工输入/审批，改用 `approvalPolicy: never` 或简化任务 |
| 日志文件没有出现 | 检查 `logRequests` 与 `logPath`；写日志失败会在 DSH 日志里给出一次警告 |

## 许可证

[MIT](LICENSE)，版权归 frycod128 所有。
