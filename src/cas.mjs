/**
 * 工大统一认证 → 工大 AI（chat.haut.edu.cn，Dify）票的完整链路。
 *
 * 全部照 `projects/04-haut-assistant/.../ai/AiLogin.kt` 的实测写法搬过来（那份注释里记着
 * 每一跳为什么这么写，尤其是 current 只能编码一次）。这里只是换成了 Node，逻辑不增不减。
 *
 * 链路：
 *   0) 预热 {AI}/            → 301 到 /chat/<appCode>，顺手把站点默认应用码问出来
 *   1) GET  {CAS}/cas/login?service=encode(webvpn service)  → 抠 lt / execution
 *   2) POST 同一地址（username / password="{gilight}_"+b64 / execution / _eventId / lt）
 *   3) GET  {CAS}/cas/login?service=encode(callback?current=b64(quote(target)))  → 落点 access_token
 *   4) GET  {AI}/console/api/account/profile  Bearer console → id
 *   5) GET  {AI}/api/passport?access_token=&user_id=  X-App-Code → Web 票
 */

export const AI_HOST = 'https://chat.haut.edu.cn';
export const CAS_HOST = 'https://mapp.haut.edu.cn';
export const CALLBACK = AI_HOST + '/console/api/auth/cas/callback';
export const TARGET_PAGE = AI_HOST + '/ai-capability-center';
export const DEFAULT_APP_CODE = '8CwKb6wDWZvP5NzQ';
export const WEBVPN_SERVICE = 'https://webvpn.haut.edu.cn/rump_frontend/loginFromCas/';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const HTML_HEADERS = {
  'user-agent': UA,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9',
};

/** 简单 Cookie 罐：按名字覆盖，按域后缀过滤（这几个站只用到名字+域，够用）。 */
export class Jar {
  constructor() {
    this.map = new Map(); // name -> { value, domain }
  }
  absorb(headers) {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const raw of list) {
      const [pair, ...attrs] = raw.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      let domain = '';
      for (const a of attrs) {
        const [k, v] = a.split('=');
        if (k && k.trim().toLowerCase() === 'domain' && v) domain = v.trim().replace(/^\./, '');
      }
      this.map.set(name, { value, domain });
    }
  }
  headerFor(host) {
    const parts = [];
    for (const [name, c] of this.map) {
      if (c.domain && !host.endsWith(c.domain) && !host.endsWith('.' + c.domain)) continue;
      parts.push(name + '=' + c.value);
    }
    return parts.join('; ');
  }
  header() {
    return [...this.map].map(([n, c]) => n + '=' + c.value).join('; ');
  }
  names() {
    return [...this.map.keys()];
  }
}

const mask = (u) => String(u || '').replace(/(access_token|token|ticket|code)=([^&]+)/gi, '$1=***');
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
};

/** 自己跟跳转：每一跳都记下来，失败时能说清是哪一跳。 */
export async function follow(url, opts = {}, jar, diag = [], maxHop = 8) {
  let cur = url;
  let method = opts.method || 'GET';
  let body = opts.body;
  const headers = { ...HTML_HEADERS, ...(opts.headers || {}) };
  for (let hop = 0; hop < maxHop; hop++) {
    const cookie = jar.headerFor(hostOf(cur));
    if (cookie) headers.cookie = cookie;
    let res;
    try {
      res = await fetch(cur, { method, headers, body, redirect: 'manual' });
    } catch (e) {
      diag.push(`${method} ${mask(cur)} 连不上：${e.message}`);
      return { code: 0, url: cur, body: '', error: e.message };
    }
    jar.absorb(res.headers);
    const loc = res.headers.get('location') || '';
    diag.push(`${method} ${mask(cur)} → ${res.status}${loc ? ' → ' + mask(new URL(loc, cur).href) : ''}`);
    if (res.status >= 300 && res.status < 400 && loc) {
      cur = new URL(loc, cur).href;
      if (res.status !== 307 && res.status !== 308) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      continue;
    }
    const text = opts.noBody ? '' : await res.text().catch(() => '');
    return { code: res.status, url: cur, body: text };
  }
  return { code: 0, url: cur, body: '', error: '跳转次数超过上限' };
}

/** 照 Python quote(target, safe="/")：只放行字母数字与 -_.~/，其余逐字节 %XX。 */
export function quoteTarget(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 128 && /[A-Za-z0-9\-_.~/]/.test(ch)) out += ch;
    else out += encodeURIComponent(ch).replace(/%[0-9A-F]{2}/g, (m) => m.toUpperCase());
  }
  return out;
}

export const currentOf = (target = TARGET_PAGE) =>
  Buffer.from(quoteTarget(target), 'utf8').toString('base64');

export const loginUrl = (target = TARGET_PAGE) =>
  CAS_HOST + '/cas/login?service=' + encodeURIComponent(CALLBACK + '?current=' + currentOf(target));

export const webvpnLoginUrl = () => CAS_HOST + '/cas/login?service=' + encodeURIComponent(WEBVPN_SERVICE);

export const encodePassword = (plain) =>
  '{gilight}_' + Buffer.from(plain, 'utf8').toString('base64');

export const tokenFromUrl = (u) => {
  const m = /[?&]access_token=([A-Za-z0-9_.\-]+)/.exec(u || '');
  return m ? m[1] : '';
};

export const appCodeOfUrl = (u) => {
  const m = /\/chat\/([A-Za-z0-9]+)/.exec(u || '');
  return m ? m[1] : '';
};

