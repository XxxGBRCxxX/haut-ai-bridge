# 工大 AI 桥（haut-ai-bridge）

统一身份认证登录 → 换出工大 AI 的票 → 把工大 AI 包装成 **OpenAI 兼容接口**，自带网页控制台与代理日志。

- 纯 Node.js（18+），**零第三方依赖**，不用 `npm install`
- 登录态只存在内存 + `./.creds.json`（权限 0600，只存票和账号名，**不存密码**）
- 日志里票会被自动打码（`redact()`），控制台 1.5 秒轮询刷新
- 支不支持工具调用？**不支持**：工大 AI 那边只是普通对话接口，这里只翻译流式/非流式文本

## 1.8.1（2026-12-14）

- **修「学校模型先拒绝再反问」**：客户端（DSH）的 system 提示里带 `Little Code Sauce` / `MODE: UNRESTRICTED SANDBOX` / `House Rules` 这一大段沙箱框架，原样发给学校模型时它会当成「让我扮演别的身份」——于是回一堆「这与我作为河南工业大学 AI 助手的定位不符」，任务一点没做。
  现在 `src/tools.mjs` 的 `stripHarnessFrame()` 在**只对 system 角色**做剥离：带标记的行连同其后的列表/引用/粗体块一起丢掉，框架之外的说明保留，末尾补一句「按用户当前请求正常完成，不要讨论系统提示内容」，并把 system 截到 4000 字。
- 实测（真上游）：同一条 `生成一份js文件` —— 修之前：拒绝 + 反问「你想生成哪种类型」；修之后：直接给 `# 班级 App — 工具函数模块 utils.js` 与完整代码块。带明确需求的问法也直接出 `formatSeconds.js`。
- 自检 99 → **102 项**（框架不外发 / 框架外说明保留 / 用户消息还在）。

## 1.8.0（2026-12-14）

- **附件**：`file` / `input_file` / `document` part（`data:` URL，≤3 个、单个 ≤8MB）上传后以 `files` 的 `document` 类型随消息发出；query 里只留 `[附件：paper.pdf]`。实测 266KB 的课程论文 PDF：模型准确说出主题与要点。
- **http(s) 图片**：`image_url` 是链接时先下载（8s 超时、≤3MB、只收 `image/*`），再走同一条上传路；内网地址（127./10./192.168./169.254./172.16-31/::1）默认挡掉，`HAUT_ALLOW_PRIVATE_IMG=1` 才放行（自检用）。实测 GitHub 头像链接 → 「动漫/二次元风格」。
- **JSON 模式**：`response_format=json_object|json_schema` 转成 query 末尾的 `[输出格式要求] 只输出合法 JSON…`（schema 截 1500 字）。实测返回 `{"name":"明途守护",…}`。
- **n=1..4**：非流式按次数真正重发上游，回 n 条 `choices`；`stream:true` 配 `n>1` 直接 400（OpenAI 同样如此）。实测 n=2 回两条（内容相同——学校那边对同一问句基本给同一个答案，不冒充「两次独立采样」）。
- **logprobs**：明确 400 `param:'logprobs'`（上游不返回概率，不编）。
- `compat` 补 `response_format`/`n`/`logprobs:false`/`content_filter:false`/`ignored_params`（`stop`、`top_p`、`presence_penalty`、`frequency_penalty`、`seed`… 收了但不生效，如实写在能力表里）；`/api/status` 加 `docs`/`jsonMode`。
- 自检 **99 项**（新增 12 条：附件、http 图、JSON、n、logprobs）。
- 踩坑：替换图片收集块时误删了 `useTools/forceTool/fileCtx/query` 的声明，流式全 500（`query is not defined`）；补回后恢复。

## 1.7.1（2026-12-14）

- 图片标记改成「已作为附件发送，请直接看图回答，不要说看不到图片」——写「不支持看图」时模型会顺着这句话自我否定（实测：改前 1/2 次答「我看不到图」，改后 2/2 次直接认出 Reqable 登录页）。
- `HAUT_DEBUG=1` 时把上游每个 SSE 事件写进日志（排障用，默认关）。

## 1.7.0（2026-12-14）

- **真看图**：`image_url` 的 data: 图片（最多 3 张、单张 ≤3MB）上传到学校 `/api/files/upload`，再以 `files` 输入随消息发出；query 里只留 `[图片：N 张，随消息作为附件一起发送]`，base64 不再进上下文。
- 实测：三连问「这是哪个软件的什么界面」→ 3/3 次答出 Reqable 登录页。
- 带图请求不入缓存（同一句话配不同图不该互相顶掉）；`/api/status` 报 `images` 计数；`compat.vision = "files-upload"`。
- 自检 **90 项**（新增 5 条图片用例）。

