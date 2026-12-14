# 代理桥 ↔ DSH 客户端：还没对齐的地方

这份清单只写**能指出证据**的差异。证据分两种：

- `server.mjs:行号` / `src/tools.mjs:行号` —— 桥这边的代码；
- 「实测」—— 用 `probe_dsh.mjs`（假上游 8920 + 桥 8921）跑出来的原文，命令 `node probe_dsh.mjs`。

跑探针的时间：2026-12-14。

---

## P0：会让 DSH 的「工具 + 历史」这一套走不通（**v1.6.0 已全修，自检 10 条钉着**）

### 1. 不带工具时，历史里的工具结果被整条丢掉

**现象（实测）**：请求里给
`[{role:'developer',content:'你是助手'}, {role:'user',content:'看图'}, {role:'assistant',content:'好的'}, {role:'tool',tool_call_id:'call_1',content:'{"ok":true}'}]`，
桥翻出来只有：

```
[之前的问题]
你是助手

[现在的问题]
看图
```

`{"ok":true}` 一个字都没进去 —— **DSH 回放上一轮工具结果时，模型完全看不到结果**。

**根因**：两条渲染路径不一样。

- 有工具时走 `renderTranscript`（`src/tools.mjs`），它认得 `tool` 角色（`[工具结果 …]`）和 `assistant.tool_calls`（`[之前的工具调用]`）；
- **没工具时走 `toQuery`（`server.mjs:109`）**，它只按 `system / assistant / 其它` 三分类拼文本，
  `tool` 落到「其它」分支 → 被写成 `[之前的问题]`；而 `contentOf()`（`server.mjs:97`）只取字符串或 text part，
  探针里那条 tool 消息干脆连标题都没出现（因为它排在最后一条 user 之后，`list.slice(0, last)` 直接把它切掉了）。

**修法**：`toQuery` 改成调用 `renderTranscript`（不传 tools 时它也只会拼文本，不会多出工具清单）；
或者至少把 `role==='tool'` 单独处理，并把 `slice(0,last)` 改成「按时间顺序全量渲染」。

### 2. 图片被静默丢掉（带工具时更糟：整段 part 被 JSON 化）（**v1.7.0 已支持：上传后走 `files` 输入，实测模型能认出截图内容**）

**现象（实测）**：`content` 是 `[{type:'text',text:'看图'}, {type:'image_url',image_url:{url:'data:image/png;base64,…'}}]` 时，
上游 query 只有 `看图`。图片没了，也没告诉任何人「这里本来有图」。

**根因**：

- `contentOf`（`server.mjs:97`）只认 `type==='text'`，其它 part 一律 `''`；
- 有工具时走 `renderMessage`，它用 `str(m.content)`（`src/tools.mjs:15`）→ **数组被 `JSON.stringify` 成整段 JSON**，
  base64 也会原样塞进 query、白烧 token。

**v1.7.0 已做**：`contentText`/`contentImages` 拆开；图片经 `POST /api/files/upload` 上传后放进 `files:[{type:"image",transfer_method:"local_file",upload_file_id}]`，query 里只留 `[图片：N 张，随消息作为附件一起发送]`。实测 5/6 次模型认出了截图里的软件名（Reqable 登录页）；query 里的标记写成「已作为附件发送，请直接看图回答，不要说看不到图片」时最稳 —— 写「不支持看图」会让模型顺着这句话自我否定。

### 3. `developer` 角色被当成「之前的问题」

**现象（实测）**：`{role:'developer',content:'你是助手'}` → `[之前的问题]\n你是助手`。

**根因**：`toQuery` 的三分类里没有 `developer`；而 `renderTranscript` 把它算进「系统要求」。
同一份请求，走哪条路径决定它是系统提示还是用户提问。

**修法**：以 `renderTranscript` 的口径为准（`developer` → `[系统要求]`），把 `toQuery` 删掉或改为复用。

---

## P1：能用，但和 DSH 的期望不一致

### 4. `max_tokens` / `max_completion_tokens` 被忽略（**v1.6.0 已修：截断 + `finish_reason:'length'`**）

**证据**：`server.mjs` 里搜不到这两个词；实测上游 body 的键只有
`response_mode / conversation_id / query / teaching_task_ids / parent_message_id / inputs / files`。

**影响**：DSH 设的输出上限在这条通道上无效（DSN 这条通道本来也不吃这个参数）。
**修法**：桥侧截断（按 token 估算把 `answer` 砍到上限并标 `finish_reason:'length'`），
或者在 `/v1/models` 里声明 `maxTokens`，让 DSH 自己收敛。

### 5. `/v1/models` 只给了 id/name，没有上下文窗口（**v1.6.0 已补 `context_window/max_output_tokens`**）

**证据**：`server.mjs` 的 `MODELS` 只有 `id/name`（`/v1/models` 与 `/v1/models/:id` 都走它）。

