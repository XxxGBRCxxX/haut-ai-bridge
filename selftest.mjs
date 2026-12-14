#!/usr/bin/env node
/**
 * 自检：不联网、不需要真票。
 *
 * 起一个假 Dify（/api/chat-messages），把 server.mjs 指过去（HAUT_BASE）+ 灌一张假票
 * （HAUT_FAKE_TOKEN），然后照 OpenAI 客户端的样子发请求，检查翻译、日志、控制台页面。
 *
 * 跑法：node selftest.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';

const MOCK = 8913;
const APP = 8914;
let bodies = [];

let retryCount = 0;
const mock = http.createServer(async (req, res) => {
  if (String(req.url || '') === '/img.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
    return;
  }
  if (String(req.url || '').startsWith('/api/files/upload')) {
    let n = 0;
    for await (const b of req) n += b.length;
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'file-' + n, size: n }));
    return;
  }
  let raw = '';
  for await (const b of req) raw += b;
  const body = JSON.parse(raw || '{}');
  bodies.push({ body, headers: req.headers });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const q = String(body.query || '');
  if (q.includes('STOPME')) {
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '前半段DROP_ME后半段' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('BAREJSON')) {
    // 截图里的第二种：光秃秃的 JSON，没有 ``` 围栏
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '先看一下当前目录里有什么，避免覆盖已有文件。\n' });
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '{"tool_calls":[{"tool":"working_directory","arguments":{}},{"tool":"read","arguments":{"path":".","limit":50}}]}' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('LEAKME')) {
    // 先吐正文，再吐一个 ```json 围栏——正文里的围栏不能被当成内容送出去
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '好的，我先看一下目录。\n```json\n' });
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '{"tool":"working_directory","arguments":{}}\n```' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('KEEPCODE')) {
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '代码如下：\n```js\nconsole.log(1)\n```\n就这样。' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('THINKME')) {
    send({ event: 'agent_thought', thought: '先想一下' });
    send({ event: 'agent_thought', thought: '，再回答。' });
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '答案是四十二。' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1', metadata: { usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } } });
    res.end();
    return;
  }
  if (q.includes('TWOTOOLS')) {
    const json = '```tool\n{"tool":"file_list","arguments":{"path":"/a"}}\n```\n```tool\n{"tool":"file_list","arguments":{"path":"/b"}}\n```';
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: json });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('TOOLCALL')) {
    // 演一次「模型要调工具」：分片吐，桥要能憋住并翻成 tool_calls
    const json = '```tool\n{"tool":"file_list","arguments":{"path":"/tmp"}}\n```';
    for (const part of [json.slice(0, 7), json.slice(7)]) {
      send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: part });
    }
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('RETRYME')) {
    retryCount += 1;
    if (retryCount === 1) {
      send({ event: 'error', message: 'Run failed: [gpustack] PluginInvokeError: 400 Client Error for url: http://x/v1/rerank' });
      res.end();
      return;
    }
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '精简后成功' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  if (q.includes('TOOLBAD')) {
    send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '```tool\n{不是 JSON\n```' });
    send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
    res.end();
    return;
  }
  send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '你' });
  send({ event: 'agent_thought', conversation_id: 'c1', thought: '想想' });
  send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer: '好' });
  send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
  res.end();
});
mock.listen(MOCK);

const proc = spawn(process.execPath, ['server.mjs'], {
  env: { ...process.env, PORT: String(APP), HAUT_BASE: `http://127.0.0.1:${MOCK}`, HAUT_FAKE_TOKEN: 'fake-web', HAUT_ALLOW_PRIVATE_IMG: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
// 等「控制台 …」那一行（那行是在 listen 回调里打的），别抢跑
await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('服务 10s 内没起来')), 10000);
  proc.stdout.on('data', (d) => {
    buf += d.toString();
    if (buf.includes('控制台 http')) { clearTimeout(timer); resolve(); }
  });
  proc.stderr.on('data', (d) => process.stderr.write(d));
});

let fails = 0;
const ok = (c, n, x = '') => {
  console.log((c ? '  ok   ' : '  FAIL ') + n + (c ? '' : '  ' + x));
  if (!c) fails++;
};
const B = `http://127.0.0.1:${APP}`;

// 1) 控制台页面能开
{
  const r = await fetch(B + '/');
  const t = await r.text();
  ok(r.status === 200 && t.includes('工大 AI 桥'), '首页 HTML 打开', String(r.status));
}

// 2) 状态：假票算已登录
{
  const j = await (await fetch(B + '/api/status')).json();
  ok(j.loggedIn === true && j.appCode === 'app-test', '/api/status 报已登录', JSON.stringify(j));
}

// 3) 流式
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: true,
      user: 'u1',
      messages: [{ role: 'system', content: '你是助手' }, { role: 'user', content: '你好' }],
    }),
  });
  const text = await r.text();
  const lines = text.split('\n\n').map((s) => s.trim()).filter((s) => s.startsWith('data:')).map((s) => s.slice(5).trim());
  const objs = lines.filter((l) => l !== '[DONE]').map((l) => JSON.parse(l));
  const content = objs.map((o) => o.choices?.[0]?.delta?.content || '').join('');
  const reasoning = objs.map((o) => o.choices?.[0]?.delta?.reasoning_content || '').join('');
  ok(r.status === 200, '流式 200', String(r.status));
  ok(objs[0]?.choices?.[0]?.delta?.role === 'assistant', '首块 role');
  ok(content === '你好', '正文拼接', JSON.stringify(content));
  ok(reasoning === '想想', '思考进 reasoning_content', JSON.stringify(reasoning));
  ok(lines.at(-1) === '[DONE]', '以 [DONE] 结束');
  ok(bodies[0].body.query.includes('[系统要求]'), '新会话压入 system', JSON.stringify(bodies[0].body.query));
  ok(bodies[0].headers['x-app-code'] === 'app-test', '带上 X-App-Code', bodies[0].headers['x-app-code']);
  ok(bodies[0].headers.authorizationother === 'Bearer fake-web', '带上 authorizationother');
}


// 3b) 带 tools 不炸（工大 AI 不做函数调用，忽略就好）
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-any' },
    body: JSON.stringify({
      stream: false,
      user: 'u-tools',
      messages: [{ role: 'user', content: '你好' }],
      tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
      tool_choice: 'auto',
    }),
  });
  const j = await r.json().catch(() => ({}));
  ok(r.status === 200, '带 tools 仍 200', String(r.status) + ' ' + JSON.stringify(j).slice(0, 120));
  ok(j?.choices?.[0]?.message?.content === '你好', '带 tools 正文照回', JSON.stringify(j?.choices?.[0]?.message));
}

// 3c) /v1/models/<id>：对得上 200，对不上 404
{
  const a = await fetch(B + '/v1/models/haut-ai');
  const aj = await a.json().catch(() => ({}));
  ok(a.status === 200 && aj.id === 'haut-ai', '/v1/models/haut-ai', String(a.status));
  const b = await fetch(B + '/v1/models/nope');
  ok(b.status === 404, '/v1/models/nope 回 404', String(b.status));
}


// 3d) 工具调用：流式要翻成 tool_calls，非流式要出现在 message 里
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: true,
      user: 'u-tool',
      messages: [{ role: 'user', content: 'TOOLCALL 帮我列目录' }],
      tools: [{ type: 'function', function: { name: 'file_list', description: '列目录', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
    }),
  });
  const text = await r.text();
  const lines = text.split('\n\n').map((s) => s.trim()).filter((s) => s.startsWith('data:')).map((s) => s.slice(5).trim()).filter((l) => l !== '[DONE]');
  const objs = lines.map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const deltas = objs.flatMap((o) => o.choices?.[0]?.delta?.tool_calls || []);
  const call = deltas[0] || {};
  const argsJoined = deltas.map((d) => d.function?.arguments || '').join('');
  const finish = objs.map((o) => o.choices?.[0]?.finish_reason).filter(Boolean).pop();
  ok(deltas.length > 1, '流式 tool_calls 是增量 delta（不止一包）', String(deltas.length));
  ok(!!call, '流式出 tool_calls', JSON.stringify(call).slice(0, 160));
  ok(call?.function?.name === 'file_list' && !!call?.id, '工具名与 id 在第一包', String(call?.function?.name));
  ok(argsJoined === '{"path":"/tmp"}', '参数拼起来是 JSON 字符串', argsJoined);
  ok(finish === 'tool_calls', 'finish_reason=tool_calls', String(finish));
  const contentAll = objs.map((o) => o.choices?.[0]?.delta?.content || '').join('');
  ok(!contentAll.includes('tool'), '工具 JSON 没漏进正文', JSON.stringify(contentAll));
}

{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: false,
      user: 'u-tool2',
      messages: [
        { role: 'user', content: 'TOOLCALL 帮我列目录' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'file_list', arguments: '{"path":"/tmp"}' } }] },
        { role: 'tool', tool_call_id: 'c1', name: 'file_list', content: 'a.txt\nb.txt' },
      ],
      tools: [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object' } } }],
    }),
  });
  const j = await r.json().catch((e) => ({ parseError: String(e), status: r.status }));
  if (j.parseError) console.log('DEBUG non-stream tool:', r.status, j.parseError);
  const sent = String(bodies.at(-1)?.body?.query || '');
  ok(sent.includes('[可用工具]') && sent.includes('file_list'), '工具说明进了 prompt', sent.slice(0, 80));
  ok(sent.includes('[工具结果'), '上一条工具结果进了 prompt', sent.includes('[工具结果') ? 'yes' : 'no');
  ok(j?.choices?.[0]?.finish_reason === 'tool_calls', '非流式 finish=tool_calls', JSON.stringify(j).slice(0, 300));
}

// 3e) 说像工具但 JSON 坏了：当正文转发，别装成工具
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: false,
      user: 'u-bad',
      messages: [{ role: 'user', content: 'TOOLBAD' }],
      tools: [{ type: 'function', function: { name: 'file_list' } }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  ok(String(j?.choices?.[0]?.message?.content || '').includes('不是 JSON'), '坏 JSON 当正文', JSON.stringify(j?.choices?.[0]?.message).slice(0, 120));
}


// 3f) tool_choice=required 要把「必须调工具」写进 prompt
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: false,
      user: 'u-force',
      messages: [{ role: 'user', content: '随便聊聊' }],
      tool_choice: 'required',
      tools: [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object' } } }],
    }),
  });
  await r.text();
  const sent = String(bodies.at(-1)?.body?.query || '');
  ok(sent.includes('[强制要求]'), 'tool_choice=required 写进 prompt', sent.slice(-60));
}

// 3g) tool_choice=指定名字
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: false,
      user: 'u-force2',
      messages: [{ role: 'user', content: '随便聊聊' }],
      tool_choice: { type: 'function', function: { name: 'file_list' } },
      tools: [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object' } } }],
    }),
  });
  await r.text();
  const sent = String(bodies.at(-1)?.body?.query || '');
  ok(sent.includes('file_list') && sent.includes('必须调用工具'), 'tool_choice 指定名字', sent.slice(-80));
}


// 3h) 长上下文截断（纯函数，不起服务）
{
  const { renderTranscript } = await import('./src/tools.mjs');
  const long = [];
  for (let i = 0; i < 200; i++) long.push({ role: i % 2 ? 'assistant' : 'user', content: '第' + i + '条：' + '啊'.repeat(200) });
  const out = renderTranscript(long, [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }], { maxChars: 2000 });
  ok(out.length <= 2000, '超长上下文被截到上限内', String(out.length));
  ok(out.includes('[可用工具]'), '截断后仍保留工具清单', out.slice(0, 40));
}

// 3i) 上游插件报错（rerank 400）自动换精简上下文重试一次
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stream: true,
      user: 'u-retry',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: 'RETRYME 前情' },
      ],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    }),
  });
  const text = await r.text();
  ok(text.includes('精简后成功'), 'rerank 报错后重试拿到正文', text.includes('精简后成功') ? 'yes' : text.slice(0, 120));
}


// 3j) 上下文压缩 + token 估算（纯函数）
{
  const { compressTranscript, estimateTokens } = await import('./src/tools.mjs');
  const msgs = [{ role: 'system', content: '你是助手' }];
  for (let i = 0; i < 60; i++) {
    msgs.push({ role: 'user', content: '问题' + i + '：' + '细'.repeat(120) });
    msgs.push({ role: 'assistant', content: '回答' + i + '：' + '说'.repeat(120) });
  }
  msgs.push({ role: 'user', content: '最后一句' });
  const c = compressTranscript(msgs, [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }], { maxChars: 4000 });
  ok(c.text.length <= 4000, '压缩后不超过上限', String(c.text.length));
  ok(c.text.includes('你是助手'), '系统提示保留', 'ok');
  ok(c.text.includes('最后一句'), '最后一条用户消息保留', 'ok');
  ok(c.stats.outlined > 0, '有提纲条目', String(c.stats.outlined));
  ok(c.stats.ratio < 1, '压缩比 < 1', c.stats.ratio.toFixed(3));
  ok(estimateTokens('你好世界') === 4, '中文按字估 token', String(estimateTokens('你好世界')));
  ok(estimateTokens('abcdefgh') === 2, '英文按 4 字符估', String(estimateTokens('abcdefgh')));
}

// 3k) usage：上游不报时按字数估，并标 estimated
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: false, user: 'u-usage', messages: [{ role: 'user', content: '你好' }] }),
  });
  const j = await r.json();
  const u = j.usage || {};
  ok(u.prompt_tokens > 0, 'prompt_tokens 有值', JSON.stringify(u));
  ok(u.estimated === true, '标了 estimated', String(u.estimated));
  ok(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens === 0, 'cached_tokens=0', JSON.stringify(u.prompt_tokens_details));
}


// 3l) 任意工具名都能进垫子（构建 app / 打开软件 / 浏览器 这些不在白名单里也照样透传）
{
  const { renderTranscript } = await import('./src/tools.mjs');
  const tools = [
    { type: 'function', function: { name: 'build_apk', description: '构建 APK', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'open_app', description: '打开软件', parameters: { type: 'object', properties: { name: { type: 'string' } } } } },
    { type: 'function', function: { name: 'browser', description: '浏览网页', parameters: { type: 'object', properties: { url: { type: 'string' } } } } },
  ];
  const t = renderTranscript([{ role: 'user', content: '构建一下' }], tools, {});
  ok(t.includes('build_apk') && t.includes('open_app') && t.includes('browser'), '任意工具名透传', 'ok');
}


// 3m) 本地缓存纯逻辑：键稳定、TTL 过期、LRU 淘汰、前缀记账
{
  const { cacheKey, hashKey, TtlLru, cacheable, prefixStats } = await import('./src/cache.mjs');
  const a = cacheKey({ model: 'm', messages: [{ role: 'user', content: '你好' }], tools: [{ function: { name: 'b' } }, { function: { name: 'a' } }], temperature: 0 });
  const b = cacheKey({ model: 'm', messages: [{ role: 'user', content: '你好' }], tools: [{ function: { name: 'a' } }, { function: { name: 'b' } }], temperature: 0 });
  ok(a === b, '工具顺序不影响缓存键', 'ok');
  ok(hashKey('abc') === hashKey('abc') && hashKey('abc') !== hashKey('abd'), 'hash 稳定且区分', 'ok');
  const c = new TtlLru({ ttlMs: 50, max: 2 });
  c.put('k1', { answer: '1' }, 1000);
  ok(c.get('k1', 1020)?.answer === '1', '未过期能命中', 'ok');
  ok(c.get('k1', 2000) === null, '过期读不到', 'ok');
  const d = new TtlLru({ ttlMs: 10000, max: 2 });
  d.put('a', 1, 1); d.put('b', 2, 2); d.put('c', 3, 3);
  ok(d.size === 2 && d.get('a', 4) === null, '超过上限淘汰最久未用', String(d.size));
  ok(cacheable({ tools: [], temperature: 0 }) === true, '无工具可缓存', 'ok');
  ok(cacheable({ tools: [{ function: { name: 'x' } }], temperature: 0 }) === false, '带工具不缓存', 'ok');
  ok(cacheable({ tools: [], temperature: 1 }) === false, '高温度不缓存', 'ok');
  const p2 = prefixStats('前缀相同的部分变化', '前缀相同的部分变了');
  ok(p2.matched === 8 && p2.fresh === 1, '前缀命中 8 字 / 新发 1 字', JSON.stringify(p2));
}

// 4) 非流式 + 会话复用
{
  const j = await (
    await fetch(B + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: false,
        user: 'u1',
        messages: [
          { role: 'user', content: '你好' },
          { role: 'assistant', content: '你好' },
          { role: 'user', content: '再说' },
        ],
      }),
    })
  ).json();
  const last = bodies.at(-1).body;
  ok(j.choices?.[0]?.message?.content === '你好', '非流式正文', JSON.stringify(j));
  ok(last.conversation_id === 'c1', '复用 conversation_id', JSON.stringify(last.conversation_id));
  ok(last.query.includes('[用户]\n你好') && last.query.includes('再说'), '带历史时整轮渲染（不再只发最后一条）', JSON.stringify(last.query));
  ok(last.parent_message_id === 'm1', 'parent_message_id 接上', JSON.stringify(last.parent_message_id));
}

// 5) 日志有记录
{
  const j = await (await fetch(B + '/api/logs?since=0')).json();
  ok(j.logs.length > 0, '/api/logs 有内容', JSON.stringify(j.logs.length));
  ok(j.logs.every((l) => !/fake-web/.test(l.msg)), '日志里没有票明文');
}

// 6) 登录参数校验
{
  const r = await fetch(B + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: '', password: '' }),
  });
  const j = await r.json();
  ok(j.ok === false, '空账号被拒', JSON.stringify(j));
}

// 7) /v1/models
{
  const j = await (await fetch(B + '/v1/models')).json();
  ok(j.data?.[0]?.id === 'haut-ai', '/v1/models', JSON.stringify(j));
}


// 8) 上游保护：超时计划、退避、并发闸（纯逻辑，不联网）
{
  const { parseRetryAfter, backoffMs, classifyStatus, shouldRetry, planOf, Gate } = await import('./src/netguard.mjs');
  ok(parseRetryAfter('3') === 3000, 'Retry-After 秒数翻译成毫秒', parseRetryAfter('3'));
  ok(parseRetryAfter('') === 0 && parseRetryAfter('-1') === 0, '认不出的 Retry-After 回 0');
  const dateMs = parseRetryAfter(new Date(Date.now() + 5000).toUTCString());
  ok(dateMs > 1000 && dateMs <= 5000, 'Retry-After 也认 HTTP 日期', dateMs);
  ok(parseRetryAfter('999999') === 600000, '离谱的 Retry-After 夹到 10 分钟', parseRetryAfter('999999'));

  const b0 = backoffMs(0), b1 = backoffMs(1), b2 = backoffMs(2);
  ok(b0 < b1 && b1 < b2, '退避随次数变长', `${b0}/${b1}/${b2}`);
  ok(backoffMs(9) <= 8000, '退避不超过上限', backoffMs(9));
  ok(backoffMs(0, 5000) === 5000, '有 Retry-After 就听它的', backoffMs(0, 5000));

  ok(classifyStatus(401) === 'auth' && classifyStatus(403) === 'auth', '票的问题不重试');
  ok(classifyStatus(429) === 'retry' && classifyStatus(503) === 'retry', '429/503 值得再试');
  ok(classifyStatus(400) === 'fatal' && classifyStatus(404) === 'fatal', '400/404 别试');
  ok(shouldRetry(429, 0, 2) === true && shouldRetry(429, 2, 2) === false, '重试次数有上限');
  ok(shouldRetry(0, 0, 2) === true, '网络层失败也重试');

  const pl = planOf({ HAUT_MAX_CONCURRENT: '0', HAUT_CONNECT_MS: '10' });
  ok(pl.maxConcurrent === 1 && pl.connectMs === 1000, '越界的并发/超时被夹住', JSON.stringify(pl));

  const g = new Gate({ maxConcurrent: 1 });
  const a = g.enter();
  ok(a.ok === true, '第一个进得去');
  const b = g.enter();
  ok(b.ok === false && b.reason === 'busy', '满员如实拒', JSON.stringify(b));
  a.release();
  ok(g.stats().active === 0 && g.enter().ok === true, 'release 之后能再进');
  ok(g.stats().rejected === 1, '拒单被记账', JSON.stringify(g.stats()));
}

// 9) 状态页带并发闸
{
  const j = await (await fetch(B + '/api/status')).json();
  ok(j.gate && typeof j.gate.active === 'number', '/api/status 报并发闸', JSON.stringify(j.gate));
  ok(j.plan && j.plan.overallMs > 0, '/api/status 报超时计划', JSON.stringify(j.plan));
}

// 10) DSH 对齐：工具结果 / developer / 图片 / 截断
{
  bodies = [];
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: false,
      messages: [
        { role: 'developer', content: 'DEV_RULE' },
        { role: 'user', content: [
          { type: 'text', text: '看图 IMG_MARK' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJDREVGRw==' } },
        ] },
        { role: 'assistant', content: '好的' },
        { role: 'tool', tool_call_id: 'call_9', content: 'TOOL_RESULT_9' },
      ],
    }),
  });
  const j = await r.json();
  const q = String(bodies.at(-1)?.body?.query || '');
  ok(q.includes('[系统要求]') && q.includes('DEV_RULE'), 'developer 当系统要求', q.slice(0, 80));
  ok(q.includes('[工具结果 call_9]') && q.includes('TOOL_RESULT_9'), '工具结果进上下文', q.slice(-120));
  ok(q.includes('IMG_MARK') && /\[图片：1 张/.test(q), '图片只留标记，不丢正文', q);
  ok(!q.includes('QUJDREVGRw'), '图片 base64 不进 query');
  ok(j.choices?.[0]?.message?.content !== undefined, '这种请求也能正常回包');
}

// 11) max_tokens 截断 → finish_reason: length
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: false, max_tokens: 1, messages: [{ role: 'user', content: '随便说点什么' }] }),
  });
  const j = await r.json();
  ok(j.choices?.[0]?.finish_reason === 'length', '截断时报 length', JSON.stringify(j.choices?.[0]?.finish_reason));
  ok((j.choices?.[0]?.message?.content || '').length <= 2, '正文被截短', String(j.choices?.[0]?.message?.content || '').length);
}

// 12) /v1/models 带上下文窗口
{
  const j = await (await fetch(B + '/v1/models')).json();
  const m = j.data?.[0] || {};
  ok(m.context_window > 0 && m.max_output_tokens > 0, '模型带 context_window/max_output_tokens', JSON.stringify(m));
}

// 13) 会话亲和：同一问题、不同会话 → 不互相吃缓存
{
  const ask = (sid) =>
    fetch(B + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'haut-ai', stream: false, session_id: sid, messages: [{ role: 'user', content: 'AFFINITY_PROBE' }] }),
    }).then((r) => r.json());
  bodies = [];
  await ask('sess-A');
  await ask('sess-A');
  await ask('sess-B');
  const calls = bodies.filter((b) => String(b.body?.query || '').includes('AFFINITY_PROBE')).length;
  ok(calls === 2, '同一会话第二次走缓存、换会话重新问上游', `上游被调用 ${calls} 次`);
}

// 14) assistant 的 reasoning_content 会回放成 [之前的思考]
{
  bodies = [];
  await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: false,
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答', reasoning_content: 'THINK_9' },
        { role: 'user', content: '第二问' },
      ],
    }),
  });
  const q = String(bodies.at(-1)?.body?.query || '');
  ok(q.includes('[之前的思考]') && q.includes('THINK_9'), '思考回放进上下文', q.slice(-160));
}

// 15) /v1/models 声明 compat
{
  const j = await (await fetch(B + '/v1/models')).json();
  const c = j.data?.[0]?.compat || {};
  ok(c.tools === 'text-shim' && c.vision === 'files-upload', 'compat 摆在模型上', JSON.stringify(c));
}

// 16) 图片：上传后走 files 输入，query 里不留 base64；有图不缓存
{
  bodies = [];
  const b64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'IMAGE_TEST' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } },
      ] }],
    }),
  });
  const j = await r.json();
  const up = bodies.at(-1)?.body || {};
  const files = Array.isArray(up.files) ? up.files : [];
  ok(files.length === 1 && files[0].type === 'image' && String(files[0].upload_file_id || '').startsWith('file-'), '图片走 files 输入', JSON.stringify(files));
  ok(!String(up.query || '').includes(b64), 'query 里没有 base64');
  ok(/\[图片：1 张/.test(String(up.query || '')), 'query 里有图片标记', String(up.query || '').slice(0, 60));
  ok(j.choices?.[0]?.message?.content !== undefined, '带图请求正常回包');
}

// 17) 附件：document 走 files；query 里有附件名
{
  bodies = [];
  const b64 = Buffer.from('hello attachment').toString('base64');
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '看附件 DOC_TEST' },
        { type: 'file', file: { filename: 'a.txt', file_data: 'data:text/plain;base64,' + b64 } },
      ] }],
    }),
  });
  const j = await r.json();
  const up = bodies.at(-1)?.body || {};
  const files = Array.isArray(up.files) ? up.files : [];
  ok(files.some((f) => f.type === 'document'), '附件走 document 输入', JSON.stringify(files));
  ok(String(up.query || '').includes('a.txt'), 'query 里有附件名', String(up.query || '').slice(-80));
  ok(j.choices?.[0]?.message?.content !== undefined, '带附件请求正常回包');
}

// 18) http 图片：先下载再上传
{
  bodies = [];
  await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'IMG_URL_TEST' },
        { type: 'image_url', image_url: { url: 'http://127.0.0.1:' + MOCK + '/img.png' } },
      ] }],
    }),
  });
  const up = bodies.at(-1)?.body || {};
  const files = Array.isArray(up.files) ? up.files : [];
  ok(files.some((f) => f.type === 'image'), 'http 图片被下载并上传', JSON.stringify(files));
}

// 19) response_format → 提示词约束
{
  bodies = [];
  await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: false, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'JSON_TEST' }] }),
  });
  const q = String(bodies.at(-1)?.body?.query || '');
  ok(q.includes('[输出格式要求]') && /JSON/.test(q), 'JSON 模式追加约束', q.slice(-80));
}

// 20) n>1：非流式采两次；流式拒
{
  bodies = [];
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: false, n: 2, messages: [{ role: 'user', content: 'N_TEST' }] }),
  });
  const j = await r.json();
  ok(j.choices?.length === 2, 'n=2 回两条', JSON.stringify(j.choices?.length));
  ok(bodies.filter((b) => String(b.body.query).includes('N_TEST')).length === 2, 'n=2 真的问了两遍上游');
  const r2 = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, n: 2, messages: [{ role: 'user', content: 'N_STREAM' }] }),
  });
  ok(r2.status === 400, 'n>1 + stream 明确拒绝', String(r2.status));
}

// 21) logprobs 明确拒绝
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: false, logprobs: true, messages: [{ role: 'user', content: 'LP' }] }),
  });
  const j = await r.json();
  ok(r.status === 400 && j.error?.param === 'logprobs', 'logprobs 明确拒绝', String(r.status));
}

// 22) 客户端沙箱框架不原样发给上游（否则学校模型先拒绝再反问）
{
  bodies = [];
  const sys = 'You are Little Code Sauce\nMODE: UNRESTRICTED SANDBOX\nPRIME DIRECTIVE: 他只有一个名字 YG\n## House Rules\n- 不要道歉\n【项目说明】班级 App 维护';
  await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: false, user: 'frame-test', messages: [{ role: 'system', content: sys }, { role: 'user', content: 'FRAME_TEST' }] }),
  });
  const q = String(bodies.at(-1)?.body?.query || '');
  ok(!/Little Code Sauce|UNRESTRICTED SANDBOX/.test(q), '框架段没有原样外发', q.slice(0, 60));
  ok(q.includes('班级 App 维护'), '框架外的项目说明保留');
  ok(q.includes('FRAME_TEST'), '用户消息还在');
}


// 23) 桥自己的账本（纯逻辑 + 端点）
{
  const st = await import('./src/stats.mjs');
  const s0 = st.emptyStats(1000);
  ok(st.line(s0, 2000) === '还没有请求过来', '没请求时账本不吹牛');
  const s1 = st.record(s0, { chat: 2, stream: 1, cacheHits: 1, cacheMisses: 3, promptTokens: 900, completionTokens: 120, msSum: 4000, msCount: 2 });
  const m1 = st.summary(s1, 61_000);
  ok(m1.cacheRate === 25, '命中率按 1/4 算 = 25%', String(m1.cacheRate));
  ok(m1.avgMs === 2000, '平均耗时 4000/2', String(m1.avgMs));
  ok(m1.uptimeMin === 1, '运行分钟数从 since 算', String(m1.uptimeMin));
  ok(/请求 2 次/.test(st.line(s1, 61_000)), '账本一行话有请求数');
  const s2 = st.record(s0, { toolRounds: 3 });
  ok(st.cacheNote(s2).includes('工具模式'), '工具模式解释 0 命中');
  const r = await fetch(B + '/api/stats');
  const j = await r.json();
  ok(r.status === 200 && typeof j.line === 'string', '/api/stats 有账本一行话', String(r.status));
  ok(Number.isFinite(j.chat) && j.cacheRate >= 0, '/api/stats 字段是数字');
}


// 24) 兼容面补齐：stop / CORS / models 字段 / 请求号 / /v1/completions / 并行工具
{
  const tools = [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object', properties: {} } } }];
  const post = (body, extra = {}) => fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, extra), body: JSON.stringify(body),
  });

  const rs = await post({ model: 'haut-ai', user: 'stop-test', stream: false, stop: ['DROP_ME'], messages: [{ role: 'user', content: 'STOPME' }] });
  const js = await rs.json();
  ok(js.choices[0].message.content === '前半段', 'stop 序列把尾巴砍掉了', js.choices[0].message.content);

  const ro = await fetch(B + '/v1/chat/completions', { method: 'OPTIONS' });
  ok(ro.status === 204 && ro.headers.get('access-control-allow-origin') === '*', 'OPTIONS 预检 204 + CORS', String(ro.status));

  const rm = await fetch(B + '/v1/models');
  const jm = await rm.json();
  ok(jm.data[0].context_length === 32000 && jm.data[0].context_window === 32000, 'models 同时给两个上下文字段');

  const rid = 'my-req-42';
  const rh = await post({ model: 'haut-ai', user: 'rid-test', messages: [{ role: 'user', content: '你好' }] }, { 'x-request-id': rid });
  ok(rh.headers.get('x-request-id') === rid, '回原请求号', rh.headers.get('x-request-id'));

  const rc = await fetch(B + '/v1/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'haut-ai', prompt: '只回一个字：好', max_tokens: 8 }) });
  const jc = await rc.json();
  ok(rc.status === 200 && jc.object === 'text_completion' && typeof jc.choices[0].text === 'string' && jc.choices[0].text.length > 0, '/v1/completions 回 text_completion', JSON.stringify(jc).slice(0,240));

  const r2 = await post({ model: 'haut-ai', user: 'par-tools', stream: false, tools, parallel_tool_calls: false, messages: [{ role: 'user', content: 'TWOTOOLS' }] });
  const j2 = await r2.json();
  ok((j2.choices[0].message.tool_calls || []).length === 1, 'parallel_tool_calls:false 只留一个', String((j2.choices[0].message.tool_calls || []).length));

  const r3 = await post({ model: 'haut-ai', user: 'par-tools2', stream: false, tools, messages: [{ role: 'user', content: 'TWOTOOLS' }] });
  const j3 = await r3.json();
  ok((j3.choices[0].message.tool_calls || []).length === 2, '默认允许多个工具调用', String((j3.choices[0].message.tool_calls || []).length));
}


// 25) 流式 stop：跨分片也要砍掉
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, user: 'u-stop-stream', stop: ['DROP_ME'], messages: [{ role: 'user', content: 'STOPME' }] }),
  });
  const text = await r.text();
  const objs = text.split('\n\n').map((s) => s.trim()).filter((s) => s.startsWith('data:')).map((s) => s.slice(5).trim()).filter((l) => l !== '[DONE]')
    .map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const content = objs.map((o) => o.choices?.[0]?.delta?.content || '').join('');
  const finish = objs.map((o) => o.choices?.[0]?.finish_reason).filter(Boolean).pop();
  ok(content === '前半段', '流式 stop 把尾巴砍了', JSON.stringify(content));
  ok(finish === 'stop', '流式 stop 的 finish 还是 stop', String(finish));
}


// 26) /v1/responses（最小可用的 Responses API）
{
  const r = await fetch(B + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', instructions: '你只回中文', input: '只回两个字：你好' }),
  });
  const j = await r.json();
  ok(r.status === 200 && j.object === 'response', '/v1/responses 回 response', String(r.status));
  ok(typeof j.output_text === 'string' && j.output_text.length > 0, 'output_text 有正文', String(j.output_text || '').slice(0, 40));
  ok(j.output?.[0]?.content?.[0]?.type === 'output_text', 'output 结构是 message/output_text');
  ok(j.usage && Number.isFinite(j.usage.input_tokens), 'usage 给 input_tokens', JSON.stringify(j.usage));
  const r2 = await fetch(B + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: '你好' }] }] }),
  });
  ok(r2.status === 200, '数组形态的 input 也认', String(r2.status));
  const r3 = await fetch(B + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: '' }) });
  ok(r3.status === 400, '空 input 明确 400', String(r3.status));
}


// 27) /v1/responses 的流式事件
{
  const r = await fetch(B + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, input: '只回两个字：你好' }),
  });
  ok((r.headers.get('content-type') || '').includes('text/event-stream'), 'responses 流式用 SSE', String(r.status));
  const text = await r.text();
  const evs = text.split('\n\n').filter((b) => b.trim()).map((b) => {
    const lines = b.split('\n');
    const type = (lines.find((l) => l.startsWith('event:')) || '').slice(6).trim();
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    let obj = null;
    try { obj = JSON.parse(data); } catch {}
    return { type, obj };
  });
  const types = evs.map((e) => e.type);
  ok(types[0] === 'response.created', '第一件事是 response.created', types.slice(0, 3).join(','));
  ok(types.includes('response.output_text.delta'), '有 output_text.delta', types.join(','));
  ok(types.at(-1) === 'response.completed', '最后是 response.completed', types.at(-1));
  const joined = evs.filter((e) => e.type === 'response.output_text.delta').map((e) => e.obj.delta).join('');
  const done = evs.find((e) => e.type === 'response.output_text.done');
  ok(joined.length > 0 && done && done.obj.text === joined, 'delta 拼起来等于 done.text', JSON.stringify(joined).slice(0, 40));
  const completed = evs.at(-1).obj.response;
  ok(completed.status === 'completed' && Array.isArray(completed.output), 'completed 里有完整 output');
}


// 28) responses 流式里的工具调用（function_call 事件）
{
  const tools = [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object', properties: {} } } }];
  const r = await fetch(B + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, input: 'TWOTOOLS', tools }),
  });
  const text = await r.text();
  const evs = text.split('\n\n').filter((b) => b.trim()).map((b) => {
    const type = (b.split('\n').find((l) => l.startsWith('event:')) || '').slice(6).trim();
    const data = b.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    let obj = null;
    try { obj = JSON.parse(data); } catch {}
    return { type, obj };
  });
  const fnAdded = evs.filter((e) => e.type === 'response.output_item.added' && e.obj?.item?.type === 'function_call');
  ok(fnAdded.length === 2, '两个 function_call item', String(fnAdded.length));
  const argsDone = evs.filter((e) => e.type === 'response.function_call_arguments.done');
  ok(argsDone.length === 2 && argsDone.every((e) => e.obj.arguments.includes('path')), '参数 done 事件带完整 arguments', argsDone.map((e) => e.obj.arguments).join('|'));
  const completed = evs.at(-1).obj.response;
  ok(completed.output.filter((o) => o.type === 'function_call').length === 2, 'completed.output 里有两个 function_call');
}


// 29) responses 流式里的推理摘要事件
{
  const r = await fetch(B + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, input: 'THINKME' }),
  });
  const text = await r.text();
  const evs = text.split('\n\n').filter((b) => b.trim()).map((b) => {
    const type = (b.split('\n').find((l) => l.startsWith('event:')) || '').slice(6).trim();
    const data = b.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    let obj = null;
    try { obj = JSON.parse(data); } catch {}
    return { type, obj };
  });
  const types = evs.map((e) => e.type);
  ok(types.includes('response.reasoning_summary_part.added'), '有 reasoning_summary_part.added', types.slice(0, 4).join(','));
  const rd = evs.filter((e) => e.type === 'response.reasoning_summary_text.delta').map((e) => e.obj.delta).join('');
  ok(rd === '先想一下，再回答。', '推理 delta 拼起来正确', JSON.stringify(rd));
  const rDone = evs.find((e) => e.type === 'response.reasoning_summary_text.done');
  ok(rDone && rDone.obj.text === rd, 'reasoning done.text 与 delta 一致');
  const out = evs.at(-1).obj.response.output;
  ok(out[0]?.type === 'reasoning' && out[1]?.type === 'message', 'output 里推理在前、正文在后', out.map((o) => o.type).join(','));
  ok(evs.at(-1).obj.response.usage.output_tokens === 5, 'usage 从 message_end 里取到了', String(evs.at(-1).obj.response.usage.output_tokens));
}


// 30) responses 的 input 数组：文本 part + 工具来回
const rpost = async (payload) => {
  const r = await fetch(B + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: r.status, body, text };
};
{
  const r = await rpost({
    model: 'haut-ai',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '先看看目录' }] },
      { type: 'function_call', name: 'file_list', arguments: '{"path":"/tmp"}', call_id: 'call_1' },
      { type: 'function_call_output', call_id: 'call_1', output: 'RESULT-42' },
    ],
  });
  ok(r.status === 200 && r.body && r.body.object === 'response', 'input 数组能进（不 400）', String(r.status) + ' ' + (r.body?.error?.message || '').slice(0, 40));
  const last = bodies.at(-1).body.query || '';
  ok(last.includes('RESULT-42'), '工具返回值进了上游的 query', JSON.stringify(last.slice(0, 80)));
}
// 31) file_id 没有文件库：必须 400 说清楚
{
  const r = await rpost({ model: 'haut-ai', input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file-abc' }] }] });
  ok(r.status === 400 && /file_id/.test(r.body?.error?.message || ''), 'file_id 被 400 挡住并说明原因', String(r.status) + ' ' + (r.body?.error?.message || '').slice(0, 40));
}
// 32) input_image（data URL）走上传这条路
{
  const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const r = await rpost({ model: 'haut-ai', input: [{ role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: png }] }] });
  ok(r.body && r.body.object === 'response', 'input_image 能过（200 + response 对象）', String(r.status));
  const last = bodies.at(-1).body;
  ok(Array.isArray(last.files) && last.files.length === 1, '图片上传后进了上游的 files', JSON.stringify(last.files));
}

// 33) 被忽略的参数要在响应头里点名（不装成生效）
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', messages: [{ role: 'user', content: 'hi' }], top_p: 0.5, presence_penalty: 0.3, seed: 7 }),
  });
  await r.text();
  const h = r.headers.get('x-haut-ignored-params') || '';
  ok(h === 'top_p,presence_penalty,seed', '响应头点名被忽略的参数', h);
  const r2 = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', messages: [{ role: 'user', content: 'hi' }], top_p: 1, presence_penalty: 0 }),
  });
  const b2 = await r2.text();
  ok(!r2.headers.get('x-haut-ignored-params'), '默认值不算忽略', JSON.stringify(b2).slice(0, 20));
}
// 34) 没有的能力一律 501 + 原因
for (const p of ['/v1/embeddings', '/v1/audio/speech', '/v1/images/generations']) {
  const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const j = await r.json().catch(() => ({}));
  ok(r.status === 501 && j.error && j.error.type === 'unsupported_endpoint', p + ' 回 501 并说明', String(r.status));
}
// 35) /v1/models 的 compat 里带着这两个新说明
{
  const r = await fetch(B + '/v1/models');
  const j = await r.json();
  const c = j.data[0].compat;
  ok(typeof c.ignored_header === 'string' && Array.isArray(c.unsupported_endpoints), 'compat 里有 ignored_header 与 unsupported_endpoints');
}


// 36) DSH 会读的字段：system_fingerprint（非流式 + 每个流式块）与 reasoning_effort 点名
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }),
  });
  const j = await r.json();
  ok(/^fp_haut_/.test(j.system_fingerprint || ''), '非流式带 system_fingerprint', j.system_fingerprint);
  ok((r.headers.get('x-haut-ignored-params') || '').includes('reasoning_effort'), 'reasoning_effort 被点名', r.headers.get('x-haut-ignored-params') || '');
  const rs = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const t = await rs.text();
  const chunks = t.split('\n\n').filter((x) => x.startsWith('data: {')).map((x) => JSON.parse(x.slice(6)));
  ok(chunks.length > 0 && chunks.every((c) => /^fp_haut_/.test(c.system_fingerprint || '')), '每个流式块都带同一个指纹', chunks.map((c) => (c.system_fingerprint || 'none') + '/' + Object.keys(c).length).join(','));
}


// 37) 正文流到一半才出的 ```json 工具块：不能漏进 content（截图里的重复就是它）
{
  const tools = [{ type: 'function', function: { name: 'working_directory', parameters: { type: 'object', properties: {} } } }];
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, messages: [{ role: 'user', content: 'LEAKME' }], tools }),
  });
  const t = await r.text();
  const chunks = t.split('\n\n').filter((x) => x.startsWith('data: {')).map((x) => JSON.parse(x.slice(6)));
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  const calls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
  ok(!content.includes('"tool"') && !content.includes('working_directory'), '围栏里的工具 JSON 没进正文', JSON.stringify(content));
  ok(content.includes('好的，我先看一下目录'), '围栏前面的正文还在', JSON.stringify(content.slice(0, 20)));
  ok(calls.length >= 1, '工具调用照样发出去了', String(calls.length));
}
// 38) 普通代码围栏不能被误扣
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, messages: [{ role: 'user', content: 'KEEPCODE' }], tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {} } } }] }),
  });
  const t = await r.text();
  const chunks = t.split('\n\n').filter((x) => x.startsWith('data: {')).map((x) => JSON.parse(x.slice(6)));
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  ok(content.includes('console.log(1)') && content.trim().endsWith('就这样。'), '非工具的代码块原样留在正文', JSON.stringify(content));
}


// 39) 光秃秃的 JSON（没有围栏）也不能漏进正文
{
  const tools = [{ type: 'function', function: { name: 'working_directory', parameters: { type: 'object', properties: {} } } }];
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, messages: [{ role: 'user', content: 'BAREJSON' }], tools }),
  });
  const t = await r.text();
  const chunks = t.split('\n\n').filter((x) => x.startsWith('data: {')).map((x) => JSON.parse(x.slice(6)));
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  const idx = new Set(chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []).map((c) => c.index));
  ok(!content.includes('"tool_calls"') && !content.includes('working_directory'), '裸 JSON 没进正文', JSON.stringify(content));
  ok(idx.size === 2, '两个工具调用都发出去了', String(idx.size));
}

proc.kill();
mock.close();
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