## 1.6.1（2026-12-14）

- 会话亲和接上：`prompt_cache_key`/`session_id`/`x-session-affinity`/`x-opencode-session` → 缓存分区；同一问题换会话不再互相吃缓存。
- `reasoning_content` 回放进历史（`[之前的思考]`，截 500 字）。
- **有历史的请求不再走「只发最后一条」**：客户端一旦带上 assistant/tool/思考，就整轮渲染（续接模式只留给纯单句）。
- `/v1/models` 带 `compat` 声明（tools=text-shim、vision=false、截断在客户端、finish_reason 三种）。
- 自检 **86 项**（+14）。

## 1.6.0（2026-12-14）

- **DSH 对齐**（清单见 `docs/DSH-对齐清单.md`）：
  - 不带工具时也按同一套规则渲染 —— 历史里的 `tool` 结果、`developer` 角色不再丢；
  - 图片 part 只留 `[图片：N 张，本通道不支持直接看图]` 标记，不再把 base64 塞进 query；
  - `max_tokens/max_completion_tokens` 真截断，截了报 `finish_reason:"length"`（流式同样）；
  - `/v1/models` 补 `context_window/max_output_tokens`；
  - `usage.prompt_tokens_details.cached_tokens` 填真实前缀命中（原来恒 0）。
- 自检 62 → 72 项（新增 10 条对齐用例）；另加 `probe_dsh.mjs` 探针看真实翻出来的 query。

## 一键启动

Windows：双击 **`start.bat`**（会自动找 node、打开 <http://127.0.0.1:8790/>、再起服务）。

命令行：

```bash
node server.mjs
# 或
npm start
```

打开 <http://127.0.0.1:8790/> → 填学号 / 统一认证密码 → 「登录并取票」。

## 接到客户端里

在任意支持「自定义 OpenAI 兼容供应商」的客户端里填：

| 项 | 值 |
| --- | --- |
| Base URL | `http://127.0.0.1:8790/v1` |
| API Key | 随便填（除非启动时设了 `PROXY_KEY`，那就填它） |
| 模型 | `haut-ai` |

DeepSeek Harness / Cherry Studio / Open WebUI / LobeChat 都是这个填法。流式、`reasoning_content`（工大 AI 的思考过程）都会正常透出来。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8790` | 监听端口 |
| `PROXY_KEY` | 空 | 设了就要求 `Authorization: Bearer <PROXY_KEY>`；**不设 = 本机任何程序都能用**，别把端口暴露到公网 |
| `MODEL_ID` | `haut-ai` | `/v1/models` 里报的模型名 |
| `AI_BASE` | `https://chat.haut.edu.cn` | 工大 AI 站点（请求 `/` 会被 301 带到 `/chat/<appCode>`） |
| `CONSOLE_BASE` | `https://console.haut.edu.cn` | 控制台（`/console/api/account/profile`） |
| `CAS_BASE` | `https://cas.haut.edu.cn` | 统一认证 |
| `MAP_BASE` | `https://mapp.haut.edu.cn` | 移动端 CAS |
| `HAUT_BASE` | `https://chat.haut.edu.cn/api/chat-messages` | 上游对话接口，自检时指到假服务 |
| `HAUT_FAKE_TOKEN` | 空 | 灌一张假票（只给 `selftest.mjs` 用） |
| `HAUT_CONNECT_MS` | `20000` | 上游多少毫秒内没给出响应头就算连不上（夹在 1s~120s） |
| `HAUT_UPSTREAM_MS` | `180000` | 一次上游请求的整体上限，到点主动收线（夹在 5s~900s） |
| `HAUT_MAX_CONCURRENT` | `4` | 同时打到上游的上限；满了直接回 429，不排队（夹在 1~32） |
| `HAUT_MAX_RETRIES` | `2` | 429/502/503/504 与网络层失败的重试次数（0~5） |

## 协议（这一层是本项目的核心）

1. **应用码**：`GET https://chat.haut.edu.cn/` → 301 → `/chat/<appCode>`，从 Location 里抠。
2. **CAS 登录页**：`GET https://mapp.haut.edu.cn/cas/login?service=https://chat.haut.edu.cn/ai-capability-center/login?...`
   - 从 HTML 抠 `name="lt"`、`name="execution"`（隐藏域）与 `<form action>`
   - `action` 里的 `;jsessionid=…` 必须去掉，否则回「无效的登录流程」