**影响**：DSH 拿不到 `contextWindow/maxTokens` 就按默认值算，压缩时机不准。
**修法**：加 `contextWindow`（`HAUT_MAX_QUERY` 能说明一部分，但那是字符数，不是 token）与 `maxTokens`（估算值），字段名按 pi-ai 的 `context_window/max_output_tokens` 也一并给。

### 6. `stream_options.include_usage` 只做了「有没有」的一半（**v1.6.0 已把前缀命中的 token 填进 `cached_tokens`**）

**证据**：实测最后一块是

```
{"choices":[],"usage":{... "estimated":true}}
```

`usage` 有，但 `prompt_tokens_details.cached_tokens` 恒为 0（我们没算命中），而且 `estimated:true` 是桥自己加的字段。
**影响**：DSH 的成本/缓存面板会把这条通道算成「零命中」。
**修法**：桥知道自己命中了几条缓存（`cache.mjs` 里本来就有），把 `cached_tokens` 填成命中条目的估算 token；
`estimated` 保留没问题，但要保证 DSH 不认识时被忽略（它是额外字段，安全）。

### 7. 没有 `finish_reason: 'length'`（**v1.6.0 已修**）

**证据**：`server.mjs` 里只出现 `'stop'` 与 `'tool_calls'`（`grep finish_reason`）。
**影响**：被截断的回答在 DSH 里看起来像「正常说完」。
**修法**：见 P1-4，截断时给 `length`。

---

## P2：可选，做了更顺

### 8. 会话亲和字段全丢（`prompt_cache_key` / `session_id` / `x-session-affinity`）

DSH 的 `sessionAffinityFormat: 'openai'` 会发 `prompt_cache_key` + `session_id` + `x-client-request-id` + `x-session-affinity`（asar 里搜得到）。
**v1.6.1 已接**：四个字段任取一个当亲和键（再退回 `user`），缓存键变成 `hash(query)|conversationId|affinity`；同一问题不同会话不再互相顶掉（自检 `同一会话第二次走缓存、换会话重新问上游`）。

### 9. `reasoning_content` 只在流里有，历史里不回放

`server.mjs:535` 会把上游的思考段发成 `delta.reasoning_content`；
但回放 assistant 历史时 `renderMessage` 只看 `content` 与 `tool_calls`。
**v1.6.1 已补**：`renderMessage` 认 `reasoning_content` / `reasoning`，回放成 `[之前的思考]`（截 500 字），自检钉着。

### 10. `stop` / `top_p` / `n` / `presence_penalty` / `frequency_penalty` 全部忽略

实测上游 body 里没有这些键。DSN 这条通道不支持，忽略是**正确**的；只是 DSH 不会知道，属于「静默降级」。
**v1.6.1 已加**：`/v1/models` 的模型对象带 `compat`（`tools:"text-shim"`、`vision:false`、`max_tokens:"client-side-truncate"`、`finish_reason` 三种取值、`session_affinity:"cache-key"` 等），前端不用猜。

### 11. 工具协议的边界

- 桥用文本协议垫片（```tool JSON），所以 `parallel_tool_calls` 只看我们愿不愿意一次回多个；
  实测 `parallel_tool_calls:true` 被忽略，但 `toOpenAIToolCalls` 支持多调用，**能力在、开关没接**。
- `tool_choice:'required'` 支持（`forceToolOf`），`tool_choice:{type:'function',…}` 指定名字也支持。
- `strict` 模式不支持（`supportsStrictMode` 默认 false，DSH 不会发）。

---

## 已经对齐、不用动的

| 项 | 证据 |
| --- | --- |
| `stream:true` 的 SSE 格式（`data: {...}` + `[DONE]`） | 实测 4 个 chunk，首块带 `role`，末块 `finish_reason:'stop'`，最后 `data: [DONE]` |
| 流式工具调用分块（`delta.tool_calls[index]` + 末块 `finish_reason:'tool_calls'`） | `server.mjs:590` |
| 非流式工具调用（`message.tool_calls` + `finish_reason:'tool_calls'`） | `server.mjs:470` |
| 401 清凭据 + 提示重新登录 | `server.mjs` 401 分支（9.78 那批验过） |
| 429 + `Retry-After`、并发上限 3 | v1.5.0 的 `netguard` |
| 上游超时（90s）与错误映射（`error.type`） | v1.5.0 |

---

## 动手顺序（1–4 已在 v1.6.0 落地）

1. **P0-1**：`toQuery` 并到 `renderTranscript`（一处改动，工具历史立刻能用）。
2. **P0-2**：图片 part 显式标记、别把 base64 塞进 query。
3. **P1-4/7**：截断 + `finish_reason:'length'`。
4. **P1-5/6**：`/v1/models` 补 `contextWindow/maxTokens`，`cached_tokens` 填真实命中。
5. 其余按需。

## 还没验到的

- 真上游对 `tools` 回多个调用的实际表现（探针的假上游只回文本）。
- DSH 侧 `supportsUsageInStreaming` 打开/关闭时收不收最后那块 `usage`（要真机看 UI 的成本行）。
- `HAUT_MAX_QUERY` 截断与 DSH 自己的压缩叠加时的行为。
