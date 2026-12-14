#!/usr/bin/env node
/**
 * 工大 AI 桥：统一认证登录 + OpenAI 兼容反代 + 网页控制台。
 *
 *  浏览器 WebUI ──/api/login──▶ cas.mjs（CAS 全套）──▶ 存票
 *  任意 OpenAI 客户端 ──/v1/chat/completions──▶ 本文件翻译 ──▶ chat.haut.edu.cn/api/chat-messages
 *
 * 零依赖（Node 18+ 自带 fetch）。票只留在内存 + 可选的 .creds.json（0600），不写日志。
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_HOST, login as casLogin } from './src/cas.mjs';
import { renderTranscript, compressTranscript, compactTranscript, parseToolCall, toOpenAIToolCalls, sniff, forceToolOf, estimateTokens, contentImages, contentFileNames, makeFenceBuffer } from './src/tools.mjs';
import { cacheKey, hashKey, TtlLru, cacheable, prefixStats } from './src/cache.mjs';
import { planOf, parseRetryAfter, backoffMs, shouldRetry, Gate } from './src/netguard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV = process.env;
const PORT = Number(ENV.PORT || 8790);
const HOST = ENV.HOST || '127.0.0.1';
const PROXY_KEY = ENV.PROXY_KEY || '';
const MODEL_ID = ENV.MODEL_ID || 'haut-ai';
const VERSION = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
    return j.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const CREDS_FILE = path.join(HERE, '.creds.json');
const PLAN = planOf(process.env);
const GATE = new Gate({ maxConcurrent: PLAN.maxConcurrent, maxQueue: PLAN.maxQueue });

const CFG = {
  base: (ENV.HAUT_BASE || AI_HOST).replace(/\/+$/, ''),
  chatPath: '/api/chat-messages',
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
};

/** 当前凭据（内存为准；启动时尝试从 .creds.json 恢复） */
let cred = null; // { token, consoleToken, cookie, appCode, user, at }
const CONVS = new Map(); // user -> { conversationId, parentMessageId }
let TOOLS_WARNED = false; // tools 提示只打一次：文本协议垫片在工作

// ------------------------------------------------------------------ 日志
const LOGS = [];
const MAX_QUERY = Number(process.env.HAUT_MAX_QUERY || 32000);
const CACHE = new TtlLru({ ttlMs: Number(process.env.HAUT_CACHE_TTL_MS || 600000), max: Number(process.env.HAUT_CACHE_MAX || 128) });
const AFFINITY = new Set();
/** 这条通道能做到/做不到的事，直接摆在 /v1/models 上，客户端不用猜 */
/** stop 序列：命中就砍在第一个出现的位置（只有非流式才有完整文本可砍）。 */
function applyStop(text, stop) {
  const arr = (Array.isArray(stop) ? stop : stop == null ? [] : [stop]).filter((x) => typeof x === 'string' && x.length > 0);
  if (!arr.length) return { text: String(text || ''), hit: false };
  let cut = -1;
  for (const seq of arr) {
    const i = String(text || '').indexOf(seq);
    if (i >= 0 && (cut < 0 || i < cut)) cut = i;
  }
  return cut >= 0 ? { text: String(text).slice(0, cut), hit: true } : { text: String(text || ''), hit: false };
}

const COMPAT = {
  chat_completions: true,
  stream: true,
  stream_default: false,
  stream_options_usage: true,
  tools: 'text-shim',
  tool_choice: 'auto|required|function',
  parallel_tool_calls: true,
  vision: 'files-upload',
  max_tokens: 'client-side-truncate',
  finish_reason: ['stop', 'length', 'tool_calls'],
  reasoning_content: 'stream-only',
  session_affinity: 'cache-key',
  response_format: 'json|json_schema(prompt-约束)',
  n: '1..4 (stream:false)',
  logprobs: false,
  content_filter: false,
  stop: 'non-stream',
  cors: true,
  legacy_completions: true,
  responses: 'minimal(text+tool_calls, stream-events)',
  ignored_params: ['top_p', 'presence_penalty', 'frequency_penalty', 'seed', 'logit_bias', 'user(仅作缓存分区)'],
  ignored_header: 'x-haut-ignored-params（本次请求里被忽略的参数，逗号分隔）',
  system_fingerprint: true,
  unsupported_endpoints: ['/v1/embeddings', '/v1/audio/*', '/v1/images/*'],
};
const stats = { requests: 0, compressed: 0, beforeSum: 0, afterSum: 0, promptTokens: 0, completionTokens: 0, estimated: 0, chat: 0, stream: 0, toolRounds: 0, cacheHits: 0, cacheMisses: 0, upstreamErrors: 0, rateLimited: 0, msSum: 0, msCount: 0, since: Date.now() };
const MAX_LOG = 500;
function log(level, msg) {
  const line = { t: Date.now(), level, msg: String(msg) };
  LOGS.push(line);
  if (LOGS.length > MAX_LOG) LOGS.shift();
  const stamp = new Date(line.t).toISOString().slice(11, 19);
  console.log(`[${stamp}] ${level} ${line.msg}`);
}

const redact = (s) =>
  String(s).replace(/(access_token|token|ticket|code|authorizationother)=([A-Za-z0-9_.%\-]{8,})/gi, '$1=***');

// ------------------------------------------------------------------ 凭据持久化
async function loadCreds() {
  try {
    const raw = await fsp.readFile(CREDS_FILE, 'utf8');
    const j = JSON.parse(raw);
    if (j && j.token) {
      cred = j;
      log('info', '已从 .creds.json 恢复凭据（' + (j.user?.name || '?') + '）');
    }
  } catch {}
}
async function saveCreds() {
  if (!cred) return;
  try {
    await fsp.writeFile(CREDS_FILE, JSON.stringify(cred, null, 2), { mode: 0o600 });
  } catch (e) {
    log('warn', '凭据落盘失败：' + e.message);
  }
}

// ------------------------------------------------------------------ OpenAI 助手
const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
};
const needCred = (res) =>
  json(res, 401, {
    error: { message: '还没有工大 AI 的票：先打开网页控制台用统一认证登一次', type: 'authentication_error' },
  });

const contentOf = (m) => {
  const c = m?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text || '' : '')).join('');
  }
  return '';
};

function toQuery(messages, hasConv) {
  const list = Array.isArray(messages) ? messages : [];
  // 只有「单纯一句话」才复用学校那边的会话续接：客户端一旦把历史（assistant/tool/思考）发过来，
  // 说明它自己持有状态，这时必须整轮渲染 —— 否则工具结果与思考会被续接模式吃掉。
  const rich = list.some(
    (m) => m?.role === 'assistant' || m?.role === 'tool' || m?.role === 'developer' || m?.reasoning_content,
  );
  const users = list.filter((m) => m?.role === 'user').length;
  const hasImage = list.some((m) => contentImages(m?.content) > 0 || contentFileNames(m?.content).length > 0);
  if (hasConv && !rich && !hasImage && users <= 1) {
    const last = [...list].reverse().find((m) => m?.role === 'user');
    return last ? contentOf(last) : '';
  }
  return renderTranscript(list, [], {});
}

function upstreamHeaders() {
  const h = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'accept-encoding': 'identity',
    'user-agent': CFG.ua,
    'x-app-code': cred.appCode || '',
    origin: CFG.base,
    referer: CFG.base + '/chat/' + (cred.appCode || ''),
  };
  if (cred.consoleToken || cred.token) h.authorization = 'Bearer ' + (cred.consoleToken || cred.token);
  if (cred.token) h.authorizationother = 'Bearer ' + cred.token;
  if (cred.cookie) h.cookie = cred.cookie;
  return h;
}


