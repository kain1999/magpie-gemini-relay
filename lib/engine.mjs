// The relay engine: portal session + car selection + the relayed Gemini web page.
import { Browser, GeminiPage, BrowserError } from './browser.mjs';
import {
  PortalClient, PortalError, SITE, GEMINI_APP_PATH,
  parseSessionInput, pickCar, isCarUsable, carRemaining
} from './relay.mjs';
import { dataDir, loadConfig, loadSession, saveSession, clearSession } from './state.mjs';

export class RelayError extends Error {
  constructor(message, { status = 502, code = 'relay' } = {}) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
    this.code = code;
  }
}

// Model ids offered to Magpie / OpenAI clients. Each maps onto a mode in Gemini's picker
// ("自动 / 日常帮助(氦) / 更深入的分析(Neon) / 代码和复杂工作(Carbon)").
export const MODELS = [
  { id: 'gemini-auto', name: 'Gemini 自动', mode: '自动', hint: '自动按需选择模式（默认）' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', mode: '氦', hint: '日常帮助' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', mode: 'Neon', hint: '更深入的分析' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', mode: 'Carbon', hint: '代码和复杂工作' }
];

const MODEL_ALIASES = {
  'gemini-4-argon': 'gemini-4-carbon',
  'gemini-3.1-pro': 'gemini-4-neon',
  'gemini-3-pro': 'gemini-4-neon',
  auto: 'gemini-auto',
  'gemini-web': 'gemini-auto',
  'gemini-web-auto': 'gemini-auto'
};

export function resolveModel(id) {
  const key = String(id || '').trim().toLowerCase();
  const canonical = MODEL_ALIASES[key] || key;
  return MODELS.find(m => m.id === canonical) || MODELS[0];
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        if (part.type === 'text' && typeof part.text === 'string') return part.text;
        if (part.type === 'input_text' && typeof part.text === 'string') return part.text;
        if (part.type === 'image_url') return '[图片已省略：拼车站对话通道不支持图片输入]';
        return '';
      })
      .join('');
  }
  return content == null ? '' : String(content);
}

