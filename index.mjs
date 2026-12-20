// magpie-gemini-relay — a Magpie provider for the "Claude 拼车站" Gemini fleet
// (https://aa.claudechn.com/gemini): log in with the site account, pick a Gemini car (车位),
// and use the relayed Gemini web app as an OpenAI-compatible model through a local backend.
import { normalizeBaseURL, settings, credentials, listModels, forward, makeOpenAIError, UNREACHABLE_HEADER, PLUGIN_ICON } from './lib/backend.mjs';
import { ensureBackend, localBackend, localSetup, probeBackend, stopBackend } from './lib/native.mjs';
import { SITE } from './lib/relay.mjs';
import { t, labelFields, messageFields } from './lib/i18n.mjs';

const ID = 'gemini-relay';
const PROVIDER_NAME = 'Gemini 拼车站';
const PORTAL_URL = `${SITE}/gemini`;

function requestURL(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function isChatCompletion(input) {
  try {
    return new URL(requestURL(input)).pathname.endsWith('/chat/completions');
  } catch {
    return false;
  }
}

// Same as forward(), but starts the managed local backend and retries once when it is down.
async function forwardManaged(input, init, getAuth, opts) {
  const spare = input instanceof Request ? input.clone() : input;
  let res = await forward(input, init, getAuth, opts);
  if (res.headers.get(UNREACHABLE_HEADER) !== 'unreachable') return res;
  let c;
  try {
    c = credentials(await getAuth(), opts);
  } catch {
    return res;
  }
  const local = managedBackend(c.baseURL, c.key);
  if (!local) return res;
  try {
    await ensureBackend();
  } catch {
    return res;
  }
  return forward(spare, init, getAuth, opts);
}

function managedBackend(baseURL, key) {
  const local = localBackend();
  if (!local) return null;
  return local.baseURL === baseURL && (!key || local.apiKey === key) ? local : null;
}

async function adminCall(setup, path, body) {
  let res;
  try {
    res = await fetch(`${setup.origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${setup.apiKey}` },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(120000)
    });
  } catch (err) {
    throw new Error(t(`Could not reach the local backend: ${err?.message || err}`, `连不上本地后端：${err?.message || err}`));
  }
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const msg = data?.error?.message || data?.msg || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function looksLikeCookie(text) {
  const s = String(text || '');
  return /ws_session=/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
}

function signInFor(local, status) {
  const account = status?.account || status?.email || '';
  return {
    type: 'success',
    key: local.apiKey,
    metadata: {
      baseURL: local.baseURL,
      ...(account ? { account, email: status?.email || account } : {}),
      ...(status?.carId ? { carId: status.carId } : {})
    }
  };
}

async function finalizeSignIn() {
  const local = await ensureBackend();
  const health = await probeBackend(local, 3000);
  const status = health?.signedIn ? health : await adminCall(local, '/admin/status').catch(() => ({}));
  if (!status?.signedIn) {
    throw new Error(t('Sign-in did not stick: the local backend has no portal session.', '登录没有生效：本地后端里没有拼车站会话，请重试。'));
  }
  return signInFor(local, status);
}

function browserLoginSteps() {
  return [
    t('1. A dedicated Chromium window (the plugin\'s own browser profile) opens at the site\'s login page.',
      '1. 插件会自动弹出一个专用 Chromium 窗口（独立配置目录），并打开拼车站登录页。'),
    t(`2. Log in there with your ${SITE.replace('https://', '')} account (the one with a Gemini membership).`,
      `2. 请在这个窗口里登录 ${SITE.replace('https://', '')} 账号（有 Gemini 通行状态的那个账号）。`),
    t('3. When you see the Gemini 车队 page, come back here and submit this step (type ok or leave it — the plugin reads the session from the browser itself).',
      '3. 看到「Gemini 车队 / 通行状态」页面后，回到这里直接提交（下面随便填 ok 或留空都行，插件会自己去浏览器里读登录态）。'),
    t('4. The plugin picks the Gemini car with the most remaining quota and enters it automatically.',
      '4. 插件会自动挑一个剩余额度最多的 Gemini 车位进入，并把车位会话保存在本机。'),
    t('The session and cookies stay in this computer\'s plugin data directory (~/.local/share/magpie-gemini-relay).',
      '登录态与 Cookie 只保存在本机的插件数据目录（~/.local/share/magpie-gemini-relay），不会发到别处。')
  ].join('\n');
}

