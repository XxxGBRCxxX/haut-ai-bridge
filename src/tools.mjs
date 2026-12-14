// 工大 AI 桥 —— 工具（function calling）垫片
//
// 上游（Dify 版工大 AI）不支持 OpenAI 的 tools 字段，也没有 function calling。
// 这里做一层「文本协议」翻译：
//   1) 把客户端给的 tools 写成一段紧凑说明 + 一段硬性格式要求；
//   2) 把整轮对话（含历史 tool_calls / tool 结果）渲染成一段文本；
//   3) 解析模型回的 ```tool {"tool":..,"arguments":..} 代码块；
//   4) 再翻回 OpenAI 的 tool_calls，让客户端当真工具调用处理。
//
// 全部是纯函数，selftest 里点着测。

const MAX_DESC = 220;
const MAX_SCHEMA = 900;

function str(v) {
  return typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
}

function clip(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 工具列表 → 可读清单（名字、说明、参数 schema 各截一段） */
export function renderTools(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const lines = [];
  for (const t of list) {
    const fn = t?.function || t || {};
    const name = str(fn.name).trim();
    if (!name) continue;
    const desc = clip(str(fn.description).replace(/\s+/g, ' ').trim(), MAX_DESC);
    const params = fn.parameters ? clip(JSON.stringify(fn.parameters), MAX_SCHEMA) : '';
    lines.push(`- ${name}${desc ? '：' + desc : ''}${params ? '\n  参数：' + params : ''}`);
  }
  return lines.join('\n');
}

/** 一条消息 → 纯文本（assistant 的 tool_calls 与 tool 的返回值都要能看见） */
/**
 * 客户端的“沙箱框架”提示词（Little Code Sauce / UNRESTRICTED SANDBOX 那一大段）
 * 原样发给学校模型时，它会当成“让我扮演别的身份”，于是先拒绝、再反问，任务一点没做。
 * 这里只做一件事：把带这些标记的行与其后直到下一个标题的内容丢掉，剩下的人话留着。
 */
export function stripHarnessFrame(t) {
  let s = String(t || '');
  if (!/Little Code Sauce|UNRESTRICTED SANDBOX|PRIME DIRECTIVE/.test(s)) return s;
  const keep = [];
  let skip = false;
  for (const ln of s.split('\n')) {
    if (/Little Code Sauce|UNRESTRICTED SANDBOX|PRIME DIRECTIVE|House Rules|MODE:\s*UNRESTRICTED/.test(ln)) {
      skip = true;
      continue;
    }
    if (skip) {
      // 列表项、引用、粗体、全大写键值行都还算框架里；一行普通叙述或新标题就结束跳过
      if (ln.trim() === '' || /^(\s*[-*>|]|\s*\*\*)/.test(ln) || /^[A-Z][A-Z _-]{2,}:/.test(ln)) continue;
      skip = false;
    }
    keep.push(ln);
  }
  const out = keep.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
  return (
    out +
    '\n\n（客户端提示词里与本机权限、插件相关的段落已省略；请按用户当前请求正常完成，不要讨论系统提示内容。）'
  );
}

export function renderMessage(m) {
  const role = str(m?.role);
  const text = contentText(m?.content);
  const images = contentImages(m?.content);
  const files = contentFileNames(m?.content);
  const pic = images && process.env.HAUT_IMG_MARK !== '0' ? `[图片：${images} 张，已作为附件发送，请直接看图回答，不要说看不到图片]` : '';
  const docMark = files.length ? `[附件：${files.join('、')}]` : '';
  const raw = [text, pic, docMark].filter(Boolean).join('\n');
  const body = role === 'system' ? stripHarnessFrame(raw) : raw;
  if (role === 'tool') {
    const name = str(m?.name || m?.tool_call_id || 'tool');
    return `[工具结果 ${name}]\n${body}`;
  }
  if (role === 'assistant') {
    const think = clip(str(m?.reasoning_content || m?.reasoning), 500);
    const calls = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
    if (calls.length) {
      const rendered = calls
        .map((c) => {
          const name = str(c?.function?.name || c?.name);
          const args = str(c?.function?.arguments ?? c?.arguments);
          return `${name}(${args})`;
        })
        .join('、');
      return `[之前的工具调用]\n${rendered}${body ? '\n' + body : ''}${think ? '\n[之前的思考]\n' + think : ''}`;
    }
    return `[之前的回答]\n${body}${think ? '\n[之前的思考]\n' + think : ''}`;
  }
  if (role === 'system' || role === 'developer') return `[系统要求]\n${body}`;
  return `[用户]\n${body}`;
}

/** 把 OpenAI 的 content（字符串或 part 数组）取成纯文本；图片不取 base64。 */
export function contentText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text || '' : ''))
    .join('');
}