// Flatten OpenAI-style messages into one prompt for a single Gemini web turn.
export function messagesToPrompt(messages) {
  const list = (Array.isArray(messages) ? messages : []).filter(m => m && typeof m === 'object');
  const cleaned = list
    .map(m => ({ role: String(m.role || 'user').toLowerCase(), text: textOf(m.content).trim() }))
    .filter(m => m.text);
  if (!cleaned.length) return '';
  if (cleaned.length === 1 && (cleaned[0].role === 'user' || cleaned[0].role === 'system')) return cleaned[0].text;
  const blocks = cleaned.map(m => {
    if (m.role === 'system' || m.role === 'developer') return `【系统设定】\n${m.text}`;
    if (m.role === 'assistant') return `【助手】\n${m.text}`;
    if (m.role === 'tool' || m.role === 'function') return `【工具结果】\n${m.text}`;
    return `【用户】\n${m.text}`;
  });
  return `${blocks.join('\n\n')}\n\n以上是此前的对话。请直接回答最后一条【用户】消息，只输出回答正文，不要复述【用户】【助手】等标签。`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Engine {
  constructor({ dir = dataDir(), log = () => {} } = {}) {
    this.dir = dir;
    this.log = log;
    this.browser = null;
    this.browserKey = '';
    this.page = null;
    this.queue = Promise.resolve();
  }

  config() {
    return loadConfig(this.dir);
  }

  session() {
    return loadSession(this.dir);
  }

  saveSession(session) {
    return saveSession(session, this.dir);
  }

  // (Re)create the browser driver when its settings change.
  browserFor(cfg) {
    const b = cfg.browser || {};
    const key = `${b.port}|${b.executable}|${b.headless}|${b.profileDir}`;
    if (!this.browser || this.browserKey !== key) {
      if (this.browser) this.browser.close();
      this.browser = new Browser({ port: b.port, executable: b.executable || '', headless: !!b.headless, profileDir: b.profileDir, log: this.log });
      this.page = new GeminiPage(this.browser, { log: this.log });
      this.browserKey = key;
    }
    return this.browser;
  }

  async _syncCookies(session) {
    if (session.wsSession) await this.browser.setCookie('ws_session', session.wsSession, { sameSite: 'Strict' });
    if (session.wsGeminiChat) await this.browser.setCookie('ws_gemini_chat', session.wsGeminiChat, { sameSite: 'Lax' });
  }

  status() {
    const s = this.session();
    return {
      ok: true,
      signedIn: !!s.wsSession,
      account: s.account || s.email || '',
      email: s.email || '',
      carId: s.carId || '',
      enteredAt: s.enteredAt || ''
    };
  }

  // ---- sign-in ---------------------------------------------------------------------------

  async login(account, password) {
    if (!account || !password) throw new RelayError('请填写拼车站账号和密码', { status: 400, code: 'input' });
    const portal = new PortalClient();
    let result;
    try {
      result = await portal.login(account, password);
    } catch (err) {
      if (err instanceof PortalError) throw new RelayError(`登录失败：${err.message}`, { status: 401, code: 'auth' });
      throw err;
    }
    const profile = result.profile || {};
    const prev = this.session();
    const session = {
      wsSession: result.wsSession,
      wsGeminiChat: '',
      carId: '',
      account: profile.nickname || account,
      email: profile.email || '',
      membership: profile.memberships?.GEMINI || null,
      updatedAt: new Date().toISOString(),
      prevCar: prev.carId || ''
    };
    this.saveSession(session);
    try {
      const cfg = this.config();
      this.browserFor(cfg);
      await this.browser.ensure();
      await this._syncCookies(session);
    } catch (err) {
      this.log(`browser sync after login skipped: ${err.message}`);
    }
    return this.status();
  }

  async importCookie(raw) {
    const wsSession = parseSessionInput(raw);
    if (!wsSession) throw new RelayError('没有在粘贴内容里找到 ws_session', { status: 400, code: 'input' });
    const portal = new PortalClient({ session: { wsSession } });
    let me;
    try {
      ({ data: me } = await portal.me());
    } catch (err) {
      if (err instanceof PortalError) throw new RelayError(`Cookie 无效或已过期：${err.message}`, { status: 401, code: 'auth' });
      throw err;
    }
    const prev = this.session();
    const session = {
      wsSession,
      wsGeminiChat: '',
      carId: '',
      account: me.nickname || me.email || '',
      email: me.email || '',
      membership: me.memberships?.GEMINI || null,
      updatedAt: new Date().toISOString(),
      prevCar: prev.carId || ''
    };
    this.saveSession(session);
    try {
      const cfg = this.config();
      this.browserFor(cfg);
      await this.browser.ensure();
      await this._syncCookies(session);
    } catch (err) {
      this.log(`browser sync after cookie import skipped: ${err.message}`);
    }
    return this.status();
  }

  // Take whatever cookies the dedicated browser profile holds (after the user logged in there).
  // Open the portal page in the dedicated browser window so the user can log in there.
  async openPortal() {
    const cfg = this.config();
    this.browserFor(cfg);
    await this.browser.ensure();
    try { await this.browser.cdp.send('Page.bringToFront'); } catch { /* ignore */ }
    await this.browser.navigate(`${SITE}/gemini`);
    return { ok: true };
  }

  async importFromBrowser() {
    const cfg = this.config();
    this.browserFor(cfg);
    await this.browser.ensure();
    const cookies = await this.browser.cookies();
    const wsSession = cookies.ws_session || '';
    if (!wsSession) {
      throw new RelayError('浏览器里还没有登录拼车站（没有找到 ws_session Cookie）。请在弹出的浏览器窗口里登录后再试。', { status: 401, code: 'auth' });
    }
    const portal = new PortalClient({ session: { wsSession, wsGeminiChat: cookies.ws_gemini_chat || '' } });
    let me;
    try {
      ({ data: me } = await portal.me());
    } catch (err) {
      if (err instanceof PortalError) throw new RelayError(`浏览器的登录已失效：${err.message}`, { status: 401, code: 'auth' });
      throw err;
    }
    const prev = this.session();
    const session = {
      wsSession,
      wsGeminiChat: cookies.ws_gemini_chat || '',
      carId: cookies.ws_gemini_chat && prev.wsSession === wsSession ? (prev.carId || '') : '',
      account: me.nickname || me.email || '',
      email: me.email || '',
      membership: me.memberships?.GEMINI || null,
      updatedAt: new Date().toISOString()
    };
    this.saveSession(session);
    return this.status();
  }

  async logout() {
    clearSession(this.dir);
    try {
      if (this.browser) {
        await this.browser.deleteCookie('ws_session');
        await this.browser.deleteCookie('ws_gemini_chat');
      }
    } catch { /* browser may not be running */ }
    return { ok: true, signedIn: false };
  }

  // ---- cars ------------------------------------------------------------------------------

  async cars() {
    const session = this.session();
    if (!session.wsSession) throw new RelayError('还没有登录拼车站', { status: 401, code: 'auth' });
    const portal = new PortalClient({ session });
    let cars;
    try {
      cars = await portal.cars();
    } catch (err) {
      if (err instanceof PortalError) {
        throw new RelayError(err.auth ? '拼车站登录已失效，请重新登录' : `读取车位列表失败：${err.message}`, { status: err.auth ? 401 : 502, code: err.auth ? 'auth' : 'upstream' });
      }
      throw err;
    }
    return { cars, session, portal };
  }

  async usage() {
    const { cars } = await this.cars();
    const s = this.session();
    const car = cars.find(c => c.carId === s.carId);
    return {
      account: s.account || s.email || '',
      email: s.email || '',
      carId: s.carId || '',
      car: car ? { carId: car.carId, packageType: car.packageType, label: car.label, usable: isCarUsable(car) } : null,
      usage: car ? carRemaining(car) : null,
      usableCars: cars.filter(c => isCarUsable(c)).length,
      totalCars: cars.length
    };
  }

  // Enter a car: pick the best usable one (or the requested one), bind the session cookie and
  // open the relayed Gemini app so the page scripts load.
  async enterCar({ force = false, carId = '', exclude = [] } = {}) {
    const session = this.session();
    if (!session.wsSession) throw new RelayError('还没有登录拼车站', { status: 401, code: 'auth' });
    if (!force && !carId && session.wsGeminiChat && session.carId) {
      // Already bound; just make sure the page is open.
      const cfg = this.config();
      this.browserFor(cfg);
      await this.browser.ensure();
      await this._syncCookies(session);
      return session.carId;
    }
    const { cars, portal } = await this.cars();
    const current = carId ? '' : (session.carId || '');
    const usable = cars.filter(c => isCarUsable(c));
    let target = carId;
    if (target) {
      const hit = cars.find(c => c.carId === carId);
      if (!hit) throw new RelayError(`拼车站里没有车位 ${carId}`, { status: 404, code: 'input' });
      if (!isCarUsable(hit) && !force) throw new RelayError(`车位 ${carId} 当前不可进入（额度用尽、被限制或不可访问）`, { status: 409, code: 'quota' });
    } else {
      if (!usable.length) throw new RelayError('拼车站里没有可用的 Gemini 车位（全部额度用尽或被限制）', { status: 429, code: 'quota' });
      target = pickCar(usable, { prefer: this.config().preferredCar, exclude: [...exclude, current] });
      if (!target) target = pickCar(usable, { prefer: this.config().preferredCar });
      if (!target) throw new RelayError('拼车站里没有可用的 Gemini 车位', { status: 429, code: 'quota' });
    }

    let data;
    try {
      ({ data } = await portal.enter(target));
    } catch (err) {
      if (err instanceof PortalError) {
        const msg = err.code === 3002 ? `进入车位 ${target} 被拒绝：${err.message}` : `进入车位 ${target} 失败：${err.message}`;
        throw new RelayError(msg, { status: err.auth ? 401 : 502, code: err.auth ? 'auth' : 'enter' });
      }
      throw err;
    }

    const next = { ...session, wsSession: portal.session.wsSession || session.wsSession, wsGeminiChat: portal.session.wsGeminiChat || '', carId: target, enteredAt: new Date().toISOString() };
    const cfg = this.config();
    this.browserFor(cfg);
    await this.browser.ensure();
    await this._syncCookies(next);
    const appPath = typeof data === 'string' && data.startsWith('/') ? data : GEMINI_APP_PATH;
    await this.browser.navigate(SITE + appPath);
    try {
      await this.page.waitEditor(60000);
    } catch (err) {
      this.saveSession(next);
      throw new RelayError(`进入车位 ${target} 后 Gemini 页面没有加载出来：${err.message}`, { status: 502, code: 'enter' });
    }
    // Some deployments only set ws_gemini_chat on the app response; read it back from the browser.
    try {
      const cookies = await this.browser.cookies();
      if (cookies.ws_gemini_chat) next.wsGeminiChat = cookies.ws_gemini_chat;
    } catch { /* ignore */ }
    const st = await this.page.state();
    if (!st.path.startsWith('/gemini.google.com')) {
      throw new RelayError(`进入车位 ${target} 后被跳转到 ${st.path}，可能该车位当前无法使用`, { status: 502, code: 'enter' });
    }
    if (!next.wsGeminiChat) this.log(`warning: no ws_gemini_chat cookie observed for ${target}`);
    this.saveSession(next);
    this.log(`entered car ${target} (${st.path})`);
    return target;
  }

  // ---- chat ------------------------------------------------------------------------------

  async ensureApp() {
    const cfg = this.config();
    this.browserFor(cfg);
    await this.browser.ensure();
    const session = this.session();
    if (!session.wsSession) throw new RelayError('还没有登录拼车站', { status: 401, code: 'auth' });
    await this._syncCookies(session);
    const st = await this.page.state().catch(() => null);
    if (st && st.path.startsWith('/gemini.google.com') && st.editor) return st;
    if (!session.wsGeminiChat) {
      await this.enterCar({ force: true });
      return this.page.state();
    }
    try {
      const loaded = await this.page.ensureApp();
      return loaded;
    } catch (err) {
      if (err instanceof BrowserError && err.code === 'session') {
        // The bound car is gone (quota / session replaced): enter another one.
        await this.enterCar({ force: true });
        return this.page.state();
      }
      throw err;
    }
  }

  async waitIdle(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await this.page.state().catch(() => null);
      if (st && !st.generating) return;
      await sleep(400);
    }
    throw new RelayError('Gemini 页面一直处于生成状态，无法开始新对话', { status: 409, code: 'busy' });
  }

  // One chat completion. Serialized: the browser has a single conversation surface.
  chat({ model, prompt, onDelta, timeoutMs } = {}) {
    const run = () => this._chat({ model, prompt, onDelta, timeoutMs });
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async _chat({ model, prompt, onDelta, timeoutMs }) {
    const target = resolveModel(model);
    const cfg = this.config();
    const deadline = timeoutMs || cfg.responseTimeoutMs || 300000;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.ensureApp();
        await this.waitIdle();
        const page = this.page;
        await page.newChat();
        await this.waitIdle();
        if (target.mode) await page.selectMode(target.mode).catch(() => false);
        const before = await page.state();
        await page.sendPrompt(prompt, { baseline: before.models });
        const text = await page.collect({ baseline: before.models, onDelta, timeoutMs: deadline });
        return { text, model: target.id, mode: target.mode };
      } catch (err) {
        lastErr = err;
        const recoverable = err instanceof BrowserError && ['session', 'no-editor', 'not-sent'].includes(err.code);
        if (attempt === 0 && recoverable) {
          if (err.code === 'not-sent') {
            this.log('chat prompt was not sent by the page; retrying on the same car');
            await sleep(1000);
            try { await this.page.newChat(); } catch { /* ensureApp next attempt will recover */ }
            continue;
          }
          this.log(`chat attempt failed (${err.message}); entering another car and retrying`);
          try {
            await this.enterCar({ force: true, exclude: [this.session().carId].filter(Boolean) });
            continue;
          } catch (enterErr) {
            throw enterErr instanceof RelayError ? enterErr : new RelayError(`切换车位失败：${enterErr.message}`, { status: 502, code: 'enter' });
          }
        }
        break;
      }
    }
    if (lastErr instanceof RelayError) throw lastErr;
    if (lastErr instanceof BrowserError) {
      const status = lastErr.code === 'timeout' ? 504 : lastErr.code === 'session' ? 401 : 502;
      const code = lastErr.code === 'timeout' ? 'timeout' : lastErr.code === 'session' ? 'session' : 'browser';
      throw new RelayError(lastErr.message, { status, code });
    }
    throw new RelayError(String(lastErr?.message || lastErr), { status: 502, code: 'upstream' });
  }
}