function cookiePasteSteps() {
  return [
    t(`1. In the browser where you are already logged in to ${SITE.replace('https://', '')}, press F12 → Application (应用) → Cookies → ${SITE.replace('https://', '')}.`,
      `1. 在已登录 ${SITE.replace('https://', '')} 的浏览器里按 F12 → Application（应用）→ Cookies → ${SITE.replace('https://', '')}。`),
    t('2. Copy the value of the `ws_session` cookie (a UUID, httpOnly).',
      '2. 找到 `ws_session` 这一行，复制它的值（一串 UUID）。'),
    t('3. Paste it below and submit — either the raw value, `ws_session=…`, or a whole Cookie header.',
      '3. 粘贴到下面提交：只贴值、贴 `ws_session=…`、或整行 Cookie 都可以。'),
    t('4. The plugin enters a Gemini car for you; no browser window is needed for this sign-in.',
      '4. 插件会自动进入一个 Gemini 车位；这种方式不需要弹浏览器窗口登录。')
  ].join('\n');
}

export const GeminiRelayPlugin = async (_input, options = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    settings(options);
  }
  const opts = settings(options);

  if (localBackend()) {
    ensureBackend().catch(err => console.error(`[${ID}] could not start the local backend: ${err.message}`));
  }

  const cookiePrompt = {
    type: 'text',
    key: 'cookie',
    ...messageFields('Paste the ws_session cookie (value, ws_session=…, or Cookie header)', '粘贴 ws_session Cookie（值、ws_session=… 或整行 Cookie）'),
    placeholder: 'ws_session=…'
  };

  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[ID] ??= { name: PROVIDER_NAME, npm: '@ai-sdk/openai-compatible', api: opts.baseURL, models: {} };
    },
    auth: {
      provider: ID,
      icon: PLUGIN_ICON,
      maxConcurrency: 1,
      methods: [{
        type: 'oauth',
        ...labelFields('Sign in to the Gemini fleet (recommended, opens a browser window)', '登录拼车站 Gemini 车队（推荐 · 自动打开浏览器）'),
        prompts: [],
        async authorize() {
          let local;
          try {
            local = await ensureBackend();
            await adminCall(local, '/admin/open-browser');
          } catch (err) {
            return { type: 'failed', error: t(`Could not open the login browser: ${err.message}`, `打不开登录浏览器：${err.message}`) };
          }
          return {
            // No url: the dedicated Chromium was already opened by the backend.
            url: '',
            method: 'code',
            instructions: browserLoginSteps(),
            async callback(code) {
              let result;
              try {
                const backend = await ensureBackend();
                if (looksLikeCookie(code)) {
                  result = await adminCall(backend, '/admin/import', { cookie: String(code) });
                } else {
                  result = await adminCall(backend, '/admin/import-from-browser');
                }
              } catch (err) {
                return { type: 'failed', error: err.message };
              }
              if (!result?.signedIn) {
                return { type: 'failed', error: t('The browser is not signed in to the portal yet. Log in in the opened window, then submit again.', '浏览器里还没有登录拼车站。请在弹出的窗口里登录后重新提交。') };
              }
              return finalizeSignIn();
            }
          };
        }
      }, {
        type: 'oauth',
        ...labelFields('Paste ws_session cookie (already signed in elsewhere)', '粘贴 ws_session Cookie（已有登录态）'),
        prompts: [cookiePrompt],
        ask(inputs) {
          return inputs && 'cookie' in inputs ? null : cookiePrompt;
        },
        async authorize(inputs) {
          const raw = String(inputs?.cookie || '').trim();
          if (!raw) return { type: 'failed', error: t('Paste the ws_session cookie first.', '请先粘贴 ws_session Cookie。') };
          try {
            const local = await ensureBackend();
            const result = await adminCall(local, '/admin/import', { cookie: raw });
            if (!result?.signedIn) throw new Error(t('Cookie was rejected.', 'Cookie 没有被接受。'));
            return { url: '', method: 'auto', instructions: '', callback: async () => finalizeSignIn() };
          } catch (err) {
            return { type: 'failed', error: err.message };
          }
        }
      }, {
        type: 'api',
        ...labelFields('Connect an existing backend (custom address + API key)', '连接已有后端（自定义地址 + API key）'),
        placeholder: 'Backend API key',
        prompts: [{
          type: 'text',
          key: 'baseURL',
          ...messageFields('Backend OpenAI base URL (blank: plugin default)', '后端的 OpenAI 地址（留空则用插件默认值）'),
          placeholder: opts.baseURL,
          validate: value => {
            try {
              normalizeBaseURL(value || opts.baseURL, opts);
            } catch (e) {
              return e.message;
            }
          }
        }, {
          type: 'text',
          key: 'apiKey',
          ...messageFields('Backend API key (from config.json apiKey in the plugin data directory)', '后端 API 密钥（插件数据目录 config.json 里的 apiKey）'),
          placeholder: 'relay-…',
          validate: value => (value && String(value).trim() ? undefined : 'API key must not be empty')
        }],
        authorize: async inputs => {
          const key = String(inputs?.apiKey || inputs?.key || '').trim();
          if (!key) return { type: 'failed', error: t('API key must not be empty', 'API 密钥不能为空') };
          return { type: 'success', key, metadata: { baseURL: normalizeBaseURL(inputs?.baseURL || opts.baseURL, opts) } };
        }
      }],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return {};
        const c = credentials(auth, opts);
        return {
          apiKey: c.key,
          baseURL: c.baseURL,
          fetch: (input, init) => forwardManaged(input, init, getAuth, opts)
        };
      },
      // Usage card: the 5-hour and weekly quota of the entered Gemini car, from the portal's car list.
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') {
          return { error: t('Gemini relay is not signed in yet', 'Gemini 拼车站还没有登录'), windows: [], signIn: 'kept' };
        }
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        const local = managedBackend(c.baseURL, c.key);
        if (!local) {
          return {
            error: t('Usage can only be read from the local backend this plugin manages.', '只能读取插件自己管理的本地后端的额度（连接已有后端时读不到）'),
            windows: [], signIn: 'kept'
          };
        }
        let u;
        const readUsage = async () => {
          const res = await fetch(`${c.baseURL}/usage`, {
            headers: { authorization: `Bearer ${c.key}` },
            signal: AbortSignal.timeout(60000)
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        };
        try {
          u = await readUsage();
        } catch {
          // The managed local backend stops when Magpie quits; bring it back for the usage card.
          try {
            await ensureBackend();
            u = await readUsage();
          } catch (err2) {
            return { error: t(`Could not read usage: ${err2?.message || err2}`, `读取额度失败：${err2?.message || err2}`), windows: [], signIn: 'kept' };
          }
        }
        const windows = [];
        const cur = u.usage?.currentUsed;
        const week = u.usage?.weeklyUsed;
        if (typeof cur === 'number') {
          const w = { name: '5 hours', used: Math.min(100, Math.round(cur)), span: 5 * 3600 };
          if (u.usage.currentResetAt) w.resetsAt = u.usage.currentResetAt;
          windows.push(w);
        }
        if (typeof week === 'number') {
          const w = { name: '7 days', used: Math.min(100, Math.round(week)), span: 7 * 24 * 3600 };
          if (u.usage.weeklyResetAt) w.resetsAt = u.usage.weeklyResetAt;
          windows.push(w);
        }
        if (!windows.length) {
          return {
            user: u.account || '',
            error: t('No Gemini car is entered yet, so there is no quota to show.', '还没有进入 Gemini 车位，暂时读不到额度。'),
            windows: [], signIn: 'kept'
          };
        }
        return { user: `${u.account || ''}${u.carId ? ` · ${u.carId}` : ''}`, windows, signIn: 'kept' };
      }
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== 'api') return provider.models;
        const c = credentials(auth, opts);
        try {
          return await listModels(c, opts);
        } catch (err) {
          if (!err.unreachable || !managedBackend(c.baseURL, c.key)) throw err;
          await ensureBackend();
          return listModels(c, opts);
        }
      }
    }
  };
};

export { stopBackend };
export default GeminiRelayPlugin;