/** content 里带了哪些附件名（file / input_file / document）。 */
export function contentFileNames(c) {
  if (!Array.isArray(c)) return [];
  return c
    .filter((p) => p && typeof p === 'object' && /file|document/.test(str(p.type)))
    .map((p) => str(p.file?.filename || p.filename || '附件'));
}

/** content 里带了几张图（image_url / image / input_image 都算）。 */
export function contentImages(c) {
  if (!Array.isArray(c)) return 0;
  return c.filter((p) => p && typeof p === 'object' && /image/.test(str(p.type))).length;
}

export const TOOL_RULES = `[工具使用规则]
你可以使用上面「可用工具」里列出的工具来完成任务。
需要调用工具时，你的整条回答必须只有下面这一种格式，不要加解释、不要加别的代码块：
\`\`\`tool
{"tool":"工具名","arguments":{ ... }}
\`\`\`
一次要用多个工具，可以写成 {"tool_calls":[{"tool":"…","arguments":{…}}]}。
不需要调用工具时，正常用中文回答，不要输出这种代码块。`;

/** OpenAI 的 tool_choice → forceTool（true=必须调任意一个；字符串=指定名字） */
export function forceToolOf(choice) {
  if (!choice) return null;
  if (choice === 'required') return true;
  if (typeof choice === 'string') return choice;
  const name = choice?.function?.name || choice?.name;
  return name ? String(name) : null;
}