// ---------------------------------------------------------------- 文件上传（/api/files/upload）
function multipartBody(fields, file) {
  const b = '----bridge' + Math.random().toString(16).slice(2);
  const chunks = [];
  for (const [k, v] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  chunks.push(
    Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`,
    ),
  );
  chunks.push(file.buf);
  chunks.push(Buffer.from(`\r\n--${b}--\r\n`));
  return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${b}` };
}

async function uploadFile(buf, name, mime) {
  const { body, type } = multipartBody({ user: 'haut-ai-bridge' }, { buf, name, mime: mime || 'application/octet-stream' });
  const r = await fetch(`${CFG.base}/api/files/upload`, {
    method: 'POST',
    headers: { 'content-type': type, authorization: 'Bearer ' + (cred?.token || '') },
    body,
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, raw: text.slice(0, 300) };
}

async function upstreamBlocking(query, files) {
  const body = { inputs: {}, query, response_mode: 'blocking', conversation_id: '', user: 'bridge-file-test' };
  if (files) body.files = files;
  const r = await fetch(CFG.base + CFG.chatPath, { method: 'POST', headers: upstreamHeaders(), body: JSON.stringify(body) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, raw: text.slice(0, 300) };
}

async function* sseEvents(resp) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (!p) continue;
      try {
        yield JSON.parse(p);
      } catch {}
    }
  }
}