function hiddenFields(html) {
  const out = {};
  const re = /<input\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const n = /\bname\s*=\s*"([^"]*)"/i.exec(tag);
    const v = /\bvalue\s*=\s*"([^"]*)"/i.exec(tag);
    if (n) out[n[1]] = v ? v[1] : '';
  }
  return out;
}

function formAction(html) {
  const m = /<form\b[^>]*\baction\s*=\s*"([^"]*)"/i.exec(html);
  return m ? m[1] : '';
}

function errorTextOf(html) {
  const m =
    /<div[^>]*class="[^"]*errors[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html) ||
    /id="msg"[^>]*>([\s\S]*?)</i.exec(html);
  return m ? m[1].replace(/<[^>]+>/g, '').trim().slice(0, 200) : '';
}

function jsonMessageOf(body) {
  try {
    const j = JSON.parse(body);
    if (j && j.message) return String(j.message);
  } catch {}
  return String(body || '').replace(/\s+/g, ' ').slice(0, 120);
}

/**
 * 跑一次完整登录。
 * @param {string} username 学号
 * @param {string} password 明文密码
 * @param {(m: string) => void} log
 */
export async function login(username, password, log = () => {}) {
  if (!username || !password) return { why: '学号和密码都要填' };
  const jar = new Jar();
  const diag = [];
  const say = (m) => {
    diag.push(m);
    log(m);
  };

  // 0) 预热 + 问出站点默认应用码
  const warm = await follow(AI_HOST + '/', {}, jar, diag);
  const appCode = appCodeOfUrl(warm.url) || DEFAULT_APP_CODE;
  say(`站点应用码：${appCode}`);

  // 1) 打开统一认证页
  const entry = webvpnLoginUrl();
  const page = await follow(entry, {}, jar, diag);
  if (page.error) return { why: '连不上统一身份认证（' + page.error + '）', diag };
  if (!page.body.includes('name="password"') && !page.body.includes('id="fm1"')) {
    return { why: '统一认证页没解析出表单（可能改版了，HTTP ' + page.code + '）', diag };
  }
  if (page.body.includes('验证码') || /captcha/i.test(page.body)) {
    return { why: '这次统一认证要验证码，自动登录过不去（只能先在浏览器里登一次再粘票）', diag };
  }

  const fields = hiddenFields(page.body);
  const lt = fields.lt || '';
  const execution = fields.execution || lt || 'e1s1';
  const postUrl =
    (formAction(page.body) && new URL(formAction(page.body), entry).href.replace(/;jsessionid=[^?]*/, '')) || entry;

  // 2) 提交凭据
  const form = new URLSearchParams();
  form.set('username', username.trim());
  form.set('password', encodePassword(password));
  form.set('execution', execution);
  form.set('_eventId', fields._eventId || 'submit');
  if (lt) form.set('lt', lt);
  const posted = await follow(
    postUrl,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: entry },
      body: form.toString(),
    },
    jar,
    diag,
  );
  if (posted.error) return { why: '提交登录时出错：' + posted.error, diag };
  if (posted.body.includes('name="password"')) {
    const err = errorTextOf(posted.body);
    return { why: '登录没通过：' + (err || '账号或密码不对（认证页原样回显了登录表单）'), diag };
  }
  if (!jar.map.has('CASTGC')) say('注意：Cookie 里没有 CASTGC（' + jar.names().join('、') + '）');

  // 3) 要票（票一次性，每个候选目标都重走一遍 CAS）
  let console = '';
  let lastWhy = '';
  for (const target of [TARGET_PAGE, AI_HOST + '/chat/' + appCode]) {
    const hop = await follow(loginUrl(target), {}, jar, diag);
    const tk = tokenFromUrl(hop.url);
    if (tk) {
      console = tk;
      say('拿到 console 票（' + tk.length + ' 字）');
      break;
    }
    lastWhy = hop.error
      ? '要票时连不上：' + hop.error
      : hop.code === 500
        ? 'Dify 的 callback 直接 500（' + jsonMessageOf(hop.body) + '）'
        : hop.url.includes('/cas/login')
          ? 'Dify 不认这张票，跳回了统一认证登录页'
          : '落点不是带票的页面（HTTP ' + hop.code + '）';
    for (const n of [...jar.map.keys()]) {
      const c = jar.map.get(n);
      if (c.domain === 'chat.haut.edu.cn') jar.map.delete(n);
    }
  }
  if (!console) return { why: '没拿到票：' + (lastWhy || 'CAS 没给出票'), diag, cookieNames: jar.names() };

  // 4) 换 Web 票
  const cookieHeader = jar.header();
  const prof = await follow(
    AI_HOST + '/console/api/account/profile',
    { headers: { authorization: 'Bearer ' + console, accept: 'application/json' } },
    jar,
    diag,
  );
  let uid = '';
  try {
    uid = JSON.parse(prof.body || '{}').id || '';
  } catch {}
  if (!uid) return { why: '拿到 console 票但 profile 里没有 user_id（HTTP ' + prof.code + '）', diag };

  const pass = await follow(
    AI_HOST +
      '/api/passport?access_token=' +
      encodeURIComponent(console) +
      '&user_id=' +
      encodeURIComponent(uid),
    { headers: { accept: 'application/json', 'x-app-code': appCode } },
    jar,
    diag,
  );
  let web = '';
  try {
    web = JSON.parse(pass.body || '{}').access_token || '';
  } catch {}
  if (!web) return { why: '登录通了，但 /api/passport 没给 Web 票', consoleToken: console, diag };

  return {
    token: web,
    consoleToken: console,
    cookie: cookieHeader,
    appCode,
    user: { id: uid, name: username.trim() },
    diag,
  };
}