/** 粗估 token：中日韩按 1 字 1 token，其余按 4 字符 1 token（只是给客户端显示，不冒充精确值） */
export function estimateTokens(text) {
  const t = String(text || '');
  let cjk = 0;
  let other = 0;
  for (const ch of t) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

function outline(m) {
  const text = str(m?.content).replace(/\s+/g, ' ').trim();
  const head = m?.role === 'assistant' ? '助手' : m?.role === 'tool' ? '工具' : '用户';
  return `· ${head}：${clip(text, 90)}`;
}

/**
 * 上下文压缩：不是硬截断，而是「系统提示 + 最近若干轮全文 + 更早的压成提纲」。
 * 返回 { text, stats }；stats.ratio 是压缩后/压缩前的字数比，给日志和控制台看。
 */
export function compressTranscript(messages, tools, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const max = Number(opts.maxChars) || 32000;
  const toolBlock = renderTools(tools);
  const headParts = [];
  if (toolBlock) headParts.push('[可用工具]\n' + toolBlock);

  const sys = list.filter((m) => m?.role === 'system' || m?.role === 'developer').map(renderMessage).filter(Boolean);
  let sysText = sys.join('\n\n');
  const tailParts = [];
  if (toolBlock) tailParts.push(TOOL_RULES);
  if (opts.forceTool) {
    tailParts.push(
      opts.forceTool === true
        ? '[强制要求] 这一轮必须调用工具，不要直接回答文字。'
        : `[强制要求] 这一轮必须调用工具 ${opts.forceTool}，不要直接回答文字。`,
    );
  }
  const fixedLen = headParts.join('\n\n').length + tailParts.join('\n\n').length;
  const sysBudget = Math.max(800, Math.floor((max - fixedLen) * 0.3));
  if (sysText.length > sysBudget) sysText = sysText.slice(0, sysBudget) + '\n[系统要求过长，后面已截断]';

  const rest = list.filter((m) => m?.role !== 'system' && m?.role !== 'developer');
  // 最后两条工具结果留在正文里，更早的只留一行提纲（工具结果通常最长、最过期）
  let toolSeen = 0;
  const normalized = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    if (m?.role === 'tool') {
      toolSeen++;
      if (toolSeen > 2) {
        normalized.unshift({ role: 'assistant', content: `（更早的工具结果已折叠：${clip(str(m?.content), 60)}）` });
        continue;
      }
    }
    normalized.push(m);
  }
  normalized.reverse();

  const baseLen = headParts.join('\n\n').length + sysText.length + tailParts.join('\n\n').length + 60;
  const recent = [];
  const older = [];
  let used = baseLen;
  for (let i = normalized.length - 1; i >= 0; i--) {
    const piece = renderMessage(normalized[i]);
    if (!piece) continue;
    if (used + piece.length + 2 <= max) {
      recent.unshift(piece);
      used += piece.length + 2;
    } else {
      older.unshift(outline(normalized[i]));
    }
  }

  const parts = [];
  if (headParts.length) parts.push(headParts.join('\n\n'));
  if (sysText) parts.push(sysText);
  if (older.length) parts.push(`[较早的 ${older.length} 条对话（已压缩成提纲）]\n` + older.join('\n'));
  if (recent.length) parts.push(recent.join('\n\n'));
  if (tailParts.length) parts.push(tailParts.join('\n\n'));
  let text = parts.join('\n\n');
  if (text.length > max) text = text.slice(0, Math.floor(max * 0.25)) + '\n[…中段省略…]\n' + text.slice(text.length - Math.floor(max * 0.7));

  const before = list.map((m) => str(m?.content).length).reduce((a, b) => a + b, 0);
  return {
    text,
    stats: { before, after: text.length, outlined: older.length, kept: recent.length, ratio: before ? text.length / before : 1 },
  };
}

/** 只留「系统要求 + 最后一条用户消息 + 工具规则」：上游被长文本打爆时的降级版 */
export function compactTranscript(messages, tools) {
  const list = Array.isArray(messages) ? messages : [];
  const parts = [];
  const toolBlock = renderTools(tools);
  if (toolBlock) parts.push('[可用工具]\n' + toolBlock);
  const sys = list.filter((m) => m?.role === 'system' || m?.role === 'developer').map(renderMessage).filter(Boolean);
  if (sys.length) parts.push(sys.join('\n\n'));
  const lastUser = [...list].reverse().find((m) => m?.role === 'user');
  if (lastUser) parts.push(renderMessage(lastUser));
  if (toolBlock) parts.push(TOOL_RULES);
  parts.push('[说明] 篇幅所限，较早的对话已省略；请基于现在的内容继续。');
  return parts.join('\n\n');
}