/** 按 token 上限截断正文；截到了就告诉调用方（好报 finish_reason:'length'）。 */
function cutToTokens(text, limit) {
  const t = String(text || '');
  if (!limit || estimateTokens(t) <= limit) return { text: t, truncated: false };
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTokens(t.slice(0, mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { text: t.slice(0, lo), truncated: true };
}

// DSH 会读 system_fingerprint（它用来判断后端有没有换实现）：给一个稳定的指纹，不随请求变
const FP = 'fp_haut_' + String(VERSION).replace(/[^0-9a-z]/gi, '_');

const chunkOf = (id, model, delta, finish = null) => ({
  id,
  object: 'chat.completion.chunk',
  created: Math.floor(Date.now() / 1000),
  model,
  system_fingerprint: FP,
  choices: [{ index: 0, delta, finish_reason: finish }],
});

// 「接受了但上游做不到」的参数：不装成生效，直接在响应头里点名
function ignoredParamsOf(body) {
  const out = [];
  const b = body || {};
  if (b.top_p != null && Number(b.top_p) !== 1) out.push('top_p');
  if (b.presence_penalty != null && Number(b.presence_penalty) !== 0) out.push('presence_penalty');
  if (b.frequency_penalty != null && Number(b.frequency_penalty) !== 0) out.push('frequency_penalty');
  if (b.seed != null) out.push('seed');
  // DSH 会带 reasoning_effort；学校上游没有「思考档位」这个概念，照实点名
  if (typeof b.reasoning_effort === 'string' && b.reasoning_effort && b.reasoning_effort !== 'medium') out.push('reasoning_effort');
  if (b.logit_bias != null) out.push('logit_bias');
  return out;
}

async function handleChat(req, res) {
  if (!cred) return needCred(res);
  let raw = '';
  for await (const b of req) raw += b;
  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json(res, 400, { error: { message: 'invalid json' } });
  }
  const ignored = ignoredParamsOf(body);
  if (ignored.length) {
    res.setHeader('x-haut-ignored-params', ignored.join(','));
    log('info', '参数被忽略（上游做不到）：' + ignored.join(','));
  }
  const user = typeof body.user === 'string' && body.user ? body.user : 'default';
  // 会话亲和：DSH 的 prompt_cache_key / session_id / x-session-affinity 都是同一个意思，
  // 拿它把缓存分区 —— 同一个问题在不同会话里不应该互相顶掉（尤其是带个人上下文的回答）
  const affinity = String(
    body.prompt_cache_key ||
      body.session_id ||
      req.headers['x-session-affinity'] ||
      req.headers['x-opencode-session'] ||
      user,
  ).slice(0, 120) || user;
  if (!AFFINITY.has(affinity)) {
    AFFINITY.add(affinity);
    stats.affinity = AFFINITY.size;
  }
  const st = CONVS.get(user) || {};
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const maxOut = Number(body.max_tokens || body.max_completion_tokens) || 0;
  const useTools = tools.length > 0;
  stats.chat += 1;
  if (body.stream) stats.stream += 1;
  if (useTools) stats.toolRounds += 1;
  const forceTool = useTools ? forceToolOf(body.tool_choice) : null;
  let fileCtx = null;
  let query = useTools
    ? renderTranscript(body.messages, tools, { forceTool, maxChars: MAX_QUERY })
    : toQuery(body.messages, !!st.conversationId);

  // 图片 / 附件：OpenAI 的 image_url / file part 解出来上传到学校，换成 DSN 的 files
  const images = [];
  const docs = [];
  const dataUrl = (u) => {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(u || ''));
    return m ? { mime: m[1], b64: m[2] } : null;
  };
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    const c = m?.content;
    if (!Array.isArray(c)) continue;
    for (const p of c) {
      const type = String(p?.type || '');
      const file = p?.file || {};
      const raw = String(
        p?.image_url?.url || (typeof p?.image_url === 'string' ? p.image_url : '') ||
          p?.file_data || file?.file_data || p?.data || p?.url || '',
      );
      const name = String(file?.filename || p?.filename || '');
      const isImg = /image/.test(type) || raw.startsWith('data:image/');
      if (!raw && !name) continue;
      if (isImg) {
        const d = dataUrl(raw);
        images.push(d ? { mime: d.mime, b64: d.b64 } : { url: raw });
      } else if (/file|document|input_file/.test(type) || raw.startsWith('data:')) {
        const d = dataUrl(raw);
        docs.push(d ? { name, mime: d.mime, b64: d.b64 } : { name, url: raw });
      }
    }
  }

  // http(s) 图片：先下载再上传（带超时、大小上限、内网地址挡板）
  const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;
  const allowPrivateImg = process.env.HAUT_ALLOW_PRIVATE_IMG === '1';
  for (const img of images) {
    if (img.b64 || !/^https?:\/\//i.test(img.url || '')) continue;
    try {
      const host = new URL(img.url).hostname;
      if (PRIVATE.test(host) && !allowPrivateImg) {
        log('warn', `图片链接指向内网（${host}），不下载：${img.url.slice(0, 80)}`);
        continue;
      }
      const r = await fetch(img.url, { signal: AbortSignal.timeout(8000) });
      const ct = String(r.headers.get('content-type') || '');
      if (!r.ok || !/^image\//.test(ct)) {
        log('warn', `图片链接取不到图（${r.status} ${ct}）：${img.url.slice(0, 80)}`);
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 3 * 1024 * 1024) {
        log('warn', `图片链接 ${Math.round(buf.length / 1024)}KB 超过 3MB，跳过`);
        continue;
      }
      img.mime = ct.split(';')[0];
      img.b64 = buf.toString('base64');
    } catch (e) {
      log('warn', '图片链接下载失败：' + e.message);
    }
  }

  stats.requests++;
  const rawLen = query.length;
  if (process.env.HAUT_FILE_CTX === '1' && !useTools && rawLen >= MAX_QUERY) {
    try {
      const up = await uploadFile(Buffer.from(query, 'utf8'), 'tmp.txt', 'text/plain');
      if (up.json?.id) {
        fileCtx = { type: 'document', transfer_method: 'local_file', upload_file_id: up.json.id };
        const last = [...body.messages].reverse().find((m) => m?.role === 'user');
        query = '附件 tmp.txt 是完整对话上下文。请基于它回答：' + String(last?.content || "").slice(-1500);
        log('info', `上下文改走附件：tmp.txt id=${up.json.id}（${up.json.size || 0} 字节）；学校没有删除文件的接口，文件会留在学校里`);
        stats.fileCtx = (stats.fileCtx || 0) + 1;
      } else {
        log('warn', '附件上传失败，仍走内联压缩：' + up.raw);
      }
    } catch (e) {
      log('warn', '附件上传异常，仍走内联压缩：' + e.message);
    }
  }
  let fileCtxs = [];
  if (images.length) {
    const skipped = images.filter((x) => !x.b64);
    if (skipped.length) log('warn', `有 ${skipped.length} 张图不是 data: URL（可能是 http 链接），这条通道传不过去，已跳过`);
    let okCount = 0;
    for (const img of images.filter((x) => x.b64).slice(0, 3)) {
      const ext = /png/.test(img.mime) ? 'png' : /webp/.test(img.mime) ? 'webp' : /gif/.test(img.mime) ? 'gif' : 'jpg';
      const buf = Buffer.from(img.b64, 'base64');
      if (buf.length > 3 * 1024 * 1024) {
        log('warn', `图片 ${Math.round(buf.length / 1024)}KB 超过 3MB，跳过`);
        continue;
      }
      try {
        const up = await uploadFile(buf, `image.${ext}`, img.mime || 'image/jpeg');
        if (up.json?.id) {
          fileCtxs.push({ type: 'image', transfer_method: 'local_file', upload_file_id: up.json.id });
          okCount += 1;
        } else {
          log('warn', '图片上传没拿到 id：' + up.raw);
        }
      } catch (e) {
        log('warn', '图片上传异常：' + e.message);
      }
    }
    if (okCount) {
      stats.images = (stats.images || 0) + okCount;
      log('info', `随请求上传了 ${okCount} 张图（files 输入）`);
      if (!query.trim()) query = '请看这几张图片。';
    }
  }
  if (docs.length) {
    let okDocs = 0;
    for (const d of docs.slice(0, 3)) {
      if (!d.b64) {
        log('warn', `附件 ${d.name || '(无名)'} 不是 data: URL，这条通道传不过去，已跳过`);
        continue;
      }
      const buf = Buffer.from(d.b64, 'base64');
      if (buf.length > 8 * 1024 * 1024) {
        log('warn', `附件 ${d.name || ''} ${Math.round(buf.length / 1024)}KB 超过 8MB，跳过`);
        continue;
      }
      const name = d.name || `file.${(/pdf/.test(d.mime) ? 'pdf' : 'txt')}`;
      try {
        const up = await uploadFile(buf, name, d.mime || 'application/octet-stream');
        if (up.json?.id) {
          fileCtxs.push({ type: 'document', transfer_method: 'local_file', upload_file_id: up.json.id });
          okDocs += 1;
        } else {
          log('warn', '附件上传没拿到 id：' + up.raw);
        }
      } catch (e) {
        log('warn', '附件上传异常：' + e.message);
      }
    }
    if (okDocs) {
      stats.docs = (stats.docs || 0) + okDocs;
      log('info', `随请求上传了 ${okDocs} 个附件（files 输入）`);
    }
  }
  if (fileCtx) fileCtxs.push(fileCtx);

  if (!fileCtx && query.length > MAX_QUERY) {
    const c = compressTranscript(body.messages, tools, { maxChars: MAX_QUERY, forceTool });
    log('info', `上下文压缩 ${c.stats.before} → ${c.stats.after} 字（提纲 ${c.stats.outlined} 条 / 全文 ${c.stats.kept} 条）`);
    stats.compressed++; stats.beforeSum += c.stats.before; stats.afterSum += c.stats.after;
    query = c.text;
  }
  // JSON 模式：学校那边没有 response_format，只能靠一句硬约束
  const rfType = body.response_format && body.response_format.type;
  if (rfType === 'json_object' || rfType === 'json_schema') {
    const schema = body.response_format && body.response_format.json_schema && body.response_format.json_schema.schema;
    query +=
      '\n\n[输出格式要求] 只输出合法 JSON' +
      (schema ? '，结构遵循：' + JSON.stringify(schema).slice(0, 1500) : '') +
      '；不要代码块、不要解释。';
    stats.jsonMode = (stats.jsonMode || 0) + 1;
  }

  if (!query.trim()) return json(res, 400, { error: { message: 'messages 里没有用户内容' } });

  const model = body.model || MODEL_ID;
  // OpenAI 的语义是「没写 stream 就是非流式」；以前默认流式，浏览器里直接 f12 打一下就拿到 SSE，
  // 跟官方行为对不上，这一版按官方来（要流式就显式 stream: true）。
  const wantStream = body.stream === true;

  const online = !!(body.online ?? body.web_search ?? false);

  const t0 = Date.now();
  // 前缀复用记账：同一会话里上一次发了什么、这一次真正新发多少
  // 账要算「省掉多少重发」：会话续接时只发新的一句，对比「把整段历史再发一遍」的字数
  let ps;
  if (useTools) {
    ps = prefixStats(st.lastQuery, query); // 无会话续接，只能算真正的前缀命中
  } else {
    const statelessChars = (Array.isArray(body.messages) ? body.messages : []).reduce(
      (a, m) => a + String(m?.content || '').length,
      0,
    );
    const saved = Math.max(0, statelessChars - query.length);
    ps = { matched: saved, fresh: query.length, ratio: statelessChars ? saved / statelessChars : 0 };
  }
  st.lastQuery = query;
  stats.prefixMatched = (stats.prefixMatched || 0) + ps.matched;
  stats.prefixFresh = (stats.prefixFresh || 0) + ps.fresh;
  log('info', `chat → ${query.length} 字${wantStream ? '（流式）' : ''}${ps.matched ? `，与上次同前缀 ${ps.matched} 字（${Math.round(ps.ratio * 100)}%）` : ''}`);

  // 本地回答缓存：只缓存「没有工具 + 温度 ≤ 0.3」的问法；命中就不打上游
  const cKey = hashKey(cacheKey({ model: body.model || MODEL_ID, messages: body.messages, tools, temperature: body.temperature }) + '|' + (st.conversationId || '') + '|' + affinity);
  const mayCache = images.length === 0 && cacheable({ tools, temperature: body.temperature, stream: wantStream });
  if (mayCache) {
    const hitCached = CACHE.get(cKey);
    if (!hitCached) stats.cacheMisses += 1;
    if (hitCached) {
      const pt = estimateTokens(query);
      log('info', `本地缓存命中（省掉一次上游调用，约 ${pt} tok）`);
      stats.cacheHits += 1;
      const usageHit = {
        prompt_tokens: pt,
        completion_tokens: estimateTokens(hitCached.answer || ''),
        total_tokens: pt + estimateTokens(hitCached.answer || ''),
        prompt_tokens_details: { cached_tokens: pt },
        estimated: true,
        cached: true,
      };
      const hitTr = cutToTokens(hitCached.answer || '', maxOut);
      const done = {
        id: 'chatcmpl-' + Math.random().toString(36).slice(2, 8),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        system_fingerprint: FP,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: hitTr.text, ...(hitCached.toolCalls ? { tool_calls: hitCached.toolCalls } : {}) },
            finish_reason: hitCached.toolCalls ? 'tool_calls' : hitTr.truncated ? 'length' : 'stop',
          },
        ],
        usage: usageHit,
      };
      if (!wantStream) return json(res, 200, done);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const delta = { id: done.id, object: 'chat.completion.chunk', created: done.created, model: MODEL_ID, system_fingerprint: FP, choices: [{ index: 0, delta: { role: 'assistant', content: hitTr.text }, finish_reason: null }] };
      res.write(`data: ${JSON.stringify(delta)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...delta, choices: [{ index: 0, delta: {}, finish_reason: hitTr.truncated ? 'length' : 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...delta, choices: [], usage: usageHit })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
  }
  const slot = GATE.enter();
  if (!slot.ok) {
    log('warn', `并发满（${GATE.stats().active}/${GATE.stats().maxConcurrent}），这一条如实拒掉`);
    res.setHeader('retry-after', '3');
    return json(res, 429, {
      error: {
        message: `桥现在同时有 ${GATE.stats().active} 条在跑（上限 ${GATE.stats().maxConcurrent}），这一条没接：${GATE.stats().rejected} 次拒单`,
        type: 'rate_limit_error',
      },
    });
  }
  res.once('close', slot.release);

  const bodyFor = (q) =>
    JSON.stringify({
      response_mode: 'streaming',
      conversation_id: useTools ? '' : st.conversationId || '',
      query: q,
      teaching_task_ids: '',
      parent_message_id: st.parentMessageId || null,
      inputs: { online: online ? '是' : '否' },
      files: fileCtxs,
    });

  // 每一次尝试一个 AbortController：连不上、上游一直不回、客户端先跑了，都要能收线
  let abortCtl = null;
  const attemptOnce = async (q) => {
    const ac = new AbortController();
    abortCtl = ac;
    const connectTimer = setTimeout(() => ac.abort(new Error(`上游 ${PLAN.connectMs}ms 没给出响应头`)), PLAN.connectMs);
    try {
      const r = await fetch(CFG.base + CFG.chatPath, {
        method: 'POST',
        headers: upstreamHeaders(),
        body: bodyFor(q),
        signal: ac.signal,
      });
      return r;
    } finally {
      clearTimeout(connectTimer);
    }
  };

  // 429/502/503/504 与网络层失败：按退避重试；401/403 不重试（重试只会再撞一次）
  let up = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= PLAN.maxRetries; attempt += 1) {
    try {
      up = await attemptOnce(query);
      if (up.ok) break;
      const kind = up.status;
      const ra = parseRetryAfter(up.headers.get('retry-after'));
      if (!shouldRetry(kind, attempt, PLAN.maxRetries)) break;
      const wait = backoffMs(attempt, ra);
      log('warn', `上游 ${kind}，${wait}ms 后重试（第 ${attempt + 1}/${PLAN.maxRetries} 次）`);
      await up.text().catch(() => '');
      await new Promise((r) => setTimeout(r, wait));
      up = null;
    } catch (e) {
      lastErr = e;
      if (!shouldRetry(0, attempt, PLAN.maxRetries)) break;
      const wait = backoffMs(attempt);
      log('warn', `上游连不上（${e.message}），${wait}ms 后重试（第 ${attempt + 1}/${PLAN.maxRetries} 次）`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  if (!up) {
    const msg = lastErr ? lastErr.message : '多次重试仍未拿到响应';
    stats.upstreamErrors += 1;
    log('error', '上游连不上：' + msg);
    return json(res, 502, { error: { message: '上游连不上：' + msg, type: 'upstream_error' } });
  }
  // 客户端提前断开：把上游也撤掉，别让上游替一个没人听的连接继续算
  res.once('close', () => { try { abortCtl?.abort(new Error('客户端已断开')); } catch {} });
  // 整体上限：上游可以吐得很慢，但不能无限期占着一条连接
  const overallTimer = setTimeout(() => {
    log('warn', `上游超过 ${PLAN.overallMs}ms 还没完，主动收线`);
    try { abortCtl?.abort(new Error(`上游整体超过 ${PLAN.overallMs}ms`)); } catch {}
  }, PLAN.overallMs);
  res.once('close', () => clearTimeout(overallTimer));
  res.once('finish', () => clearTimeout(overallTimer));
  if (!up.ok) {
    const txt = await up.text().catch(() => '');
    log('error', `上游 ${up.status}：${redact(txt).slice(0, 200)}`);
    // 401 就是票过期或伪造：把内存票和 .creds.json 一起丢掉，免得后面每一次都白撞
    if (up.status === 401) {
      cred = null;
      await fsp.rm(CREDS_FILE, { force: true }).catch(() => {});
      log('warn', '上游说票无效，已经把票清掉：请在控制台重新登一次');
      return json(res, 401, {
        error: {
          message: '票已过期（上游 401 ' + (txt.slice(0, 120) || 'Invalid token') + '）：重新登录一次即可',
          type: 'authentication_error',
        },
      });
    }
    return json(res, up.status, {
      error: { message: `upstream ${up.status}: ${txt.slice(0, 400)}`, type: up.status === 403 ? 'authentication_error' : 'upstream_error' },
    });
  }

  if (useTools && !TOOLS_WARNED) {
    TOOLS_WARNED = true;
    log('info', `请求里带了 ${tools.length} 个工具：走文本协议垫片（模型回 \`\`\`tool JSON，桥翻成 tool_calls）`);
  }
  const id = 'chatcmpl-' + Math.random().toString(36).slice(2, 12);
  let convId = st.conversationId || '';
  let msgId = '';
  let answer = '';
  let firstAt = 0;
  let usage = null; // 上游 message_end 里若有 metadata.usage 就照抄；没有就按字数估一个（标 estimated）
  const prefixTok = ps && ps.matched ? estimateTokens(String(st.lastQuery || '').slice(0, ps.matched)) : 0;
  const usageOut = (answerText) => {
    if (usage) {
      stats.promptTokens += usage.prompt_tokens || 0;
      stats.completionTokens += usage.completion_tokens || 0;
      return {
        prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0,
        total_tokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
        prompt_tokens_details: { cached_tokens: prefixTok },
      };
    }
    // 学校上游不报 usage：按字数估，明摆着是估算值（estimated: true），不冒充精确
    const pt = estimateTokens(query);
    const ct = estimateTokens(answerText || '');
    stats.estimated++; stats.promptTokens += pt; stats.completionTokens += ct;
    return {
      prompt_tokens: pt,
      completion_tokens: ct,
      total_tokens: pt + ct,
      prompt_tokens_details: { cached_tokens: prefixTok },
      estimated: true,
    };
  };

  const nReq = Math.max(1, Math.min(4, Number(body.n) || 1));
  if (body.logprobs) {
    return json(res, 400, {
      error: { message: 'logprobs 这条通道给不了：学校上游不返回 token 概率', type: 'invalid_request_error', param: 'logprobs' },
    });
  }
  if (nReq > 1 && wantStream) {
    return json(res, 400, {
      error: { message: 'n>1 只能配合 stream:false（OpenAI 也是这个规矩）', type: 'invalid_request_error', param: 'n' },
    });
  }

  if (!wantStream) {
    const choices = [];
    for (let sample = 0; sample < nReq; sample++) {
      if (sample > 0) {
        try {
          up = await attemptOnce(query);
        } catch (e) {
          log('error', `第 ${sample + 1} 次采样连不上：${e.message}`);
          break;
        }
        if (!up.ok) {
          log('error', `第 ${sample + 1} 次采样被上游拒：${up.status}`);
          break;
        }
      }
      let text = '';
      let one = null;
      for await (const ev of sseEvents(up)) {
        if (process.env.HAUT_DEBUG === '1') log('step', 'ev ' + JSON.stringify(ev).slice(0, 300));
        if (ev.event === 'message' && typeof ev.answer === 'string') text += ev.answer;
        if (ev.conversation_id) convId = ev.conversation_id;
        if (ev.message_id) msgId = ev.message_id;
        if (ev.metadata && ev.metadata.usage) one = ev.metadata.usage;
      }
      if (sample === 0) answer = text;
      if (one) usage = one;
      if (!useTools) CONVS.set(user, { conversationId: convId, parentMessageId: msgId });
      log('info', `chat ← ${text.length} 字 / ${Date.now() - t0}ms${nReq > 1 ? `（第 ${sample + 1}/${nReq} 次采样）` : ''}`);
      stats.msSum += Date.now() - t0; stats.msCount += 1;
      let calls = useTools ? parseToolCall(text) : null;
      if (calls && body.parallel_tool_calls === false) calls = calls.slice(0, 1);
      if (calls) {
        log('info', '模型要调工具：' + calls.map((c) => c.name).join('、'));
        choices.push({
          index: sample,
          message: { role: 'assistant', content: null, tool_calls: toOpenAIToolCalls(calls).map(({ index, ...rest }) => rest) },
          finish_reason: 'tool_calls',
        });
        continue;
      }
      const stopped = applyStop(text, body.stop);
      text = stopped.text;
      const tr = cutToTokens(text, maxOut);
      choices.push({
        index: sample,
        message: { role: 'assistant', content: tr.text },
        finish_reason: tr.truncated ? 'length' : 'stop',
      });
      if (sample === 0 && mayCache && text) CACHE.put(cKey, { answer: text, toolCalls: null });
    }
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      system_fingerprint: FP,
      choices,
      usage: usageOut(cutToTokens(answer || '', maxOut).text),
    });
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  let created = false;
  // 工具模式下，正文里的 ``` 围栏先扣住（见 makeFenceBuffer 的 KDoc）
  const fence = makeFenceBuffer();
  const emitText = (piece) => {
    if (!piece) return;
    if (!useTools) return head({ content: piece });
    const safe = fence.push(piece);
    if (safe) head({ content: safe });
  };
  const head = (delta) => {
    if (!created) {
      created = true;
      send(chunkOf(id, model, { role: 'assistant', ...delta }));
    } else if (delta && Object.keys(delta).length) send(chunkOf(id, model, delta));
  };

  let mode = null; // null=还没看够；'text' 直接往外发；'tool' 憋着等 JSON
  let buf = '';
  let attempt = 0;
  let sentChars = 0;
  let cutOff = false;
  const budgetChars = maxOut ? Math.max(16, Math.floor(maxOut * 1.7)) : 0;
  const maySend = (piece) => {
    if (!budgetChars) return piece;
    if (cutOff) return '';
    if (sentChars + piece.length <= budgetChars) {
      sentChars += piece.length;
      return piece;
    }
    const keep = piece.slice(0, Math.max(0, budgetChars - sentChars));
    sentChars += keep.length;
    cutOff = true;
    return keep;
  };
  // 流式 stop：留一个「回看窗口」，够长才放行 —— 这样跨分片的 stop 序列也能被砍掉
  const stopSeqs = (Array.isArray(body.stop) ? body.stop : body.stop ? [body.stop] : []).filter((x) => typeof x === 'string' && x.length > 0);
  const holdMax = stopSeqs.length ? Math.max(...stopSeqs.map((x) => x.length)) - 1 : 0;
  let hold = '';
  let stopHit = false;
  const feedText = (t) => {
    if (!t || stopHit) return '';
    if (!stopSeqs.length) return maySend(t);
    hold += t;
    let cut = -1;
    for (const seq of stopSeqs) {
      const i = hold.indexOf(seq);
      if (i >= 0 && (cut < 0 || i < cut)) cut = i;
    }
    if (cut >= 0) {
      const out = hold.slice(0, cut);
      hold = '';
      stopHit = true;
      return maySend(out);
    }
    if (hold.length <= holdMax) return '';
    const out = hold.slice(0, hold.length - holdMax);
    hold = hold.slice(hold.length - holdMax);
    return maySend(out);
  };
  try {
    while (true) {
      let earlyFail = '';
      for await (const ev of sseEvents(up)) {
      if (ev.conversation_id) convId = ev.conversation_id;
      if (ev.message_id) msgId = ev.message_id;
      if (ev.event === 'message' && typeof ev.answer === 'string' && ev.answer) {
        if (!firstAt) firstAt = Date.now();
        answer += ev.answer;
        if (!useTools) {
          const piece = feedText(ev.answer);
          if (piece) head({ content: piece });
        } else if (mode === 'tool') {
          // 工具调用块里不往正文里塞
        } else if (mode === 'text') {
          emitText(feedText(ev.answer));
        } else {
          buf += ev.answer;
          const kind = sniff(buf);
          if (kind === 'text') {
            mode = 'text';
            emitText(feedText(buf));
            buf = '';
          } else if (kind === 'tool') {
            mode = 'tool';
          }
        }
        if (stopHit) break;
      } else if (ev.event === 'agent_thought') {
        const t = ev.thought || ev.observation || '';
        if (t) head({ reasoning_content: t });
      } else if (ev.event === 'message_end') {
        if (ev.metadata && ev.metadata.usage) usage = ev.metadata.usage;
        break;
      }
      else if (ev.event === 'error') {
        const text = String(ev.message || '');
        // 学校那边的插件（知识库 rerank）被打爆时，正文一个字还没出：换精简上下文重试一次
        if (!answer && attempt === 0 && /rerank|PluginInvokeError|Run failed|400 Client Error/i.test(text)) {
          earlyFail = text;
          break;
        }
        log('error', '上游事件 error：' + text);
        send({ error: { message: text || 'upstream error', type: 'upstream_error' } });
        break;
      }
      }
      if (!earlyFail && !answer.trim() && attempt === 0) {
        earlyFail = '上游返回了空内容';
      }
      if (earlyFail) {
        attempt = 1;
        const small = compactTranscript(body.messages, tools);
        log('warn', `上游插件报错（${earlyFail.slice(0, 90)}），改用精简上下文重试（${small.length} 字）`);
        try {
          up = await attemptOnce(small);
        } catch (e) {
          log('error', '重试也连不上：' + e.message);
          break;
        }
        if (!up.ok) {
          log('error', `重试被上游拒：${up.status}`);
          break;
        }
        answer = '';
        firstAt = 0;
        mode = null;
        buf = '';
        continue;
      }
      break;
    }
    if (!answer.trim()) {
      // 重试过还是空：明说，别让客户端拿到一句空白当成功
      log('error', '上游两次都没回内容，按失败回给客户端');
      send({ error: { message: '学校模型这次没有返回内容（上下文可能过长，或上游忙）：已自动精简重试过，仍未成功', type: 'upstream_error' } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (!useTools) CONVS.set(user, { conversationId: convId, parentMessageId: msgId });
    if (hold) {
      const tailPiece = maySend(hold);
      hold = '';
      if (tailPiece) emitText(tailPiece);
    }
    // 收尾：围栏缓冲里解不成工具调用的，补回正文
    const fenceOut = useTools ? fence.flush() : { kept: '', dropped: 0 };
    const callsEnd = useTools ? parseToolCall(answer) : null;
    if (useTools && callsEnd) {
      const calls = callsEnd;
      if (calls) {
        log('info', '模型要调工具：' + calls.map((c) => c.name).join('、'));
        const oa = toOpenAIToolCalls(calls);
        for (const c of oa) {
          head({ tool_calls: [{ index: c.index, id: c.id, type: 'function', function: { name: c.function.name, arguments: '' } }] });
        }
        for (const c of oa) {
          const args = String(c.function.arguments || '');
          for (let i = 0; i < args.length; i += 24) {
            head({ tool_calls: [{ index: c.index, function: { arguments: args.slice(i, i + 24) } }] });
          }
        }
        send(chunkOf(id, model, {}, 'tool_calls'));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      // 说是工具调用但解析不出 JSON：把原文老老实实当正文发出去，别装成工具
      log('warn', '看起来像工具调用但解析失败，按正文转发');
      head({ content: answer });
    } else if (useTools && mode !== 'tool') {
      const rest = (fenceOut.kept || '') + (buf || '');
      if (rest) head({ content: rest });
      if (fenceOut.dropped) log('info', `扣下的 ${fenceOut.dropped} 段工具围栏没有进正文`);
    }
    head({});
    send(chunkOf(id, model, {}, cutOff ? 'length' : 'stop'));
    if (body.stream_options && body.stream_options.include_usage) {
      send({
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        system_fingerprint: FP,
        choices: [],
        usage: usageOut(cutToTokens(answer, maxOut).text),
      });
    }
    if (mayCache && answer) CACHE.put(cKey, { answer, toolCalls: null });
    res.write('data: [DONE]\n\n');
    res.end();
    log(
      'info',
      `chat ← ${answer.length} 字 / 首字 ${firstAt ? firstAt - t0 + 'ms' : '—'} / 总 ${Date.now() - t0}ms`,
    );
    stats.msSum += Date.now() - t0; stats.msCount += 1;
  } catch (e) {
    log('error', '流中断：' + e.message);
    try {
      send({ error: { message: String(e.message || e), type: 'proxy_error' } });
    } catch {}
    res.end();
  }
}

// ------------------------------------------------------------------ 静态文件
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

async function serveStatic(res, p) {
  const file = path.join(HERE, 'public', p === '/' ? 'index.html' : p.replace(/^\/+/, ''));
  if (!file.startsWith(path.join(HERE, 'public'))) return json(res, 403, { error: { message: 'forbidden' } });
  try {
    const buf = await fsp.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  } catch {
    json(res, 404, { error: { message: 'not found' } });
  }
}

// ------------------------------------------------------------------ 路由
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  // 浏览器里的客户端（本地网页、扩展）也能直接打：CORS 全放开，凭据只认 Authorization
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-request-id');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('x-request-id', String(req.headers['x-request-id'] || '') || ('req-' + Math.random().toString(36).slice(2, 10)));
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    // ---- WebUI API
    if (p === '/api/status') {
      return json(res, 200, {
        loggedIn: !!cred,
        user: cred?.user || null,
        appCode: cred?.appCode || '',
        at: cred?.at || 0,
        model: MODEL_ID,
        models: [MODEL_ID],
        base: CFG.base,
        logs: LOGS.length,
        gate: GATE.stats(),
        plan: { connectMs: PLAN.connectMs, overallMs: PLAN.overallMs, maxRetries: PLAN.maxRetries },
        port: PORT,
        host: HOST,
        version: VERSION,
        openaiPath: '/v1',
        listen: `http://${HOST}:${PORT}`,
        stats: {
          requests: stats.requests,
          compressed: stats.compressed,
          compressRatio: stats.beforeSum ? Number((stats.afterSum / stats.beforeSum).toFixed(3)) : 1,
          promptTokens: stats.promptTokens,
          completionTokens: stats.completionTokens,
          estimatedBatches: stats.estimated,
          images: stats.images || 0,
          docs: stats.docs || 0,
          jsonMode: stats.jsonMode || 0,
          cost: 0,
          cacheHits: stats.cacheHits || 0,
          cache: CACHE.stats(),
          prefix: {
            matchedChars: stats.prefixMatched || 0,
            freshChars: stats.prefixFresh || 0,
            reuse: stats.prefixMatched ? Number((stats.prefixMatched / (stats.prefixMatched + stats.prefixFresh)).toFixed(3)) : 0,
          },
        },
      });
    }


    if (p === '/api/file-context-test') {
      // 一次完整的实测：压缩 → 写成 tmp.txt → 上传 → 带附件提问 → 回退内联 → 尝试删除
      const report = { at: Date.now(), steps: [] };
      const msgs = [{ role: 'system', content: '你是助手' }];
      for (let i = 0; i < 900; i++) {
        msgs.push({ role: 'user', content: '第' + i + '轮问题：' + '上下文'.repeat(40) });
        msgs.push({ role: 'assistant', content: '第' + i + '轮回答：' + '内容'.repeat(40) });
      }
      msgs.push({ role: 'user', content: '请只回答：收到了' });
      const c = compressTranscript(msgs, [], { maxChars: MAX_QUERY });
      report.steps.push({ step: '压缩', before: c.stats.before, after: c.stats.after, ratio: Number(c.stats.ratio.toFixed(3)) });
      const name = 'tmp.txt';
      const up = await uploadFile(Buffer.from(c.text, 'utf8'), name, 'text/plain');
      report.steps.push({ step: '上传', name, status: up.status, id: up.json?.id || null, size: up.json?.size || null });
      const files = up.json?.id ? [{ type: 'document', transfer_method: 'local_file', upload_file_id: up.json.id }] : null;
      const withFile = files ? await upstreamBlocking('附件里是之前的对话，请只回答：收到了', files) : { status: 0, raw: '没有拿到文件 id' };
      report.steps.push({ step: '带附件提问', status: withFile.status, answer: (withFile.json?.answer || '').slice(0, 60), error: withFile.json?.message || null });
      const inline = await upstreamBlocking(c.text + '\n\n[现在的问题] 请只回答：收到了');
      report.steps.push({ step: '回退内联', status: inline.status, answer: (inline.json?.answer || '').slice(0, 60) });
      let del = { status: 0 };
      if (up.json?.id) {
        for (const m of ['DELETE']) {
          const r = await fetch(`${CFG.base}/api/files/${up.json.id}`, { method: m, headers: upstreamHeaders() });
          del = { method: m, status: r.status };
        }
      }
      report.steps.push({ step: '删除临时文件', ...del, note: del.status === 404 ? '学校这套接口没有删除文件的路由（返回 404 页面）' : '' });
      report.conclusion = withFile.status === 201 || withFile.status === 200 ? '附件可用' : '上游不接受附件，长上下文只能内联';
      return json(res, 200, report);
    }

    if (p === '/v1/files' && req.method === 'POST') {
      const raw = await readBody(req, 60 * 1024 * 1024);
      let j = {};
      try { j = JSON.parse(raw); } catch {}
      if (!j.contentBase64) return json(res, 400, { error: { message: '需要 contentBase64 / name / mime' } });
      if (!cred?.token) return json(res, 401, { error: { message: '还没登录' } });
      const up = await uploadFile(Buffer.from(j.contentBase64, 'base64'), j.name || 'file.bin', j.mime || 'application/octet-stream');
      return json(res, up.status, up.json || { error: { message: up.raw } });
    }

    if (p === '/api/stats') {
      const st = await import('./src/stats.mjs');
      const now = Date.now();
      return json(res, 200, Object.assign({}, st.summary(stats, now), { line: st.line(stats, now), note: st.cacheNote(stats) }));
    }

    if (p === '/api/logs') {
      const since = Number(u.searchParams.get('since') || 0);
      return json(res, 200, { logs: LOGS.filter((l) => l.t > since) });
    }

    if (p === '/api/login' && req.method === 'POST') {
      let raw = '';
      for await (const b of req) raw += b;
      const body = JSON.parse(raw || '{}');
      log('info', `统一认证登录：${body.username || '(空)'}`);
      if (!body.username || !body.password) return json(res, 400, { ok: false, why: '学号和密码都要填' });
      const r = await casLogin(body.username, body.password, (m) => log('step', redact(m)));
      if (!r.token) {
        log('error', '登录失败：' + (r.why || '未知'));
        return json(res, 200, { ok: false, why: r.why || '登录失败', diag: r.diag || [] });
      }
      cred = {
        token: r.token,
        consoleToken: r.consoleToken,
        cookie: r.cookie,
        appCode: r.appCode,
        user: r.user,
        at: Date.now(),
      };
      CONVS.clear();
      await saveCreds();
      log('info', `登录成功：${r.user.name}（Web 票 ${r.token.length} 字，应用 ${r.appCode}）`);
      return json(res, 200, { ok: true, user: r.user, appCode: r.appCode });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      cred = null;
      CONVS.clear();
      await fsp.rm(CREDS_FILE, { force: true }).catch(() => {});
      log('info', '已退出（内存票与 .creds.json 都清了）');
      return json(res, 200, { ok: true });
    }

    // ---- OpenAI 兼容
    if (p === '/v1/models') {
      return json(res, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'haut', context_window: 32000, context_length: 32000, max_output_tokens: 2048, compat: COMPAT }] });
    }
    // 有些客户端会先 GET /v1/models/<id> 探模型；回了它就不用等超时再试
    if (p.startsWith('/v1/models/') && req.method === 'GET') {
      const want = decodeURIComponent(p.slice('/v1/models/'.length));
      if (want !== MODEL_ID) {
        return json(res, 404, { error: { message: 'model not found: ' + want, type: 'invalid_request_error' } });
      }
      return json(res, 200, { id: MODEL_ID, object: 'model', owned_by: 'haut', context_window: 32000, context_length: 32000, max_output_tokens: 2048, compat: COMPAT });
    }
