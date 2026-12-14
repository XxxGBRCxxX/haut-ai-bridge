/**
 * 代理自己的账本：问了几次、吐了多少字、缓存命中几次、上游报错几次。
 *
 * 纯逻辑（不碰网络/定时器），这样自检能把「命中率怎么算」「没请求时不显示 NaN」钉住。
 * 目的很具体：客户端上那个「缓存 0 / 0」是**它自己的**统计；桥这边到底省没省、错在哪，
 * 得有一个能自己说了算的数字。
 */

export function emptyStats(now = 0) {
  return {
    since: now,
    chat: 0, // 收到的 chat/completions 次数
    stream: 0, // 其中走 SSE 的
    toolRounds: 0, // 带 tools 的轮数（工具模式）
    cacheHits: 0,
    cacheMisses: 0,
    upstreamErrors: 0,
    rateLimited: 0, // 上游 429
    promptTokens: 0,
    completionTokens: 0,
    msSum: 0,
    msCount: 0,
  };
}

/** 记一次请求；返回新的对象（不改原对象，调用方好做快照对比）。 */
export function record(s, patch = {}) {
  const out = Object.assign({}, s || emptyStats());
  for (const k of Object.keys(patch)) {
    const v = Number(patch[k]);
    if (!Number.isFinite(v)) continue;
    if (!(k in out)) continue;
    out[k] = (out[k] || 0) + v;
  }
  return out;
}

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

/** 给界面/日志看的汇总：没有请求时一律回占位串，不出现 NaN / Infinity。 */
export function summary(s, now = 0) {
  const st = s || emptyStats();
  const asks = st.cacheHits + st.cacheMisses;
  const avg = st.msCount > 0 ? Math.round(st.msSum / st.msCount) : 0;
  return {
    chat: st.chat,
    stream: st.stream,
    toolRounds: st.toolRounds,
    cacheHits: st.cacheHits,
    cacheMisses: st.cacheMisses,
    cacheRate: pct(st.cacheHits, asks),
    promptTokens: st.promptTokens,
    completionTokens: st.completionTokens,
    upstreamErrors: st.upstreamErrors,
    rateLimited: st.rateLimited,
    avgMs: avg,
    uptimeMin: st.since > 0 && now > st.since ? Math.round((now - st.since) / 60000) : 0,
  };
}

/** 一行人类可读的账（日志与界面共用同一句，免得两边写法不一致）。 */
export function line(s, now = 0) {
  const m = summary(s, now);
  if (m.chat === 0) return '还没有请求过来';
  return (
    '请求 ' + m.chat + ' 次（流式 ' + m.stream + '，工具轮 ' + m.toolRounds + '）' +
    ' · 缓存命中 ' + m.cacheHits + '/' + (m.cacheHits + m.cacheMisses) + '（' + m.cacheRate + '%）' +
    ' · tokens ' + m.promptTokens + '→' + m.completionTokens +
    ' · 平均 ' + m.avgMs + 'ms' +
    (m.upstreamErrors ? ' · 上游错误 ' + m.upstreamErrors : '') +
    (m.rateLimited ? ' · 被限流 ' + m.rateLimited : '')
  );
}

/** 缓存解释：客户端上那个 0/0 为什么不是桥的 bug。 */
export function cacheNote(st) {
  const m = summary(st);
  if (m.toolRounds > 0 && m.cacheHits === 0) {
    return '工具模式下每一轮的上下文都不同，桥不做整段缓存 —— 客户端显示 0 是正常的。';
  }
  return '缓存只对「同一条问题、没带图、温度≤0.3」的重复请求生效。';
}
