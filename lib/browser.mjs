// Minimal Chrome DevTools Protocol driver for the relayed Gemini web app
// (https://aa.claudechn.com/gemini.google.com/app).
//
// The site's page scripts sign every RPC with a short-lived `x-gs-proof` header that is
// produced by an obfuscated inline script (window.__gsProofBind__). Instead of
// reimplementing that, we keep a real Chromium page open and let its own JS do the work:
//   - new chat  -> click the sidebar "发起新对话"
//   - prompt    -> Input.insertText into the Quill editor, click the send button
//   - answer    -> poll the last <model-response> until the stop button goes away
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SITE, GEMINI_APP_PATH } from './relay.mjs';

// Two Gemini web UI variants show up behind the relay depending on the car's Google account:
//  - the classic Angular one with <model-response> elements and a mode picker ("自动/氦/Neon/Carbon")
//  - a newer one whose responses are <section data-test-id="model-response"> without the picker
// The selectors below cover both.
export const SEL = {
  EDITOR: '[contenteditable="true"].ql-editor, [contenteditable="true"][role="textbox"], [contenteditable="true"][aria-label*="Gemini"], [contenteditable="true"][aria-label*="输入"], rich-textarea [contenteditable="true"], textarea',
  STOP: '[aria-label*="停止"],[aria-label*="Stop response"],[aria-label="Stop"]',
  NEW_CHAT: 'a[aria-label="发起新对话"], a[aria-label="New chat"], [aria-label="发起新对话"], [aria-label="New chat"]',
  MODE_OPEN: '[aria-label^="打开模式选择器"], [aria-label*="mode selector" i], [aria-label*="模式选择器"]',
  MENU_ITEM: '[role="menuitemradio"]',
  SEND_LABELS: ['发送', '发送消息', 'Send', 'Send message']
};

// Shared expression: the response containers currently rendered, and the text of the last one.
const PAGE_STATE_JS = `(() => {
  const q = s => document.querySelector(s);
  const iconLines = new Set(['thumb_up','thumb_down','refresh','content_copy','more_horiz','edit','stop','volume_up','share','download','expand_more','expand_less','delete','flag','link','check','close','smart_toy','auto_awesome','content_paste','open_in_new','menu','more_vert','keyboard_arrow_down','keyboard_arrow_up']);
  const clean = (container) => {
    const md = container.querySelector('.markdown, message-content');
    let text = md ? (md.innerText || '') : (container.innerText || '');
    let lines = text.split('\\n').filter(l => {
      const t = l.trim();
      if (iconLines.has(t)) return false;
      // Thinking / progress placeholders that live inside the response container while streaming.
      if (/^(正在思考|正在思考中|正在生成|正在搜索|正在分析|Thinking|Generating|Searching|Analysing|Analyzing)[.…。\\s]*$/i.test(t)) return false;
      return true;
    });
    while (lines.length && /^(Gemini|Gemini 说|Gemini says|You|你说)[:：]?$/.test(lines[0].trim())) lines.shift();
    return lines.join('\\n').trim();
  };
  let nodes = [...document.querySelectorAll('model-response')];
  if (!nodes.length) nodes = [...document.querySelectorAll('[data-test-id="model-response"]')];
  const last = nodes.length ? nodes[nodes.length - 1] : null;
  const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const generating = [...document.querySelectorAll(${JSON.stringify(SEL.STOP)})].some(vis);
  return {
    url: location.href,
    path: location.pathname,
    ready: document.readyState,
    editor: !!q(${JSON.stringify(SEL.EDITOR)}),
    generating,
    models: nodes.length,
    text: last ? clean(last) : '',
    title: document.title || ''
  };
})()`;

export class BrowserError extends Error {
  constructor(message, code = 'browser') {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
  }
}

export function chromiumCandidates() {
  const home = os.homedir();
  const list = [];
  const push = p => { if (p) list.push(p); };
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local');
    push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    push(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    push(path.join(local, 'Chromium', 'Application', 'chrome.exe'));
  } else if (process.platform === 'darwin') {
    push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    push(path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable']) {
      for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/google/chrome']) {
        push(path.join(dir, name));
      }
    }
  }
  return list;
}

