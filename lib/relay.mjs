// Portal API client for aa.claudechn.com ("Claude 拼车站" · Gemini 车队).
// All portal endpoints live under /portal-api and answer { code, data, msg } with code 0 = ok.
// Auth is a host cookie `ws_session=<uuid>` (httpOnly, same value the SPA keeps in
// localStorage `ws_token` and sends as the `ws_session` header). Entering a car also sets
// `ws_gemini_chat=<token>` (the proxy path /gemini.google.com/* and /_/BardChatUi/* require it).

export const SITE = 'https://aa.claudechn.com';
export const GEMINI_APP_PATH = '/gemini.google.com/app';
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

export class PortalError extends Error {
  constructor(message, { code, status } = {}) {
    super(message);
    this.name = 'PortalError';
    this.code = code;
    this.status = status;
    // code 3001 = not signed in, 3002 = no permission (e.g. not entered a car yet)
    this.auth = code === 3001 || status === 401;
  }
}

export function cookieHeader(session = {}) {
  const parts = [];
  if (session.wsSession) parts.push(`ws_session=${session.wsSession}`);
  if (session.wsGeminiChat) parts.push(`ws_gemini_chat=${session.wsGeminiChat}`);
  return parts.join('; ');
}

// Pull a named cookie out of a Set-Cookie list (or a pasted "Cookie: ..." header).
export function pickCookie(setCookies, name) {
  for (const line of setCookies || []) {
    const first = String(line).split(';')[0].trim();
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) return first.slice(eq + 1).trim();
  }
  return '';
}

// Accepts "ws_session=...", "a=b; ws_session=...", a bare uuid, or the SPA's JSON
// {"cookie":"...","token":"..."} paste formats.
export function parseSessionInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const direct = pickCookie(raw.split(/[\r\n]+/), 'ws_session');
  if (direct) return direct;
  const m = raw.match(/ws_session=([^;\s"'\\]+)/);
  if (m) return m[1];
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) return raw;
  return '';
}

export class PortalClient {
  constructor({ session = {}, fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
    this.session = { ...session };
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(method, path, { body, timeoutMs } = {}) {
    const headers = {
      'user-agent': USER_AGENT,
      accept: 'application/json',
      'accept-language': 'zh-CN',
      origin: SITE,
      referer: `${SITE}/gemini`
    };
    const cookie = cookieHeader(this.session);
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await this.fetchImpl(SITE + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
        redirect: 'manual'
      });
    } catch (err) {
      throw new PortalError(`无法连接拼车站：${err?.message || err}`, { status: 502 });
    }

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const [name, key] of [['ws_session', 'wsSession'], ['ws_gemini_chat', 'wsGeminiChat']]) {
      const value = pickCookie(setCookies, name);
      if (value) this.session[key] = value;
    }

    let json = null;
    try {
      json = await res.json();
    } catch {
      throw new PortalError(`拼车站返回了无法解析的响应（HTTP ${res.status}）`, { status: res.status });
    }
    if (!json || typeof json !== 'object') {
      throw new PortalError(`拼车站返回了意外的响应（HTTP ${res.status}）`, { status: res.status });
    }
    if (json.code !== 0) {
      throw new PortalError(json.msg || `拼车站错误（code ${json.code}）`, { code: json.code, status: res.status });
    }
    return { data: json.data, setCookies };
  }

  me() {
    return this.request('GET', '/portal-api/auth/me');
  }

  async cars() {
    const { data } = await this.request('GET', '/portal-api/gemini/cars', { timeoutMs: 45000 });
    return Array.isArray(data) ? data : [];
  }

  enter(carId) {
    return this.request('POST', `/portal-api/gemini/cars/${encodeURIComponent(carId)}/enter`, { timeoutMs: 60000 });
  }

  async login(account, password) {
    const { data, setCookies } = await this.request('POST', '/portal-api/auth/login', { body: { account, password } });
    const wsSession = this.session.wsSession || pickCookie(setCookies, 'ws_session') || (typeof data?.token === 'string' ? data.token : '');
    if (!wsSession) throw new PortalError('登录成功但没有拿到 ws_session 会话', { status: 502 });
    this.session.wsSession = wsSession;
    return { wsSession, profile: data || {} };
  }
}

// ---- car pick & usage helpers -------------------------------------------------------------

export function carRemaining(car) {
  const u = car?.usage;
  const cur = u?.current?.usedPercent;
  const week = u?.weekly?.usedPercent;
  return {
    currentUsed: typeof cur === 'number' ? cur : null,
    weeklyUsed: typeof week === 'number' ? week : null,
    currentLeft: typeof cur === 'number' ? Math.max(0, 100 - cur) : null,
    weeklyLeft: typeof week === 'number' ? Math.max(0, 100 - week) : null,
    currentResetAt: u?.current?.resetAt || null,
    weeklyResetAt: u?.weekly?.resetAt || null,
    status: u?.status || 'unknown'
  };
}

// limited / entryLimited carry resetTime / entryResetTime in seconds (the SPA counts down
// `resetTime - elapsedSeconds`).
function secondsToMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1e11 ? value : value * 1000;
}

export function isCarUsable(car, now = Date.now()) {
  if (!car || car.accessible !== true) return false;
  if (car.enabled === false) return false;
  if (car.limited === true && secondsToMs(car.resetTime) > now) return false;
  if (car.entryLimited === true && secondsToMs(car.entryResetTime) > now) return false;
  const u = car.usage;
  if (u && u.status === 'ok') {
    const cur = u.current?.usedPercent;
    const week = u.weekly?.usedPercent;
    if (typeof cur === 'number' && cur >= 100) {
      const until = Date.parse(u.current?.resetAt || '');
      if (!Number.isFinite(until) || until > now) return false;
    }
    if (typeof week === 'number' && week >= 100) {
      const until = Date.parse(u.weekly?.resetAt || '');
      if (!Number.isFinite(until) || until > now) return false;
    }
  }
  return true;
}

function packageWeight(car) {
  // Prefer paid pools over free ones (free cars are shared by everybody).
  const order = { ULTRA: 0, EXCLUSIVE: 0, PRO: 1, FREE: 2 };
  return order[car?.packageType] ?? 3;
}

export function rankCars(cars, now = Date.now()) {
  return cars
    .filter(c => isCarUsable(c, now))
    .map(c => {
      const r = carRemaining(c);
      return { car: c, r };
    })
    .sort((a, b) => {
      // Most 5-hour headroom first, then weekly headroom, then paid pools before free ones.
      const ua = a.r.currentUsed ?? 101;
      const ub = b.r.currentUsed ?? 101;
      if (ua !== ub) return ua - ub;
      const wka = a.r.weeklyUsed ?? 101;
      const wkb = b.r.weeklyUsed ?? 101;
      if (wka !== wkb) return wka - wkb;
      const w2 = packageWeight(a.car) - packageWeight(b.car);
      if (w2 !== 0) return w2;
      return String(a.car.carId).localeCompare(String(b.car.carId));
    })
    .map(x => x.car);
}

export function pickCar(cars, { prefer = '', exclude = [], now = Date.now() } = {}) {
  const skip = new Set(exclude.filter(Boolean));
  const ranked = rankCars(cars, now).filter(c => !skip.has(c.carId));
  if (!ranked.length) return '';
  if (prefer) {
    const hit = ranked.find(c => c.carId === prefer);
    if (hit) return hit.carId;
  }
  return ranked[0].carId;
}