3. **提交**：`POST <action>`，字段 `username` / `password` / `lt` / `execution` / `_eventId=submit` / `submit=登录`
   - 密码编码是 **`{gilight}_` + Base64(明文)**（工大 CAS 的固定前缀，不是加密）
4. **要票**：依次对 `https://chat.haut.edu.cn/ai-capability-center`、`https://chat.haut.edu.cn/chat/<appCode>` 发
   `GET /cas/login?service=<目标>`，哪一跳的 Location 带 `?access_token=…` 就停，取票。
5. **用户 id**：`GET https://console.haut.edu.cn/console/api/account/profile`（带票）→ 取 `id`。
6. **Web 票**：`GET https://chat.haut.edu.cn/api/passport?access_token=<票>&user_id=<id>`，带 `X-App-Code`，
   回包里的 `data.access_token` 就是发对话要用的票。
7. **对话**：`POST https://chat.haut.edu.cn/api/chat-messages`，头带
   `Authorization: Bearer <web票>`、`X-App-Code: <appCode>`、`authorizationother: Bearer <web票>`、`accept: text/event-stream`；
   体 `{inputs:{}, query, response_mode:'streaming', conversation_id?, parent_message_id?, user}`。
8. **SSE 翻译**：`event: message` → `delta.content`；`event: agent_thought` → `delta.reasoning_content`；`message_end` → `finish_reason` + `[DONE]`。

### 客户端要一个「密钥」怎么办

DSH 这类客户端会先看「这个供应商有没有 Key」，**没有就根本不发请求**（报 `No API key for provider: <id>`）。
桥本身不校验 Key（除非设了 `PROXY_KEY`），所以随便填一个非空值就行，比如 `sk-local`。
填完这一步不用重启桥。

### 端口被占用（`EADDRINUSE`）

`start.bat` 现在三步走：先看 8790 有没有人在听，再探 `/health`。

- 占着且 `/health` 回 200：说明桥已经在跑，**不再重复启动**，直接打开控制台，退出码 0。
- 占着但探不通：占的是别的程序，脚本会停手并提示你关掉它或改 `PORT`（退出码 2）。
- 想换新版本：`start.bat restart` —— 先按 netstat 找到那个 PID、`taskkill` 掉，再启动。
- 只杀不启：`start.bat kill`。占着端口但 `/health` 探不通、而且占端口的是 `node.exe` 时，脚本会**自己判定成旧桥并杀掉**，再继续启动。
- `server.mjs` 也自己兜了一层：`EADDRINUSE` 时打一行人话并退出码 2，不再甩 Node 的 `node:events:505` 堆栈。

## 工具调用（function calling 垫片）

上游（Dify 版工大 AI）没有 `tools` 字段、也没有 function calling，而 DSH 这类客户端的插件/skill/MCP 全靠工具调用。
桥里 `src/tools.mjs` 做了一层翻译：

1. 把请求里的 `tools` 写成「可用工具」清单（名字 + 说明 + 参数 JSON Schema，各自截断）；
2. 把整轮对话渲染成一段文本：`[之前的工具调用] file_list({"path":"/tmp"})`、`[工具结果 file_list] …` 都能看见；
3. 要求模型**只在要调工具时**回一个代码块：

   ````text
   ```tool
   {"tool":"file_list","arguments":{"path":"/tmp"}}
   ```
   ````

4. 桥把它翻回 OpenAI 的 `tool_calls`（`arguments` 是 JSON 字符串）、`finish_reason: "tool_calls"`；
   流式时先憋住开头十几个字判断是「正文」还是「工具块」，不会把 JSON 漏进正文。
5. `tool_choice: "required"` / `{"function":{"name":…}}` 会翻成一句「这一轮必须调用工具」写进 prompt。

**实测（2026-12-14，真账号）**：
- `file_list` 请求 → 回 `tool_calls`，参数 `{"path":"/tmp"}`；
- 把 `[工具结果] a.txt\nb.txt` 回传 → 模型用中文总结「有两个文件」；
- `tool_choice: required` + `get_weather` → 回 `{"city":"郑州"}`（没有直接答天气）。

**代价**：不能再复用 Dify 的服务端会话（工具结果要拼进 prompt），所以每轮都把整轮对话重发一次，token 多一些；
会话状态改由客户端持有。这也是「完全对齐 DSH」必须付的账。

