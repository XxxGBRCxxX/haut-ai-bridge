/**
 * 本地缓存（纯逻辑，零依赖）
 *
 * 说清楚它是什么、不是什么：
 * - 这里缓存的是「一模一样的请求 → 上次的回答」，不是上游模型的 KV。
 *   学校那套 chat-messages 是黑盒，KV 命中率我们拿不到，也不冒充。
 * - 真正省掉重发的那部分叫「前缀复用」：会话已经有 conversation_id 时，只发新的一句，
 *   历史留在上游会话里；这条由 server 的 prefixStats 记账，和本文件无关。
 *
 * 因此：cache 只负责「完全相同的问法」直接命中；prefix 只负责「发了多少、省了多少」的账。
 */

/** 稳定的键：字段顺序固定，温度保留 1 位，工具按名字排序后参与。 */
export function cacheKey({ model, messages, tools, temperature }) {
  const norm = (list) =>
    (Array.isArray(list) ? list : []).map((m) => [m?.role || '', typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')]);
  const toolNames = (Array.isArray(tools) ? tools : [])
    .map((t) => t?.function?.name || '')
    .filter(Boolean)
    .sort();
  return JSON.stringify([model || '', Number(temperature || 0).toFixed(1), toolNames, norm(messages)]);
}

/** FNV-1a 32 位，够做本地键（不做安全用途）。 */
export function hashKey(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0') + '-' + s.length.toString(36);
}

/** 会话前缀复用：算出这次真正新发出去多少字、命中（省掉）多少字。 */
export function prefixStats(prevQuery, nextQuery) {
  const prev = String(prevQuery || '');
  const next = String(nextQuery || '');
  if (!prev || !next) return { matched: 0, fresh: next.length, ratio: 0 };
  let i = 0;
  const n = Math.min(prev.length, next.length);
  while (i < n && prev.charCodeAt(i) === next.charCodeAt(i)) i++;
  return { matched: i, fresh: next.length - i, ratio: next.length ? i / next.length : 0 };
}

/**
 * 带 TTL 与容量上限的 LRU。
 * get 命中会刷新顺序；put 超限先淘汰最久未用的；过期条目读到即删。
 */
export class TtlLru {
  constructor({ ttlMs = 10 * 60 * 1000, max = 128 } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.evicted = 0;
    this.expired = 0;
  }

  get(key, now = Date.now()) {
    const e = this.map.get(key);
    if (!e) {
      this.misses++;
      return null;
    }
    if (now - e.at > this.ttlMs) {
      this.map.delete(key);
      this.expired++;
      this.misses++;
      return null;
    }
    this.map.delete(key);
    this.map.set(key, e); // 刷新到队尾
    this.hits++;
    return e.value;
  }

  put(key, value, now = Date.now()) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, at: now });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
      this.evicted++;
    }
  }

  get size() {
    return this.map.size;
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      size: this.size,
      max: this.max,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      evicted: this.evicted,
      expired: this.expired,
      hitRate: total ? Number((this.hits / total).toFixed(3)) : 0,
    };
  }
}

/** 只有「没有工具、温度够低」的问答才允许缓存：带工具的调用会落副作用，不能复用旧回答。 */
export function cacheable({ tools, temperature, stream }) {
  if (Array.isArray(tools) && tools.length) return false;
  if (Number(temperature || 0) > 0.3) return false;
  return true;
}