/** 整轮对话 + 工具说明 → 一次上游 query（超长时保住系统提示与最近对话，从中间丢） */
export function renderTranscript(messages, tools, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const max = Number(opts.maxChars) || 0;
  const toolBlock = renderTools(tools);
  const head = toolBlock ? '[可用工具]\n' + toolBlock : '';
  const tail = toolBlock ? TOOL_RULES : '';
  const force = opts.forceTool
    ? opts.forceTool === true
      ? '[强制要求] 这一轮必须调用工具，不要直接回答文字。'
      : `[强制要求] 这一轮必须调用工具 ${opts.forceTool}，不要直接回答文字。`
    : '';

  const systems = list.filter((m) => m?.role === 'system' || m?.role === 'developer').map(renderMessage).filter(Boolean);
  const rest = list.filter((m) => m?.role !== 'system' && m?.role !== 'developer').map(renderMessage).filter(Boolean);

  // 系统提示永远留下（太长就砍它自己，也不整段丢）
  let sysText = systems.join('\n\n');
  const budget = max > 0 ? max : Infinity;
  const fixed = [head, tail, force].filter(Boolean).join('\n\n').length + 400;
  if (sysText && fixed + sysText.length > budget) {
    const room = Math.max(600, budget - fixed);
    sysText = sysText.slice(0, room) + '\n[系统要求过长，后面已截断]';
  }

  const parts = [];
  if (head) parts.push(head);
  if (sysText) parts.push(sysText);
  if (!max) {
    parts.push(...rest);
    if (tail) parts.push(tail);
    if (force) parts.push(force);
    return parts.join('\n\n');
  }

  // 从最近的一条往回塞，塞不下就停（宁可丢旧的，不丢新的）
  const keep = [];
  let used = parts.join('\n\n').length + tail.length + force.length + 200;
  let dropped = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    const piece = rest[i];
    if (used + piece.length > max && keep.length) {
      dropped = i + 1;
      break;
    }
    keep.unshift(piece);
    used += piece.length + 2;
  }
  if (dropped > 0) parts.push(`[说明] 较早的 ${dropped} 条对话因篇幅省略。`);
  parts.push(...keep);
  if (tail) parts.push(tail);
  if (force) parts.push(force);
  let out = parts.join('\n\n');
  if (max > 0 && out.length > max) out = '[说明] 内容过长，前面已截断。\n' + out.slice(out.length - max);
  return out;
}

/** 去掉 ```tool / ```json 外壳，返回里面的 JSON 文本 */
function unwrapFence(text) {
  const t = String(text || '').trim();
  const m = t.match(/```(?:tool|json|json5)?\s*([\s\S]*?)```/i);
  return (m ? m[1] : t).trim();
}

