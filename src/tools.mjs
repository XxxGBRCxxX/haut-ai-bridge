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
export function renderMessage(m) {
  const role = str(m?.role);
  const text = str(m?.content);
  if (role === 'tool') {
    const name = str(m?.name || m?.tool_call_id || 'tool');
    return `[工具结果 ${name}]\n${text}`;
  }
  if (role === 'assistant') {
    const calls = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
    if (calls.length) {
      const rendered = calls
        .map((c) => {
          const name = str(c?.function?.name || c?.name);
          const args = str(c?.function?.arguments ?? c?.arguments);
          return `${name}(${args})`;
        })
        .join('、');
      return `[之前的工具调用]\n${rendered}${text ? '\n' + text : ''}`;
    }
    return `[之前的回答]\n${text}`;
  }
  if (role === 'system') return `[系统要求]\n${text}`;
  return `[用户]\n${text}`;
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

/** 整轮对话 + 工具说明 → 一次上游 query */
export function renderTranscript(messages, tools, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const parts = [];
  const toolBlock = renderTools(tools);
  if (toolBlock) parts.push('[可用工具]\n' + toolBlock);
  for (const m of list) {
    const t = renderMessage(m);
    if (!t.trim()) continue;
    parts.push(t);
  }
  if (toolBlock) parts.push(TOOL_RULES);
  // tool_choice=required/{function:{name}}：DSH 的「本轮必须调工具」要真传下去，
  // 否则模型老老实实答一段文字，客户端那边就报「没有工具调用」
  const force = opts.forceTool;
  if (force) {
    parts.push(
      force === true
        ? '[强制要求] 这一轮必须调用工具，不要直接回答文字。'
        : `[强制要求] 这一轮必须调用工具 ${force}，不要直接回答文字。`,
    );
  }
  return parts.join('\n\n');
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