// Responses 的 input 数组 → chat 的 messages（文本 / 图片 / 文件 / 工具来回）
// 不认识的部分一个都不编：直接 400 说清是什么没支持。
function responsesInputToMessages(inp, instructions) {
  const msgs = [];
  const sys = typeof instructions === 'string' ? instructions.trim() : '';
  if (sys) msgs.push({ role: 'system', content: sys });
  const push = (m) => {
    const last = msgs[msgs.length - 1];
    if (m.role === 'assistant' && m.tool_calls && last && last.role === 'assistant' && last.tool_calls) {
      last.tool_calls = last.tool_calls.concat(m.tool_calls);
      return;
    }
    msgs.push(m);
  };
  const partsOf = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const out = [];
    for (const c of content) {
      if (typeof c === 'string') { out.push({ type: 'text', text: c }); continue; }
      const t = String((c && c.type) || '');
      if (t === 'input_text' || t === 'text' || t === 'output_text') {
        const txt = String((c && (c.text != null ? c.text : c.content)) || '');
        if (txt) out.push({ type: 'text', text: txt });
      } else if (t === 'input_image' || t === 'image_url') {
        const u = typeof c.image_url === 'string' ? c.image_url : ((c.image_url && c.image_url.url) || c.url || '');
        if (u) out.push({ type: 'image_url', image_url: { url: u } });
      } else if (t === 'input_file') {
        out.push({ type: 'file', file: { filename: (c && c.filename) || 'file', file_data: (c && (c.file_data || c.file_url)) || '' } });
      }
    }
    return out.length ? out : '';
  };
  if (typeof inp === 'string') { msgs.push({ role: 'user', content: inp }); return msgs; }
  if (!Array.isArray(inp)) return msgs;
  for (const item of inp) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'function_call') {
      push({ role: 'assistant', content: '', tool_calls: [{ id: item.call_id || item.id || 'call_x', type: 'function', function: { name: item.name || '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) } }] });
      continue;
    }
    if (item.type === 'function_call_output') {
      push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output == null ? '' : item.output) });
      continue;
    }
    const role = item.role === 'developer' ? 'system' : (item.role || 'user');
    const content = partsOf(item.content);
    if (typeof content === 'string' ? content : content.length) push({ role, content });
    else if (item.content == null && item.text) push({ role, content: String(item.text) });
  }
  return msgs;
}

    // 新版 Responses API：只做最小可用的一层（文本 + 工具垫片复用 chat），不装成 OpenAI 全集
    if (p === '/v1/responses' && req.method === 'POST') {
      if (PROXY_KEY && (req.headers.authorization || '') !== 'Bearer ' + PROXY_KEY) {
        return json(res, 401, { error: { message: 'bad proxy key', type: 'invalid_request_error' } });
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let b = {};
      try {
        b = JSON.parse(raw || '{}');
      } catch (e) {
        return json(res, 400, { error: { message: '请求体不是 JSON：' + e.message, type: 'invalid_request_error' } });
      }
      // 先用图片/文件里「只有 file_id」的那类挡下来：桥没有 OpenAI 的文件库，硬发就是撒谎
      const fileIdOnly = (Array.isArray(b.input) ? b.input : []).some(
        (it) => Array.isArray(it && it.content) && it.content.some((c) => c && (c.type === 'input_image' || c.type === 'input_file') && c.file_id && !(c.image_url || c.file_data || c.file_url)),
      );
      if (fileIdOnly) {
        return json(res, 400, { error: { message: 'input_image / input_file 的 file_id 不支持：桥里没有 OpenAI 的文件库，请改成 data URL 或 http 图片地址 / 直接给 file_data', type: 'invalid_request_error', param: 'input' } });
      }
      const msgs = responsesInputToMessages(b.input, b.instructions);
      if (!msgs.length) {
        return json(res, 400, { error: { message: 'input 是空的：给字符串或 [{role, content}]', type: 'invalid_request_error', param: 'input' } });
      }
      const chatBody = {
        model: b.model || MODEL_ID,
        messages: msgs,
        stream: false,
        tools: b.tools,
        tool_choice: b.tool_choice,
        max_tokens: b.max_output_tokens || b.max_tokens,
        temperature: b.temperature,
        user: b.user,
        stop: b.stop,
      };
      // 流式：把 chat 的 SSE 翻成 Responses 的事件流（delta/done/completed 一套都有）
      if (b.stream) {
        const ac = new AbortController();
        res.once('close', () => { try { ac.abort(); } catch {} });
        const inner = Object.assign({}, chatBody, { stream: true, stream_options: { include_usage: true } });
        let up;
        try {
          up = await fetch('http://127.0.0.1:' + PORT + '/v1/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inner), signal: ac.signal,
          });
        } catch (e) {
          return json(res, 502, { error: { message: 'responses 流式转发失败：' + e.message, type: 'upstream_error' } });
        }
        if (!up.ok) {
          const t = await up.text().catch(() => '');
          return json(res, up.status, { error: { message: 'responses 流式被拒：' + t.slice(0, 200), type: 'upstream_error' } });
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const rid2 = 'resp_' + Math.random().toString(36).slice(2, 12);
        const itemId = 'msg_' + Math.random().toString(36).slice(2, 10);
        const model2 = chatBody.model || MODEL_ID;
        const createdAt = Math.floor(Date.now() / 1000);
        const baseResp = () => ({ id: rid2, object: 'response', created_at: createdAt, model: model2, status: 'in_progress', output: [] });
        const ev = (type, extra) => res.write('event: ' + type + '\ndata: ' + JSON.stringify(Object.assign({ type }, extra)) + '\n\n');
        ev('response.created', { response: baseResp() });
        ev('response.in_progress', { response: baseResp() });
        let text = '';
        let opened = false;
        let nextIndex = 0;
        let msgIndex = -1;
        let reasoning = null; // {id, index, text}
        const openReasoning = () => {
          if (reasoning) return reasoning;
          const idx = nextIndex++;
          reasoning = { id: 'rs_' + Math.random().toString(36).slice(2, 10), index: idx, text: '' };
          ev('response.output_item.added', { output_index: idx, item: { id: reasoning.id, type: 'reasoning', status: 'in_progress', summary: [] } });
          ev('response.reasoning_summary_part.added', { item_id: reasoning.id, output_index: idx, summary_index: 0, part: { type: 'summary_text', text: '' } });
          return reasoning;
        };
        const openText = () => {
          if (opened) return;
          opened = true;
          msgIndex = nextIndex++;
          ev('response.output_item.added', { output_index: msgIndex, item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
          ev('response.content_part.added', { item_id: itemId, output_index: msgIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
        };
        const toolItems = new Map(); // index -> {id, name, args, output_index}
        let usage2 = null;
        let buf2 = '';
        for await (const chunk of up.body) {
          buf2 += Buffer.from(chunk).toString('utf8');
          let nl;
          while ((nl = buf2.indexOf('\n\n')) >= 0) {
            const block = buf2.slice(0, nl);
            buf2 = buf2.slice(nl + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const rawLine = line.slice(5).trim();
              if (!rawLine || rawLine === '[DONE]') continue;
              let o;
              try { o = JSON.parse(rawLine); } catch { continue; }
              if (o.usage) usage2 = o.usage;
              const ch2 = o.choices?.[0];
              if (!ch2) continue;
              const d = ch2.delta || {};
              // 推理摘要：桥本来就把上游的 agent_thought 翻成 reasoning_content，这里再翻成 Responses 的 summary 事件
              if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
                const r = openReasoning();
                r.text += d.reasoning_content;
                ev('response.reasoning_summary_text.delta', { item_id: r.id, output_index: r.index, summary_index: 0, delta: d.reasoning_content });
              }
              if (typeof d.content === 'string' && d.content) {
                openText();
                text += d.content;
                ev('response.output_text.delta', { item_id: itemId, output_index: msgIndex, content_index: 0, delta: d.content });
              }
              if (Array.isArray(d.tool_calls)) {
                for (const tc of d.tool_calls) {
                  const idx = Number(tc.index) || 0;
                  if (!toolItems.has(idx)) {
                    const out = nextIndex++;
                    toolItems.set(idx, { id: tc.id || 'call_' + Math.random().toString(36).slice(2, 8), name: tc.function?.name || '', args: '', output_index: out });
                    ev('response.output_item.added', { output_index: out, item: { id: toolItems.get(idx).id, type: 'function_call', status: 'in_progress', name: toolItems.get(idx).name, arguments: '', call_id: toolItems.get(idx).id } });
                  }
                  const it = toolItems.get(idx);
                  if (tc.function?.name && !it.name) it.name = tc.function.name;
                  if (tc.function?.arguments) {
                    it.args += tc.function.arguments;
                    ev('response.function_call_arguments.delta', { item_id: it.id, output_index: it.output_index, delta: tc.function.arguments });
                  }
                }
              }
            }
          }
        }
        const out = [];
        const placed = [];
        if (reasoning) {
          ev('response.reasoning_summary_text.done', { item_id: reasoning.id, output_index: reasoning.index, summary_index: 0, text: reasoning.text });
          ev('response.reasoning_summary_part.done', { item_id: reasoning.id, output_index: reasoning.index, summary_index: 0, part: { type: 'summary_text', text: reasoning.text } });
          const rItem = { id: reasoning.id, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoning.text }] };
          ev('response.output_item.done', { output_index: reasoning.index, item: rItem });
          placed.push({ index: reasoning.index, item: rItem });
        }
        if (opened) {
          ev('response.output_text.done', { item_id: itemId, output_index: msgIndex, content_index: 0, text });
          ev('response.content_part.done', { item_id: itemId, output_index: msgIndex, content_index: 0, part: { type: 'output_text', text, annotations: [] } });
          const msgItem = { id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
          ev('response.output_item.done', { output_index: msgIndex, item: msgItem });
          placed.push({ index: msgIndex, item: msgItem });
        }
        for (const it of toolItems.values()) {
          ev('response.function_call_arguments.done', { item_id: it.id, output_index: it.output_index, arguments: it.args });
          const fnItem = { id: it.id, type: 'function_call', status: 'completed', name: it.name, arguments: it.args, call_id: it.id };
          ev('response.output_item.done', { output_index: it.output_index, item: fnItem });
          placed.push({ index: it.output_index, item: fnItem });
        }
        placed.sort((a, b) => a.index - b.index).forEach((x) => out.push(x.item));
        const finalResp = {
          id: rid2, object: 'response', created_at: createdAt, model: model2,
          status: 'completed',
          output: out,
          output_text: text,
          usage: {
            input_tokens: usage2?.prompt_tokens || 0,
            output_tokens: usage2?.completion_tokens || 0,
            total_tokens: usage2?.total_tokens || 0,
          },
        };
        ev('response.completed', { response: finalResp });
        res.end();
        return;
      }

      const self = await fetch('http://127.0.0.1:' + PORT + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chatBody),
      });
      const j = await self.json().catch(() => null);
      if (!self.ok || !j) {
        return json(res, self.status || 502, { error: { message: 'responses 转发失败', type: 'upstream_error' } });
      }
      const ch = j.choices?.[0] || {};
      const text = ch.message?.content || '';
      const rid = 'resp_' + Math.random().toString(36).slice(2, 12);
      const payload = {
        id: rid,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: j.model || MODEL_ID,
        output: [
          {
            id: 'msg_' + Math.random().toString(36).slice(2, 10),
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        ],
        output_text: text,
        usage: {
          input_tokens: j.usage?.prompt_tokens || 0,
          output_tokens: j.usage?.completion_tokens || 0,
          total_tokens: j.usage?.total_tokens || 0,
        },
        // 工具调用原样带出来：客户端自己决定怎么用
        ...(ch.message?.tool_calls ? { tool_calls: ch.message.tool_calls } : {}),
      };
      return json(res, 200, payload);
    }
    if (p === '/v1/completions' && req.method === 'POST') {
      if (PROXY_KEY && (req.headers.authorization || '') !== 'Bearer ' + PROXY_KEY) {
        return json(res, 401, { error: { message: 'bad proxy key', type: 'invalid_request_error' } });
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let b = {};
      try {
        b = JSON.parse(raw || '{}');
      } catch (e) {
        return json(res, 400, { error: { message: '请求体不是 JSON：' + e.message, type: 'invalid_request_error' } });
      }
      const prompt = Array.isArray(b.prompt) ? b.prompt.join('\n') : String(b.prompt || '');
      const asChat = Object.assign({}, b, {
        messages: [{ role: 'user', content: prompt }],
        stream: false,
      });
      delete asChat.prompt;
      // 直接回打自己：/v1/chat/completions 的整套逻辑（工具垫片、图片、缓存）只该有一份
      const self = await fetch('http://127.0.0.1:' + PORT + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(asChat),
      });
      if (!self.ok) {
        const t = await self.text().catch(() => '');
        return json(res, self.status, { error: { message: 'completions 转发失败：' + t.slice(0, 200), type: 'upstream_error' } });
      }
      const fake = await self.json().catch(() => null);
      const text = fake?.choices?.[0]?.message?.content || '';
      return json(res, 200, {
        id: 'cmpl-' + Math.random().toString(36).slice(2, 8),
        object: 'text_completion',
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        system_fingerprint: FP,
        choices: [{ index: 0, text, finish_reason: fake?.choices?.[0]?.finish_reason || 'stop' }],
        usage: fake?.usage || null,
      });
    }
    if (p === '/v1/chat/completions' && req.method === 'POST') {
      if (PROXY_KEY && (req.headers.authorization || '') !== 'Bearer ' + PROXY_KEY) {
        return json(res, 401, { error: { message: 'bad proxy key', type: 'invalid_request_error' } });
      }
      return await handleChat(req, res);
    }

    // 这几类学校那边根本没有对应能力：明确 501 + 原因，不冒充 404
    const NO_CAP = {
      '/v1/embeddings': '学校上游没有 embedding 模型：桥不自己算向量，也不拿 chat 模型硬凑',
      '/v1/audio/speech': '学校上游没有 TTS 接口：要对声音得走别的服务',
      '/v1/audio/transcriptions': '学校上游没有 ASR 接口：这是文字对话的桥',
      '/v1/audio/translations': '学校上游没有 ASR 接口：这是文字对话的桥',
      '/v1/images/generations': '学校上游没有文生图：桥只把图往上游送（Vision），不生成图',
      '/v1/images/edits': '学校上游没有图生图：桥只把图往上游送（Vision），不生成图',
    };
    if (NO_CAP[p]) {
      return json(res, 501, { error: { message: NO_CAP[p], type: 'unsupported_endpoint', param: null } });
    }
    if (p === '/health') return json(res, 200, { ok: true, loggedIn: !!cred, base: CFG.base });
    if (p === '/favicon.ico') return json(res, 404, {});

    return await serveStatic(res, p);
  } catch (e) {
    log('error', '请求处理异常：' + e.message);
    try {
      json(res, 500, { error: { message: e.message } });
    } catch {}
  }
});

await loadCreds();
// 自检用：不登录也能验代理（只给 selftest 用，正常启动不设这个环境变量）
if (ENV.HAUT_FAKE_TOKEN) {
  cred = { token: ENV.HAUT_FAKE_TOKEN, consoleToken: ENV.HAUT_FAKE_TOKEN, appCode: 'app-test', user: { name: 'selftest' }, at: Date.now() };
  log('warn', 'HAUT_FAKE_TOKEN 已设置：用的是假票（仅自检）');
}
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log('error', `端口 ${PORT} 已经被占用了：可能桥已经在跑（先开 http://127.0.0.1:${PORT}/ 看看），`);
    log('error', '要么关掉那一个，要么用 start.bat restart 让它接手。这次不启动，退出码 2。');
    process.exit(2);
  }
  log('error', 'HTTP 服务出错：' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  log('info', `控制台 http://127.0.0.1:${PORT}/`);
  log('info', `OpenAI 兼容 http://${HOST}:${PORT}/v1  （模型 ${MODEL_ID}${PROXY_KEY ? '，需要 Bearer' : '，不校验 key'}）`);
  log('info', `上游 ${CFG.base}${CFG.chatPath}`);
  if (!cred) log('warn', '还没有票：打开控制台用统一认证登录一次');
});