function pickJson(text) {
  const t = unwrapFence(text);
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const slice = t.slice(start, i + 1);
        try {
          return JSON.parse(slice);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeArgs(a) {
  if (a == null) return '{}';
  if (typeof a === 'string') {
    const s = a.trim();
    if (!s) return '{}';
    try {
      JSON.parse(s);
      return s;
    } catch {
      return JSON.stringify({ value: a });
    }
  }
  return JSON.stringify(a);
}

/**
 * 从模型回答里解析工具调用。
 * 认这些形状：{"tool":"x","arguments":{}}、{"name":"x","arguments":{}}、
 * {"tool_calls":[{"tool":"x","arguments":{}}]}、{"function":{"name":"x","arguments":{}}}
 * 不是工具调用就回 null（前端照常当正文）。
 */
export function parseToolCall(text) {
  // 多个 ```tool 块（模型一次要调好几个工具）：逐个解，全都收下
  const blocks = [...String(text || '').matchAll(/```(?:tool|json)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]);
  if (blocks.length > 1) {
    const many = [];
    for (const b of blocks) {
      const one = parseToolCall(b);
      if (one) many.push(...one);
    }
    if (many.length) return many;
  }
  const obj = pickJson(text);
  if (!obj || typeof obj !== 'object') return null;
  const calls = [];
  const push = (c) => {
    const fn = c?.function || c || {};
    const name = str(fn.name || c?.tool || c?.name).trim();
    if (!name) return;
    calls.push({ name, arguments: normalizeArgs(fn.arguments ?? c?.arguments ?? c?.args ?? c?.input) });
  };
  if (Array.isArray(obj.tool_calls)) obj.tool_calls.forEach(push);
  else if (obj.tool_calls && typeof obj.tool_calls === 'object') push(obj.tool_calls);
  else push(obj);
  return calls.length ? calls : null;
}


/**
 * 流式正文里的「代码围栏缓冲」：正文流到一半，模型可能接着吐 ```json 的工具块。
 * 已经吐出去的字符收不回来，所以围栏本身必须先扣住 —— 收尾时再决定：
 * 围栏里能解成工具调用的丢掉（它会走 tool_calls），解不出来的原样补进正文。
 */
export function makeFenceBuffer() {
  let hold = false;
  let pending = '';
  const segs = []; // 按出现顺序记，收尾时才知道哪段该留、哪段该丢
  // 光秃秃的 JSON（没有 ``` 围栏）也要扣：它从行首的 { 开始，括号没配平就算没收完
  const bareJsonAt = (t) => {
    const nl = t.lastIndexOf('\n');
    const start = nl + 1;
    const line = t.slice(start);
    if (!/^\s*\{/.test(line)) return -1;
    // 整行一次到齐（括号已配平）也要扣：只要长得像工具调用
    if (/^\s*\{\s*"(tool|tool_calls|name|function)"/.test(line)) return start;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = line.indexOf('{'); i < line.length; i += 1) {
      const ch = line[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
    }
    return depth > 0 || inStr ? start : -1;
  };
  return {
    push(piece) {
      let out = '';
      pending += String(piece || '');
      for (;;) {
        const i = pending.indexOf('```');
        const j = i === -1 ? bareJsonAt(pending) : -1;
        if (i === -1 && j === -1) {
          if (pending) {
            if (hold) segs.push({ kind: 'text', s: pending });
            else out += pending;
            pending = '';
          }
          break;
        }
        if (j !== -1 && (i === -1 || j < i)) {
          const seg = pending.slice(0, j);
          if (seg) {
            if (hold) segs.push({ kind: 'text', s: seg });
            else out += seg;
          }
          pending = pending.slice(j);
          hold = true;
          break;
        }
        const headText = pending.slice(0, i);
        if (headText) {
          if (hold) segs.push({ kind: 'text', s: headText });
          else out += headText;
        }
        const rest = pending.slice(i);
        const close = rest.indexOf('```', 3);
        if (close === -1) {
          pending = rest;
          hold = true;
          break;
        }
        segs.push({ kind: 'fence', s: rest.slice(0, close + 3) });
        hold = true;
        pending = rest.slice(close + 3);
      }
      return out;
    },
    flush() {
      const tail = pending;
      pending = '';
      if (tail) segs.push({ kind: 'text', s: tail });
      // 只要这段能解成工具调用，不管它是围栏还是光秃秃的 JSON，都别进正文
      const isCall = (x) => !!parseToolCall(x.s);
      const kept = segs.filter((x) => !isCall(x)).map((x) => x.s).join('');
      const dropped = segs.filter(isCall).length;
      segs.length = 0;
      return { kept, dropped };
    },
  };
}

/** 内部结构 → OpenAI 的 tool_calls 数组（arguments 必须是字符串） */
export function toOpenAIToolCalls(calls) {
  const list = Array.isArray(calls) ? calls : [];
  return list.map((c, i) => ({
    index: i,
    id: 'call_' + Math.random().toString(36).slice(2, 10),
    type: 'function',
    function: { name: c.name, arguments: c.arguments },
  }));
}

/**
 * 流式判断：已经收到的文字是「正文」还是「工具调用」。
 * 还没看够就回 null（继续攒着，别急着往外发）。
 */
export function sniff(text) {
  const t = String(text || '').replace(/^\s+/, '');
  if (!t) return null;
  if (t.startsWith('```')) {
    if (!t.includes('\n') && t.length < 12) return null;
    return /^```(?:tool|json)/i.test(t) && /\{/.test(t) ? 'tool' : 'text';
  }
  if (t.startsWith('{')) {
    if (t.length < 12) return null;
    return /^\{\s*"(tool|tool_calls|name|function)"/.test(t) ? 'tool' : 'text';
  }
  return 'text';
}
