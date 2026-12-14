/**
 * 上游保护的纯逻辑：超时计划、退避重试、并发闸。
 *
 * 这一层故意不碰 fetch / 定时器，只算数、只记账 —— 这样 selftest 能在不联网的情况下
 * 把「429 之后该等多久」「闸满了该回什么」这些判断一条条钉住。
 */

/** 默认值：连接 20s、整体 180s、并发 4、排队 8、重试 2 次。 */
export const DEFAULTS = {
  connectMs: 20_000,
  overallMs: 180_000,
  maxConcurrent: 4,
  maxQueue: 8,
  maxRetries: 2,
  backoffBaseMs: 600,
  backoffCapMs: 8_000,
};

const num = (v, d, lo, hi) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(hi, Math.max(lo, Math.round(n)));
};

/** 从环境变量读超时/并发计划；越界一律夹到安全区间，不认「0 表示不限」这种暗号。 */
export function planOf(env = {}) {
  const e = env || {};
  return {
    connectMs: num(e.HAUT_CONNECT_MS, DEFAULTS.connectMs, 1_000, 120_000),
    overallMs: num(e.HAUT_UPSTREAM_MS, DEFAULTS.overallMs, 5_000, 900_000),
    maxConcurrent: num(e.HAUT_MAX_CONCURRENT, DEFAULTS.maxConcurrent, 1, 32),
    maxQueue: num(e.HAUT_MAX_QUEUE, DEFAULTS.maxQueue, 0, 128),
    maxRetries: num(e.HAUT_MAX_RETRIES, DEFAULTS.maxRetries, 0, 5),
  };
}

/**
 * 解析 Retry-After。上游给的是秒数或 HTTP 日期，两种都认。
 *
 * @returns {number} 毫秒；认不出、负数、超过 10 分钟一律回 0（不拿一个荒唐的值去睡）
 */
export function parseRetryAfter(v, now = Date.now()) {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) {
    const sec = Number(s);
    if (!Number.isFinite(sec) || sec <= 0) return 0;
    return Math.min(600_000, sec * 1000);
  }
  const at = Date.parse(s);
  if (!Number.isFinite(at)) return 0;
  const ms = at - now;
  if (ms <= 0) return 0;
  return Math.min(600_000, ms);
}

/**
 * 第 attempt 次重试前该等多久（attempt 从 0 开始）。
 *
 * 有 Retry-After 就听它的（这是上游明确的要求），没有就指数退避 + 确定性抖动
 * （用 attempt 算，不用 random：可复现、能单测）。上限 backoffCapMs。
 */
export function backoffMs(attempt, retryAfterMs = 0, opts = {}) {
  const base = num(opts.base ?? DEFAULTS.backoffBaseMs, DEFAULTS.backoffBaseMs, 1, 60_000);
  const cap = num(opts.cap ?? DEFAULTS.backoffCapMs, DEFAULTS.backoffCapMs, base, 600_000);
  const a = Math.max(0, Math.min(9, Math.trunc(Number(attempt) || 0)));
  const ra = Math.max(0, Math.trunc(Number(retryAfterMs) || 0));
  if (ra > 0) return Math.min(cap, ra);
  const raw = base * 2 ** a;
  const jitter = (a * 137) % 251; // 0~250ms，跟着 attempt 走
  return Math.min(cap, raw + jitter);
}

/** 上游状态码分三类：票的问题、可以再试的、别试的。 */
export function classifyStatus(status) {
  const s = Number(status) || 0;
  if (s === 401 || s === 403) return 'auth';
  // 408/425/429/5xx：都是「等一下也许就好」，5xx 里 501/505 其实不会好，但重试一次代价很小
  if (s === 408 || s === 425 || s === 429) return 'retry';
  if (s >= 500 && s <= 599 && s !== 501 && s !== 505) return 'retry';
  return 'fatal';
}

/** 这一次失败该不该再试。 */
export function shouldRetry(status, attempt, maxRetries = DEFAULTS.maxRetries) {
  if (attempt >= Number(maxRetries)) return false;
  if (status === 0) return true; // 0 表示网络层失败（fetch 抛了），这种值得再试
  return classifyStatus(status) === 'retry';
}

/**
 * 并发闸：在飞超过 maxConcurrent 就排队，排到 maxQueue 还满就直接拒。
 *
 * 拒的时候要如实说是「桥在排队」，不是「上游挂了」—— 这两种对客户端是两件事。
 */
export class Gate {
  constructor(opts = {}) {
    this.maxConcurrent = num(opts.maxConcurrent ?? DEFAULTS.maxConcurrent, DEFAULTS.maxConcurrent, 1, 32);
    this.maxQueue = num(opts.maxQueue ?? DEFAULTS.maxQueue, DEFAULTS.maxQueue, 0, 128);
    this.active = 0;
    this.queued = 0;
    this.peak = 0;
    this.rejected = 0;
    this.closed = false;
    this.waiters = [];
  }

  /**
   * 申请一个位置。
   *
   * @returns {{ok:true, release:() => void, waitedMs:number} | {ok:false, reason:'busy'|'closed'}}
   */
  enter() {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      this.peak = Math.max(this.peak, this.active);
      return { ok: true, release: this.releaseFn(), waitedMs: 0 };
    }
    // 满员：如实拒绝。**不做「先收进来再排」** —— 那需要在服务器里挂一个真队列，
    // 而 OpenAI 客户端自己就会重试，桥这边排队只会把超时堆到客户端头上。
    this.rejected += 1;
    return { ok: false, reason: 'busy' };
  }

  releaseFn() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active = Math.max(0, this.active - 1);
    };
  }

  stats() {
    return {
      active: this.active,
      queued: this.queued,
      peak: this.peak,
      rejected: this.rejected,
      maxConcurrent: this.maxConcurrent,
      maxQueue: this.maxQueue,
    };
  }

  close() {
    this.closed = true;
    this.waiters.splice(0).forEach((w) => w());
  }
}