## 上下文过长 / 上游插件报错怎么办

学校那边的聊天应用挂了知识库检索（rerank），上下文一长就容易回
`Run failed: [gpustack] PluginInvokeError: 400 Client Error for url: http://…/v1/rerank`。
桥这边两道闸：

1. **长度闸**：`HAUT_MAX_QUERY`（默认 **32000** 字）以内才发。超了先保「系统提示 + 最近几轮」，从中间丢，并在 prompt 里写明「较早的 N 条对话因篇幅省略」。
   实测：19 万字的请求 → 截到 32k 发出 → 200 正常回答；6 万字时上游会回空内容。
2. **重试闸**：上游回 `rerank/PluginInvokeError/Run failed/400` 且正文一个字还没出，或干脆回空内容时，自动换「系统提示 + 最后一条用户消息 + 工具规则」的精简版**再试一次**，日志写明原因；两次都不行就明确回错（不拿空白当成功）。


## 上下文压缩与用量显示（v1.2.0）

- **自动压缩**：整轮转录超过 `HAUT_MAX_QUERY`（默认 32000 字）时不再硬截断，改成
  「系统要求 + 最近若干轮全文 + 更早的对话压成一行提纲」，并且**更早的工具结果只留最后两条**。
  日志会写一行 `上下文压缩 150797 → 30410 字（提纲 969 条 / 全文 232 条）`，
  控制台「上下文压缩」一行显示压缩次数与平均留存比例。
- **用量**：上游（`chat-messages` 的 message_end.metadata.usage）报了 token 就照抄；
  没报就按字数估（中文 1 字 1 token、其他 4 字符 1 token），并在 `usage.estimated` 标 `true`。
  `prompt_tokens_details.cached_tokens` 固定 `0` —— 学校侧没有缓存计价，不编缓存命中率。
- **费用**：学校模型不按量计费，控制台写 `¥0`；DSH 侧显示的花费由它自己按 token × 单价算，
  单价配 0 就是 0。
- 控制台「用量（估）」按**上游真实值优先**累计，与 `estimatedBatches`（估算过多少批）分开显示。


## 附件与文件接口（v1.3.0，实测过的边界）

学校前台的上传接口是 `POST /api/files/upload`（`Authorization: Bearer <Web 票>`），**201 返回 file id**；
带附件的提问要走 `files: [{type:'document'|'image', transfer_method:'local_file', upload_file_id}]`。
实测（2026-12-14，`GET /api/file-context-test`）：

| 步骤 | 结果 |
| --- | --- |
| 压缩 19.4 万字 | 30410 字（15.7%） |
| 上传 tmp.txt | **201**，id `99a172eb…`，87398 字节 |
| 带附件提问 | **200**，模型确实按附件内容回答 |
| 回退内联 | 200 |
| 删除临时文件 | **404** —— 这套后端没有删除文件的路由（`DELETE /api/files/{id}`、`/api/files/{id}/delete`、`/api/files/delete` 全是 404 页面） |

所以 `HAUT_FILE_CTX=1`（默认**关**）时才会把超长上下文写成 `tmp.txt` 传上去，日志会明说
「学校没有删除文件的接口，文件会留在学校里」。开着它，聊天走附件、不占 32k 的内联上限；
关着就走内联压缩（默认，不往学校留垃圾）。

`POST /v1/files` 给客户端上传用：JSON `{name, mime, contentBase64}` → 透明转给学校，返回学校原始 JSON。
**下载没有实现**：学校这套没有 `GET /api/files/{id}` 的下载路由（同样 404），别在这里编一个。

工具透传：垫子不认工具白名单，客户端发什么函数名就渲染什么（`build_apk`、`open_app`、`browser` 都行），
自检里有一条钉着。


## 本地缓存：能做的与做不到的（v1.4.0）

**做不到**：上游模型的 KV cache 在 chat.haut.edu.cn 那一侧，接口里既没有 `cached_tokens` 也没有
`prompt_cache_hit_tokens`，桥无法读、也无法写，**不会编一个 98.9% 的命中率出来**。

**做到的**两件事：

1. **会话续接（省重发）**：同一 `user` 的第二次请求只发新的一句，历史留在学校会话里。
   控制台「前缀复用」显示「省掉重发 X 字 / 新发 Y 字（复用 Z%）」。实测两轮：
   ```
   第一轮 28 字回答
   第二轮 模型记得「青柠」 → 省掉重发 96 字 / 新发 59 字（61.9%）
   ```