export function findChromium(explicit = '') {
  const tried = [];
  const candidates = [explicit, process.env.GEMINI_RELAY_BROWSER, process.env.CHROME_PATH, ...chromiumCandidates()].filter(Boolean);
  for (const c of candidates) {
    tried.push(c);
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch { /* keep looking */ }
  }
  throw new BrowserError(
    `找不到可用的 Chrome / Edge / Chromium（已尝试：${tried.slice(0, 4).join('，')}）。` +
    '请安装 Chrome 或 Edge，或在配置里设置 browser.executable（环境变量 GEMINI_RELAY_BROWSER）。',
    'no-browser'
  );
}

class CDPConn {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
  }

  open(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; reject(new BrowserError('CDP 连接超时', 'cdp')); } }, timeoutMs);
      try {
        this.ws = new WebSocket(this.wsUrl);
      } catch (err) {
        clearTimeout(timer);
        reject(new BrowserError(`CDP 连接失败：${err?.message || err}`, 'cdp'));
        return;
      }
      this.ws.onopen = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      this.ws.onerror = (e) => {
        if (!done) { done = true; clearTimeout(timer); reject(new BrowserError(`CDP 连接失败：${e?.message || 'websocket error'}`, 'cdp')); }
      };
      this.ws.onclose = () => {
        this.closed = true;
        for (const { reject: rj } of this.pending.values()) rj(new BrowserError('CDP 连接已关闭', 'cdp-closed'));
        this.pending.clear();
      };
      this.ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: rs, reject: rj } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rj(new BrowserError(`${msg.error.message || 'CDP error'} (${msg.error.code})`, 'cdp'));
          else rs(msg.result);
        } else if (this.onEvent) {
          try { this.onEvent(msg); } catch { /* ignore */ }
        }
      };
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new BrowserError('CDP 连接已关闭', 'cdp-closed'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new BrowserError(`CDP 调用超时：${method}`, 'cdp-timeout'));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BrowserError(`CDP 发送失败：${err?.message || err}`, 'cdp'));
      }
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Browser {
  constructor({ port = 9334, profileDir, executable = '', headless = true, log = () => {} } = {}) {
    this.port = port;
    this.profileDir = profileDir;
    this.executable = executable;
    this.headless = headless;
    this.log = log;
    this.cdp = null;
    this.targetId = '';
    this.launched = false;
  }

  get endpoint() {
    return `http://127.0.0.1:${this.port}`;
  }

  async version(timeoutMs = 1500) {
    try {
      const res = await fetch(`${this.endpoint}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async listTargets() {
    const res = await fetch(`${this.endpoint}/json/list`, { signal: AbortSignal.timeout(5000) });
    return res.json();
  }

  // Connect to a Chromium already listening on the debug port, or launch one with a
  // dedicated profile. Returns { reused }.
  async ensure() {
    if (this.cdp && !this.cdp.closed) {
      try {
        const targets = await this.listTargets();
        if (targets.some(t => t.id === this.targetId)) return { reused: true };
      } catch { /* port went away: relaunch below */ }
      this.cdp.close();
      this.cdp = null;
      this.targetId = '';
    }
    let v = await this.version();
    let reused = false;
    if (!v) {
      await this.launch();
      v = await this.version();
      if (!v) throw new BrowserError('浏览器已启动但调试端口没有响应', 'launch');
    } else {
      reused = true;
    }
    await this.attachPage();
    return { reused, browser: v.Browser || '' };
  }

  async launch() {
    const exe = findChromium(this.executable);
    fs.mkdirSync(this.profileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-features=msEdgeFirstRunExperience,msEdgeFRE,Translate,msSmartScreenProtection',
      '--window-size=1280,900',
      '--lang=zh-CN'
    ];
    // Background mode: no visible window. Timers and rAF stay unthrottled so the page keeps
    // streaming while it is not focused.
    if (this.headless) args.push('--headless=new', '--disable-gpu', '--mute-audio', '--hide-scrollbars', '--window-size=1280,900');
    args.push('--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows');
    args.push(`${SITE}/gemini`);
    this.log(`launching browser: ${exe} (profile ${this.profileDir})`);
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (err) => this.log(`browser spawn error: ${err.message}`));
    child.unref();
    this.launched = true;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await sleep(300);
      if (await this.version(1000)) return;
    }
    throw new BrowserError('浏览器启动超时（30 秒内调试端口未就绪）', 'launch');
  }

  async attachPage() {
    let targets = (await this.listTargets()).filter(t => t.type === 'page');
    let page = targets.find(t => String(t.url || '').includes('aa.claudechn.com'));
    if (!page) {
      // Open one through the browser-level endpoint (PUT /json/new works on Chrome/Edge).
      try {
        const res = await fetch(`${this.endpoint}/json/new?${encodeURIComponent(SITE + '/gemini')}`, { method: 'PUT', signal: AbortSignal.timeout(8000) });
        if (res.ok) page = await res.json();
      } catch { /* fall through */ }
    }
    if (!page) {
      targets = (await this.listTargets()).filter(t => t.type === 'page');
      page = targets[0];
    }
    if (!page) throw new BrowserError('浏览器里没有可用的页面', 'no-page');
    this.targetId = page.id;
    this.cdp = new CDPConn(page.webSocketDebuggerUrl);
    await this.cdp.open();
    try {
      await this.cdp.send('Page.enable');
      await this.cdp.send('Runtime.enable');
    } catch { /* some builds dislike one of them; evaluate still works */ }
  }

  async eval(expression, { timeoutMs = 20000 } = {}) {
    const r = await this.cdp.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true
    }, timeoutMs);
    if (r.exceptionDetails) {
      const text = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed';
      throw new BrowserError(`页面脚本异常：${String(text).slice(0, 300)}`, 'eval');
    }
    return r.result?.value;
  }

  async cookies(domain = 'aa.claudechn.com') {
    const r = await this.cdp.send('Storage.getCookies');
    const map = {};
    for (const c of r.cookies || []) {
      if (domain && !String(c.domain || '').includes(domain)) continue;
      map[c.name] = c.value;
    }
    return map;
  }

  async setCookie(name, value, { httpOnly = true, sameSite = 'Lax' } = {}) {
    await this.cdp.send('Network.setCookie', {
      name, value, url: `${SITE}/`, path: '/', secure: true, httpOnly, sameSite
    });
  }

  async deleteCookie(name) {
    try {
      await this.cdp.send('Network.deleteCookies', { name, url: `${SITE}/` });
    } catch { /* ignore */ }
  }

  // Navigate and wait until the new document is the one at `url` (not the previous SPA page,
  // whose readyState can still answer while the navigation is in flight).
  async navigate(url, { waitMs = 60000, settleMs = 8000 } = {}) {
    const want = new URL(url);
    await this.cdp.send('Page.navigate', { url });
    const deadline = Date.now() + waitMs;
    let matchedAt = 0;
    while (Date.now() < deadline) {
      await sleep(300);
      let cur = null;
      try {
        cur = await this.eval('({ href: location.href, state: document.readyState })');
      } catch { continue; }
      if (!cur || !cur.href) continue;
      let u;
      try { u = new URL(cur.href); } catch { continue; }
      const samePath = u.origin === want.origin && (u.pathname === want.pathname || u.pathname === want.pathname.replace(/\/+$/, ''));
      if (!samePath) { matchedAt = 0; continue; }
      if (!matchedAt) matchedAt = Date.now();
      if (cur.state === 'complete') return;
      // Long-polling apps may stay "interactive" for a while; accept once the page settled.
      if (Date.now() - matchedAt > settleMs) return;
    }
    throw new BrowserError(`页面在 ${Math.round(waitMs / 1000)} 秒内没有打开 ${url}`, 'timeout');
  }

  async clickPoint(x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async pressKey(key) {
    const map = {
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      Escape: { code: 'Escape', vk: 27 },
      Tab: { code: 'Tab', vk: 9 },
      Backspace: { code: 'Backspace', vk: 8 }
    };
    const k = map[key] || { code: key, vk: 0 };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, ...(k.text ? { text: k.text } : {}) });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
  }

  // Wait until an expression returns truthy; returns the value.
  async waitFor(expression, { timeoutMs = 30000, intervalMs = 300 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
      } catch (err) {
        lastErr = err;
      }
      await sleep(intervalMs);
    }
    const suffix = lastErr ? `（${lastErr.message}）` : '';
    throw new BrowserError(`等待页面状态超时：${expression.slice(0, 120)}${suffix}`, 'timeout');
  }

  // Ask Chromium to quit gracefully (flushes cookies to the profile) and drop the connection.
  // Browser.close is a browser-level command, so go through /json/version's endpoint.
  async quit() {
    try {
      const v = await this.version(1500);
      const wsUrl = v?.webSocketDebuggerUrl;
      if (wsUrl) {
        const conn = new CDPConn(wsUrl);
        try {
          await conn.open(3000);
          await conn.send('Browser.close', {}, 3000).catch(() => {});
        } finally {
          conn.close();
        }
      } else if (this.cdp && !this.cdp.closed) {
        await this.cdp.send('Browser.close', {}, 3000).catch(() => {});
      }
    } catch { /* already gone */ }
    this.close();
    this.targetId = '';
  }

  close() {
    if (this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }
  }
}

// ---- high-level page helpers (the relayed Gemini app) -------------------------------------

export class GeminiPage {
  constructor(browser, { log = () => {} } = {}) {
    this.b = browser;
    this.log = log;
  }

  state() {
    return this.b.eval(PAGE_STATE_JS);
  }

  async waitEditor(timeoutMs = 45000) {
    return this.b.waitFor(`!!document.querySelector(${JSON.stringify(SEL.EDITOR)})`, { timeoutMs });
  }

  // Make sure the page shows the relayed Gemini app (not the portal page / login).
  async ensureApp({ currentPath = '' } = {}) {
    const st = await this.state().catch(() => null);
    if (st && st.path.startsWith('/gemini.google.com') && st.editor) return st;
    await this.b.navigate(`${SITE}${GEMINI_APP_PATH}`);
    await this.waitEditor(60000);
    const now = await this.state();
    if (!now.path.startsWith('/gemini.google.com')) {
      throw new BrowserError(`打开 Gemini 页面后被跳转到了 ${now.path}（车位会话可能已失效）`, 'session');
    }
    return now;
  }

  async newChat() {
    const before = await this.state();
    const clicked = await this.b.eval(`(() => {
      const a = document.querySelector(${JSON.stringify(SEL.NEW_CHAT)});
      if (!a) return false;
      a.click();
      return true;
    })()`);
    if (!clicked) {
      // SPA may have re-rendered the sidebar; fall back to reloading /app.
      await this.b.navigate(`${SITE}${GEMINI_APP_PATH}`);
      await this.waitEditor(60000);
      return;
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await sleep(350);
      const st = await this.state().catch(() => null);
      if (st && st.path === '/gemini.google.com/app' && st.editor) {
        // New chat keeps the previous messages in the DOM (scrolled away); nothing more to wait for.
        return;
      }
    }
    await this.b.navigate(`${SITE}${GEMINI_APP_PATH}`);
    await this.waitEditor(60000);
  }

  // The page banner shown when the car's Google account has no active subscription left
  // ("你的 Google AI Pro 订阅已到期" / "Your Google AI Pro subscription has expired").
  // Returns the matching snippet, or '' when the account still has VIP.
  async vipExpired() {
    const text = await this.b.eval('document.body ? (document.body.innerText || "") : ""');
    const re = /(订阅已到期|订阅已过期|订阅已经到期|订阅已结束|subscription\s+(?:has\s+)?(?:expired|ended)|subscription\s+expired)/i;
    const m = re.exec(text || '');
    if (!m) return '';
    return String(text).slice(Math.max(0, m.index - 24), m.index + m[0].length + 24).replace(/\s+/g, ' ').trim();
  }

  // model.mode: a keyword of the mode picker entry, e.g. '自动' / '氦' / 'Neon' / 'Carbon'.
  // Returns { ok, reason?, current? }: ok is only true once the picker really shows the mode.
  async selectMode(keyword) {
    if (!keyword) return { ok: true };
    const opener = await this.b.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(SEL.MODE_OPEN)});
      if (!el) return null;
      const cur = (el.innerText || '').trim();
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      if (cur.includes(${JSON.stringify(keyword)})) return { already: true, cur };
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), cur };
    })()`);
    if (!opener) return { ok: false, reason: 'no-picker', current: '' };
    if (opener.already) return { ok: true, current: opener.cur };
    await this.b.clickPoint(opener.x, opener.y);
    await sleep(700);
    const item = await this.b.waitFor(`(() => {
      const items = [...document.querySelectorAll(${JSON.stringify(SEL.MENU_ITEM)})];
      const hit = items.find(e => (e.innerText || '').includes(${JSON.stringify(keyword)}));
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return {
        x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
        disabled: hit.getAttribute('aria-disabled') === 'true' || hit.classList.contains('disabled') || !!hit.disabled,
        text: (hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
      };
    })()`, { timeoutMs: 6000, intervalMs: 250 }).catch(() => null);
    if (!item) {
      await this.b.pressKey('Escape');
      await sleep(200);
      return { ok: false, reason: 'option-missing', current: opener.cur };
    }
    if (item.disabled) {
      await this.b.pressKey('Escape');
      await sleep(200);
      return { ok: false, reason: 'option-disabled', current: opener.cur };
    }
    await this.b.clickPoint(item.x, item.y);
    await sleep(800);
    const now = await this.b.eval(`(() => { const el = document.querySelector(${JSON.stringify(SEL.MODE_OPEN)}); return el ? (el.innerText || '').trim() : ''; })()`).catch(() => '');
    if (now && String(now).includes(keyword)) return { ok: true, current: now };
    return { ok: false, reason: 'not-applied', current: now || opener.cur };
  }

  async focusEditor() {
    return this.b.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(SEL.EDITOR)});
      if (!el) return false;
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') el.select && el.select();
      return true;
    })()`);
  }

  async clearEditor() {
    await this.focusEditor();
    await this.b.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(SEL.EDITOR)});
      if (!el) return;
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return; }
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete');
    })()`);
  }

  async findSend(timeoutMs = 6000) {
    const labels = SEL.SEND_LABELS;
    return this.b.waitFor(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"]')];
      const labels = ${JSON.stringify(labels)};
      const hit = els.find(e => {
        const l = (e.getAttribute('aria-label') || '').trim();
        if (!labels.includes(l) || e.disabled) return false;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`, { timeoutMs, intervalMs: 200 });
  }

  // Type the prompt (CDP Input.insertText = trusted input), click send, and verify the turn
  // actually started; retries the click (or Enter) when the SPA is still re-rendering.
  async sendPrompt(text, { baseline = 0 } = {}) {
    const head = text.trim().slice(0, 12);
    const check = `(() => {
      const ed = document.querySelector(${JSON.stringify(SEL.EDITOR)});
      if (!ed) return null;
      const edText = (ed.innerText || ed.value || '').trim();
      const vis = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const gen = [...document.querySelectorAll(${JSON.stringify(SEL.STOP)})].some(vis);
      const models = document.querySelectorAll('model-response').length || document.querySelectorAll('[data-test-id="model-response"]').length;
      return (gen || models > ${Number(baseline) || 0}) ? { gen, models } : null;
    })()`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = await this.b.eval(`(() => { const el = document.querySelector(${JSON.stringify(SEL.EDITOR)}); return el ? (el.innerText || el.value || '') : null; })()`);
      if (cur === null) throw new BrowserError('找不到 Gemini 输入框', 'no-editor');
      if (!cur.includes(head)) {
        // Select whatever is in the composer first, so a leftover draft is replaced, not appended to.
        await this.focusEditor();
        await this.b.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(SEL.EDITOR)});
          if (!el) return;
          if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') { el.select(); return; }
          const sel = window.getSelection();
          const r = document.createRange();
          r.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(r);
        })()`);
        await sleep(120);
        await this.b.cdp.send('Input.insertText', { text });
        await sleep(450);
      }
      const send = await this.findSend(6000).catch(() => null);
      if (send) {
        await this.b.clickPoint(send.x, send.y);
      } else {
        await this.focusEditor();
        await this.b.pressKey('Enter');
      }
      const started = await this.b.waitFor(check, { timeoutMs: 4000, intervalMs: 250 }).catch(() => null);
      if (started) return started;
      // Debug info: what sits at the click point, and a screenshot next to the browser profile.
      try {
        const dbg = await this.b.eval(`(() => {
          const el = ${send ? `document.elementFromPoint(${send.x}, ${send.y})` : 'null'};
          const ed = document.querySelector(${JSON.stringify(SEL.EDITOR)});
          const desc = n => n ? n.tagName + '.' + String(n.className || '').slice(0, 40) + ' aria=' + (n.getAttribute('aria-label') || '') : 'null';
          return JSON.stringify({
            point: desc(el),
            closestButton: el && el.closest('button') ? desc(el.closest('button')) : 'null',
            editorText: ed ? (ed.innerText || ed.value || '').slice(0, 40) : 'null',
            active: desc(document.activeElement),
            buttons: [...document.querySelectorAll('button,[role="button"]')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && /发送|Send|提交/.test(e.getAttribute('aria-label') || ''); }).map(e => { const r = e.getBoundingClientRect(); return (e.getAttribute('aria-label') || '') + '@' + Math.round(r.x + r.width / 2) + ',' + Math.round(r.y + r.height / 2) + ' dis=' + e.disabled; })
          });
        })()`);
        this.log(`send debug (attempt ${attempt + 1}): ${dbg}`);
      } catch { /* ignore */ }
      if (attempt === 0) {
        try {
          const shot = await this.b.cdp.send('Page.captureScreenshot', { format: 'png' });
          const file = path.join(this.b.profileDir || os.tmpdir(), `send-fail-${Date.now()}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
          this.log(`send failure screenshot: ${file}`);
        } catch { /* ignore */ }
      }
      this.log(`send attempt ${attempt + 1} did not start a reply; retrying`);
      await sleep(500);
    }
    throw new BrowserError('消息没有发出去（点击发送后 Gemini 没有开始回复）', 'not-sent');
  }

  // Poll the last <model-response> until generation ends; streams deltas through onDelta.
  async collect({ baseline, onDelta, timeoutMs = 300000, stallMs = 45000 } = {}) {
    const started = Date.now();
    let lastText = '';
    let stable = 0;
    let lastChange = Date.now();
    let sawGenerating = false;
    let lastState = null;
    while (Date.now() - started < timeoutMs) {
      await sleep(350);
      let st;
      try {
        st = await this.state();
      } catch {
        // navigation / re-render in flight; retry until deadline
        continue;
      }
      lastState = st;
      if (!st.path.startsWith('/gemini.google.com')) {
        throw new BrowserError(`对话过程中页面跳转到了 ${st.path}（车位会话可能已失效或额度用尽）`, 'session');
      }
      if (st.generating) {
        sawGenerating = true;
        lastChange = Date.now();
      }
      if (st.generating && st.models <= baseline) {
        // Response placeholder not created yet.
        continue;
      }
      const text = st.models > baseline ? st.text : '';
      if (text && text !== lastText) {
        if (text.startsWith(lastText)) {
          if (onDelta) await onDelta(text.slice(lastText.length));
          lastText = text;
        } else {
          // The app rewrote earlier text (placeholder swapped out, layout shift): emit only the tail
          // past the longest common prefix.
          let p = 0;
          const max = Math.min(lastText.length, text.length);
          while (p < max && lastText.charCodeAt(p) === text.charCodeAt(p)) p++;
          const tail = text.slice(p);
          if (tail && onDelta) await onDelta(tail);
          lastText = text;
        }
        stable = 0;
        lastChange = Date.now();
        continue;
      }
      if (text) {
        stable += 1;
        if (!st.generating && stable >= 2) return lastText;
        if (!sawGenerating && stable >= 4 && !st.generating) return lastText;
        // The classic UI sometimes leaves the stop button up for a minute after the last token;
        // once the text has not moved for a while, treat the answer as finished.
        if (st.generating && stable >= 14 && Date.now() - lastChange > 9000) return lastText;
      } else if (st.models > baseline && !st.generating) {
        stable += 1;
        // Could be an empty/blocked answer; give it a moment then surface what the page says.
        if (stable >= 8) {
          const body = await this.b.eval('document.body.innerText.slice(0, 400)').catch(() => '');
          throw new BrowserError(`Gemini 没有返回正文：${String(body).replace(/\s+/g, ' ').slice(0, 200)}`, 'empty');
        }
      }
      if (!st.generating && sawGenerating && Date.now() - lastChange > stallMs) return lastText;
    }
    if (lastText) return lastText;
    const where = lastState ? `（页面 ${lastState.path}，生成中=${lastState.generating}，消息数=${lastState.models}）` : '';
    throw new BrowserError(`等待 Gemini 回复超时${where}`, 'timeout');
  }
}
