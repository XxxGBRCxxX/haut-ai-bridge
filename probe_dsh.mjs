#!/usr/bin/env node
/**
 * 探针：把「DSH 会发的几种请求」原样打到桥，看桥翻译成什么、回包又长什么样。
 *
 * 不碰真上游：起一个假上游（8920）把收到的 query 原样回吐，桥（8921）指过去。
 * 跑法：node probe_dsh.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';

const MOCK = 8920;
const BRIDGE = 8921;
let lastQuery = '';
let lastBody = null;

const mock = http.createServer(async (req, res) => {
  let raw = '';
  for await (const b of req) raw += b;
  lastBody = JSON.parse(raw || '{}');
  lastQuery = String(lastBody.query || '');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const answer = lastQuery.includes('长文') ? '字'.repeat(600) : '收到';
  send({ event: 'message', conversation_id: 'c1', message_id: 'm1', answer });
  send({ event: 'message_end', conversation_id: 'c1', message_id: 'm1' });
  res.end();
});
await new Promise((r) => mock.listen(MOCK, '127.0.0.1', r));

const proc = spawn(process.execPath, ['server.mjs'], {
  env: { ...process.env, PORT: String(BRIDGE), HAUT_BASE: `http://127.0.0.1:${MOCK}`, HAUT_FAKE_TOKEN: 'fake-web', HAUT_MAX_QUERY: '32000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
proc.stdout.on('data', () => {});
proc.stderr.on('data', (d) => process.stderr.write(d));

const B = `http://127.0.0.1:${BRIDGE}`;
async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(B + '/health');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('桥没起来');
}
await waitUp();

async function post(body) {
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text };
}

const show = (title, v) => console.log(`\n### ${title}\n${typeof v === 'string' ? v : JSON.stringify(v, null, 1).slice(0, 1200)}`);

// 1) DSH 的三种角色 + 图片 part + developer 角色
{
  const r = await post({
    model: 'haut-ai',
    stream: false,
    messages: [
      { role: 'developer', content: '你是助手' },
      { role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ] },
      { role: 'assistant', content: '好的' },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    ],
  });
  show('developer 角色 / 图片 part / tool 角色 → 上游 query', lastQuery);
  show('回包', r.text);
}

// 2) 工具 + parallel_tool_calls + max_completion_tokens + response_format
{
  const r = await post({
    model: 'haut-ai',
    stream: false,
    max_completion_tokens: 256,
    parallel_tool_calls: true,
    response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } },
    messages: [{ role: 'user', content: '列文件' }],
    tools: [{ type: 'function', function: { name: 'file_list', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
  });
  show('工具请求 → 上游 query 片段', lastQuery.slice(0, 600));
  show('上游收到的 body 键', Object.keys(lastBody || {}));
  show('回包', r.text.slice(0, 800));
}

// 3) 流式 + stream_options.include_usage：看最后有没有 usage 块、finish_reason 对不对
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'haut-ai',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: '流式' }],
    }),
  });
  const text = await r.text();
  const chunks = text.split('\n\n').filter((x) => x.trim());
  show('流式 chunk 数', chunks.length);
  show('第一个 chunk', chunks[0]);
  show('最后三个 chunk', chunks.slice(-3).join('\n\n'));
}

// 4) 停止字段 / n / top_p 被忽略了吗（看上游 body 里有没有）
{
  await post({ model: 'haut-ai', stream: false, stop: ['END'], top_p: 0.5, n: 2, messages: [{ role: 'user', content: '停' }] });
  show('上游 body 的键（含 stop/top_p/n?）', Object.keys(lastBody || {}));
}

// 5) 截断：max_tokens 很小 + 上游给长文 → 非流式应 finish_reason=length，流式末块也应是 length
{
  const r = await post({ model: 'haut-ai', stream: false, max_tokens: 20, messages: [{ role: 'user', content: '长文' }] });
  const j = JSON.parse(r.text);
  show('非流式：finish_reason / 正文长度', { finish: j.choices?.[0]?.finish_reason, len: (j.choices?.[0]?.message?.content || '').length });
}
{
  const r = await fetch(B + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'haut-ai', stream: true, max_tokens: 20, messages: [{ role: 'user', content: '长文' }] }),
  });
  const text = await r.text();
  const chunks = text.split('\n\n').filter((x) => x.trim());
  const fin = chunks.map((c) => { try { return JSON.parse(c.slice(6)).choices?.[0]?.finish_reason; } catch { return null; } }).filter(Boolean);
  const textLen = chunks.reduce((n, c) => { try { const d = JSON.parse(c.slice(6)); return n + ((d.choices?.[0]?.delta?.content) || '').length; } catch { return n; } }, 0);
  show('流式：finish_reason 序列 / 正文长度', { fin, textLen });
}

proc.kill();
mock.close();