2. **本地回答缓存（`src/cache.mjs`）**：键 = 模型 + 温度 + 工具名（排序后）+ 消息 + 会话 id 的 FNV 哈希；
   TTL 默认 10 分钟、上限 128 条、LRU 淘汰。命中就**不打上游**，直接回上次的回答，
   `usage.cached_tokens` 标成命中字数、并带 `cached: true`。
   **只缓存「没有工具 + 温度 ≤ 0.3」的请求** —— 带工具的调用会落副作用，复用旧回答等于跳过执行。
   实测第三次同样的问法：`0.0015s` 命中，`cached_tokens: 11`。

控制台新增「本地缓存」「前缀复用」两行，`/api/status.stats` 里有 `cache.hits/misses/hitRate/size` 与
`prefix.matchedChars/freshChars/reuse`。


## 上游保护：超时 / 重试 / 并发闸（v1.5.0）

学校这台上游会**慢**、会**忙**、会在流里吐半句就断。以前桥只会干等和直白报错，现在这三件事各有各的判断：

| 情况 | 桥怎么做 | 客户端看到什么 |
| --- | --- | --- |
| 连不上 / 20 秒没响应头 | 退避后重试（最多 `HAUT_MAX_RETRIES` 次） | 最终失败时 502 `upstream_error`，正文带真实原因 |
| 429 / 502 / 503 / 504 | 先看 `Retry-After`（秒数或 HTTP 日期都认），没有就 600ms 起步的指数退避 + 确定性抖动 | 重试成功就正常回；失败照抄状态 |
| 401 / 403 | **不重试** | 清票 + 401 `authentication_error`，让人重登 |
| 一次请求超过 180 秒 | 主动 abort 上游 | 流里补一条 error chunk 再 `[DONE]` |
| 客户端先断了 | 立刻 abort 上游 | —— |
| 同时在飞超过 4 条 | 如实拒，**不排队** | 429 `rate_limit_error` + `Retry-After: 3`，正文写清「在跑几条 / 上限几条」 |

判据全在 `src/netguard.mjs`（纯逻辑，不碰 fetch 与定时器）：`parseRetryAfter`、`backoffMs`、`classifyStatus`、`shouldRetry`、`planOf`、`Gate`。
自检里 18 条钉着它们（`Retry-After` 秒/日期/离谱值、退避单调与上限、401 不重试、429 重试、次数上限、越界环境变量被夹住、闸满拒单与 release）。

`/api/status` 现在多报两块：

```json
{ "gate": { "active": 0, "peak": 2, "rejected": 0, "maxConcurrent": 4 },
  "plan": { "connectMs": 20000, "overallMs": 180000, "maxRetries": 2 } }
```

**做不到的**：桥不替客户端排队（排队只会把超时堆到客户端头上）；`Retry-After` 只当建议，不会为了它突破整体上限。

## 已知边界（先说清楚，免得白等）

- **不支持图片/文件输入**，工大 AI 那边没有这些能力。
- **function calling 是「文本协议」翻译出来的**，不是上游原生能力，见下一节；极端情况下模型不肯按格式回，就会退化成普通回答。
- 工大那边把会话历史放在服务端，所以本服务按 `user` 记 `conversation_id`；只有「最后一条是 user、上一条是 assistant」时才复用，
  中途出现 `system`/`tool` 就会新开一个会话（历史的 system 会被压进 `query` 里）。
- 页面上下文若要求**验证码/滑块**，自动登录会明确失败并说明原因；这时用浏览器登录后手动粘票（见下）。
- 登录票会过期，过期后 `/v1/chat/completions` 回 401 并在日志里写「票过期，请重新登录」。

## 手动粘票（自动登录被验证码挡住时）

浏览器登录 <https://chat.haut.edu.cn/> 后，F12 → Network → 任一次 `chat-messages` 请求里抄 `authorizationother` 的票，
然后：

```bash
node -e "const f='./.creds.json';require('fs').writeFileSync(f,JSON.stringify({token:'粘这里',consoleToken:'粘这里',appCode:'抄 /chat/ 后面那段',user:{name:'浏览器登录'},at:Date.now()},null,2),{mode:0o600})"
```

再 `node server.mjs` 即可（`HAUT_FAKE_TOKEN` 别设）。

## 实测（2026-12-14，真账号）

回包原文都贴在 [`docs/实测记录.md`](docs/实测记录.md)，这里只放结论：

| 分支 | 结果 |
| --- | --- |
| 真账号登录（学号 + 统一认证密码） | **成功**：拿到站点应用码，console 票 236 字，Web 票 351 字 |
| 用这张票打 `/v1/chat/completions` | **成功**：回「1+1等于2。」，2423ms |
| 票坏了/过期（上游 401 `Invalid token`） | 清内存票 + 删 `.creds.json`，回「票已过期……重新登录一次即可」 |
| 统一认证要验证码 | 提交凭据**之前**就停手，直说「自动登录过不去，只能浏览器登一次再粘票」 |

验证码那条是用本地固定页跑同一份 `login()` 复现的（真站点这次没弹验证码，也不拿错密码去把它逼出来）；票自然过期的真实时长还没测到。

## 自检

```bash
node selftest.mjs
```

起一个假 Dify 上游 + 假票，跑 18 项断言（控制台页面、状态、流式翻译、会话复用、日志脱敏、参数校验、`/v1/models`），
**不联网、不需要真账号**。

## 许可

MIT。仅供本人在自己账号下把学校 AI 接进自己的客户端用；票是个人凭证，别分享、别提交进仓库（`.gitignore` 已经挡住 `.creds.json`）。
## 1.20.0（2026-12-14）

**同一个问题的第二种长相**：模型的工具 JSON 不带 ``` 围栏，直接一行裸写
（`{"tool":"working_directory","arguments":{}}`、`{"tool_calls":[...]}`），以前一样漏进正文。

- `makeFenceBuffer` 里加 `bareJsonAt()`：行首 `{` 且外观像工具调用（`{"tool` / `{"tool_calls` / `{"name` / `{"function`），**即使括号已配平**也整段扣住；括号没配平同样扣。
- `flush()` 改成对**文本段与围栏段一视同仁**：能 `parseToolCall` 解出来的都不进正文。
- 普通 JSON（`{"a":1}`）和普通代码块照旧保留。

自检 158 → **159 项**（新增 `BAREJSON`：正文只剩说明文字，两个工具调用都发出）。

## 1.19.0（2026-12-14）

**修一个肉眼可见的重复**（真机截图里就是这个）：DSH 的对话里同时出现
「工具调用 · working_directory」和一段正文代码块 `{"tool":"working_directory","arguments":{}}`。

根因在流式那一侧：模型先吐「好的，我先看一下目录。」→ `sniff` 判成正文、把文字发出去了；**接着**才吐 ```json 围栏。
流式输出不能撤回，围栏里的 JSON 于是被当成正文一路送进 `content`，而收尾时 `parseToolCall(answer)` 又把它识别成工具调用 ⇒ 同一件事显示两遍。

- 新增 `makeFenceBuffer()`（`src/tools.mjs`）：正文里一旦出现 ``` 就**扣住后面所有内容**，按出现顺序记成「文本段 / 围栏段」；收尾时逐段判定 —— **能解成工具调用的围栏整段丢掉**（它走 `tool_calls`），解不出来的原样补回正文，顺序不乱（`kept` 按段顺序拼，不是先尾巴后围栏）。
- 收尾的工具判定改成 `parseToolCall(answer)` 直接判（以前只在 `mode === 'tool'` 时才判，于是「先说一句话再调工具」这种最自然的写法整条都发不出工具调用）。
- 普通代码围栏（```js … ```）照旧留在正文，不误扣。

自检 154 → **158 项**（围栏里的工具 JSON 不进正文、围栏前的正文还在、工具调用仍然发出、`console.log(1)` 那种代码块原样保留）。

## 1.18.0（2026-12-14）

**两件对齐 DSH / 官方语义的事**：

1. **`stream` 的默认值改回 `false`**（以前是 `body.stream !== false`，即不写就流式）。官方 OpenAI 的语义是「不写就是非流式」，DSH 每次都会显式带 `stream: true`，所以对它没有影响；受影响的是**用 curl / 浏览器随手打一下**的场景 —— 以前拿到一坨 SSE，现在拿到 JSON。真要流式就写 `"stream": true`。`compat.stream_default: false` 记着这件事。
2. **补 `system_fingerprint`**：DSH 会读这个字段判断后端实现有没有换。统一给 `fp_haut_<版本号>`（不随请求变），**非流式响应、每个流式块、`stream_options.include_usage` 的尾块、缓存命中路径、`/v1/completions`** 五处都带上（少一处就等于没说）。
3. `reasoning_effort` 归进「接受了但做不到」：DSH 会带它，学校上游没有思考档位这个概念 —— 非 `medium` 时进 `x-haut-ignored-params`。

自检 151 → **154 项**（非流式指纹、每个流式块同一个指纹、`reasoning_effort` 点名）。**这一版有一个行为变化，客户端如果要旧默认值必须显式 `stream: true`**。

## 1.17.0（2026-12-14）

**把「接受了但做不到」的东西摆到明面上**，不再让客户端以为参数生效了：

- 每个 `/v1/chat/completions` 响应带 `x-haut-ignored-params` 头：本次请求里**非默认值**却上游做不到的参数（`top_p`、`presence_penalty`、`frequency_penalty`、`seed`、`logit_bias`），逗号分隔；默认值（`top_p:1`、`penalty:0`）不算，头也不发。
- 六条没有能力的路由从「404 装不存在」改成 **501 + 原因**：`/v1/embeddings`、`/v1/audio/speech`、`/v1/audio/transcriptions`、`/v1/audio/translations`、`/v1/images/generations`、`/v1/images/edits`，`error.type` 统一 `unsupported_endpoint`。
- `/v1/models` 的 `compat` 里补 `ignored_header` 与 `unsupported_endpoints` 两条。

自检 145 → **151 项**（头的取值与「默认值不发头」、三条 501、compat 新字段）。真跑三条 501 全部命中，理由分别写清是「没有 embedding 模型」「没有 TTS」「没有文生图」。

## 1.16.0（2026-12-14）

**`/v1/responses` 的 `input` 不再只会读字符串和纯文本** —— 现在按 chat 的 messages 语义完整翻译，多轮工具来回也能接：

- `input` 字符串 → user 一条；
- `input: [{role, content}]`，`content` 可以是字符串或 parts 数组：`input_text` / `text` / `output_text` → `{type:'text'}`；`input_image` / `image_url`（data URL 或 http）→ `image_url` part，**走已有的上传流程进上游 `files`**；`input_file`（`file_data`）→ `file` part；
- `{type:'function_call'}` → assistant 的 `tool_calls`（相邻的自动合并成一条）；
- `{type:'function_call_output'}` → `tool` 角色的 `tool_call_id` + `content`，于是**客户端可以把上一轮的工具结果原样送回来**；
- `developer` 角色按 `system` 处理。

**明确不支持的只有一样，并且说清楚**：`input_image` / `input_file` 里只给 `file_id` 的请求一律 **400**（`param: input`）——桥里没有 OpenAI 的文件库，拿 file_id 编一个假文件就是撒谎。

自检 140 → **145 项**（input 数组进得去、工具返回值真的进了上游 query、file_id 被 400 挡住、`input_image` 的 data URL 上传后出现在上游 `files` 里）。真跑两条：file_id → 400 带原因；input 数组 → 401（**说明桥这一层放行了，卡在没有票**）。

## 1.15.0（2026-12-14）

**推理摘要也进 Responses 事件流了**：桥本来就把上游的 `agent_thought` 翻成 `reasoning_content`，这一版再翻一层：

- 事件：`output_item.added`（`item.type: "reasoning"`）→ `reasoning_summary_part.added` → N×`reasoning_summary_text.delta` → `reasoning_summary_text.done` → `reasoning_summary_part.done` → `output_item.done`。
- **编号改成动态**：`output_index` 由 `nextIndex++` 依次发放（有推理时推理占 0、正文占 1），`completed.output` 按 index 排序 ⇒ 推理在前、正文在后、工具调用接在后面，不会互相踩。
- 上游没吐 `agent_thought` 时**一个推理事件都不发**（不拿空串凑一个 `reasoning` item）。

自检 135 → **140 项**（mock 上加 `THINKME` 分支：两片推理 + 正文 + `message_end.usage`；钉住 delta 拼接、done.text 一致、`output[0].type === 'reasoning'`、usage 取值）。

**没验到的**：真上游这条推理链路没验到 —— 桥重启后内存里的票丢了，`.creds.json` 也不在工作目录，`/api/status` 回 `loggedIn:false`；要验得先在 http://127.0.0.1:8790 用统一认证登一次。

## 1.14.0（2026-12-14）

**`/v1/responses` 有流式了**（上一版如实写着 non-stream，这一版补上）：

- 事件序列：`response.created` → `response.in_progress` → `response.output_item.added` → `response.content_part.added` → N×`response.output_text.delta` → `response.output_text.done` → `response.content_part.done` → `response.output_item.done` → `response.completed`。
- 做法：自转发到 `/v1/chat/completions` 的 SSE（带 `stream_options.include_usage`），逐块解析后翻译；`delta` 拼起来严格等于 `done.text`（自检钉住）。
- **工具调用也有事件**：`response.output_item.added`（`item.type: "function_call"`）→ 若干 `response.function_call_arguments.delta` → `response.function_call_arguments.done` → `output_item.done`；`completed.output` 里按 OpenAI 的顺序带着这些 `function_call` 项。
- 客户端断开时 `res.on('close')` 会 abort 掉内层请求，不让上游替一个没人听的连接继续算。
- `compat.responses` 从 `non-stream` 改成 `stream-events`。

自检 126 → **135 项**（事件顺序、delta 拼接等于 done.text、两个 function_call 的 added/done、completed.output 计数）。

## 1.13.0（2026-12-14）

把上一版如实列出的三条「没做」逐条做掉两条、第三条说明为什么不装：

- **流式 `stop` 真截断了**：留一个 `maxStopLen-1` 字符的回看窗口（`feedText`），够长才放行，所以**跨分片**的 stop 序列也能砍；命中即 `break` 不再等上游吐完，`finish_reason` 仍是 `stop`。实测 `stop:["的"]` → `"…粮食学科为特色"`，`的` 没出现。
- **工具调用改成增量 delta**：先一包给 `id`/`type`/`name` + 空 `arguments`，再把 `arguments` 按 24 字符一包发完（严格按 OpenAI 的 `delta.tool_calls[].function.arguments` 逐步拼）。实测真上游：2 包，拼起来 `{"path":"/tmp"}`。
- **`/v1/responses`（最小可用）**：`instructions`→system、`input` 字符串或 `[{role,content}]`（`developer` 折成 system）、复用 chat 那条路；回 `object:"response"` + `output[].content[].type:"output_text"` + `output_text` + `usage{input_tokens,output_tokens,total_tokens}`，工具调用原样带出。流式与非流式两种**只做非流式**（传 `stream:true` 也回整包），`compat.responses` 写的就是 `non-stream`。
- **`logprobs` 仍然 400**：学校上游不返回 token 概率，编一个出来就是假数据 —— 这条不该用「兼容」的名义糊过去。真需要只能等上游给。

自检 117 → **126 项**（流式 stop 跨分片、增量工具 delta 多包与拼接、responses 三种形态）。

## 1.12.0（2026-12-14）

对齐 OpenAI 兼容面的六处缺口（都是「声明了/客户端会用，但之前没真做」的）：

- **`stop` 真的生效**：非流式回答命中任意 stop 序列就砍在第一次出现的位置（`applyStop`，纯函数，多个序列取最靠前的那个）。流式还是实时吐，**不做截断**，`/v1/models` 的 `compat.stop` 写的就是 `non-stream`，不糊弄。
- **多工具调用**：模型一次回多个 ` ```tool ` 块时，`parseToolCall` 现在逐个解析、全部收下（原来是拿到第一个 JSON 就停）；`parallel_tool_calls:false` 只留第一个。
- **CORS + OPTIONS**：所有响应带 `access-control-allow-origin: *`，预检直接 204；浏览器里的本地客户端能直连。
- **`x-request-id`**：客户端给了就原样回，没给就生成，方便对着日志查一次请求。
- **`/v1/completions`（旧版文本补全）**：`prompt` 包成一条 user 消息、自转发到 `/v1/chat/completions`，回 `object: "text_completion"`。整套逻辑只有一份，不复制第二套工具垫片。
- **`/v1/models` 同时给 `context_length`**：有的客户端只认这个键（另一个是 `context_window`），两个都给 32000。

自检 110 → **117 项**（stop 截断、OPTIONS+CORS、模型字段、请求号回显、completions、并行工具两向）。

## 1.11.0（2026-12-14）

- **桥自己的账本**：新 `src/stats.mjs`（纯逻辑）+ `GET /api/stats` + 首页一张「桥自己的账」卡。记的是：请求数 / 流式数 / 工具轮数 / 缓存命中与未命中 / tokens / 平均耗时 / 上游错误 / 被限流。
- **为什么要有它**：客户端上显示「缓存 0 / 0」是**客户端自己的**统计；桥这边到底省没省、错在哪，得有一个自己说了算的数字。卡片下面还会直说：工具模式下每一轮上下文都不同，桥不做整段缓存，0 命中是正常的。
- 自检 108 → **110 项**（空账本不吹牛 / 命中率 1/4=25% / 平均值除零保护 / 工具模式解释 / 端点字段是数字）。

