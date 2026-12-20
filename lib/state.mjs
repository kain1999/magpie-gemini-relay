// On-disk state shared by the local backend and the Magpie plugin side.
//   <dataDir>/config.json   port, apiKey, browser settings, preferred car …
//   <dataDir>/session.json  portal cookies (ws_session / ws_gemini_chat) and the entered car
//   <dataDir>/chrome-profile/  dedicated Chromium profile (keeps the portal login)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_ID = 'magpie-gemini-relay';
export const DEFAULT_PORT = 8085;
export const DEFAULT_CDP_PORT = 9334;

export function dataDir() {
  const fromEnv = process.env.GEMINI_RELAY_DATA_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.local', 'share', APP_ID);
}

export function ensureDataDir(dir = dataDir()) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function configPath(dir = dataDir()) {
  return path.join(dir, 'config.json');
}

export function sessionPath(dir = dataDir()) {
  return path.join(dir, 'session.json');
}

function freshApiKey() {
  return `relay-${crypto.randomBytes(24).toString('base64url')}`;
}

export function defaultConfig() {
  const dir = dataDir();
  const port = Number(process.env.GEMINI_RELAY_PORT) || DEFAULT_PORT;
  const cdpPort = Number(process.env.GEMINI_RELAY_CDP_PORT) || DEFAULT_CDP_PORT;
  return {
    port,
    apiKey: freshApiKey(),
    browser: {
      port: cdpPort,
      executable: '',
      headless: true,
      profileDir: path.join(dir, 'chrome-profile')
    },
    preferredCar: '',
    // FREE cars are Google accounts without VIP (some models/modes unusable there): skip them.
    allowFreeCars: false,
    // A car whose page showed an expired subscription is skipped for this many hours.
    badCarTtlHours: 12,
    responseTimeoutMs: 300000
  };
}

function mergeConfig(base, loaded) {
  const out = { ...base, ...(loaded && typeof loaded === 'object' ? loaded : {}) };
  out.browser = { ...base.browser, ...(loaded?.browser && typeof loaded.browser === 'object' ? loaded.browser : {}) };
  if (typeof out.port !== 'number' || !Number.isInteger(out.port) || out.port <= 0) out.port = base.port;
  if (typeof out.apiKey !== 'string' || out.apiKey.length < 8) out.apiKey = base.apiKey;
  if (typeof out.browser.port !== 'number' || !Number.isInteger(out.browser.port) || out.browser.port <= 0) out.browser.port = base.browser.port;
  if (typeof out.browser.headless !== 'boolean') out.browser.headless = true;
  if (typeof out.allowFreeCars !== 'boolean') out.allowFreeCars = false;
  if (typeof out.badCarTtlHours !== 'number' || !(out.badCarTtlHours > 0)) out.badCarTtlHours = base.badCarTtlHours;
  if (typeof out.responseTimeoutMs !== 'number' || out.responseTimeoutMs < 30000) out.responseTimeoutMs = base.responseTimeoutMs;
  return out;
}

export function loadConfig(dir = dataDir()) {
  ensureDataDir(dir);
  const file = configPath(dir);
  let loaded = null;
  try {
    loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* first run or damaged file: recreate below */ }
  const base = defaultConfig();
  const cfg = mergeConfig(base, loaded);
  if (!loaded || loaded.apiKey !== cfg.apiKey || loaded.port !== cfg.port) {
    try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 }); } catch { /* ignore */ }
  }
  return cfg;
}

export function saveConfig(patch, dir = dataDir()) {
  const cur = loadConfig(dir);
  const next = mergeConfig(defaultConfig(), {
    ...cur,
    ...patch,
    browser: { ...cur.browser, ...(patch?.browser || {}) }
  });
  fs.writeFileSync(configPath(dir), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

export function loadSession(dir = dataDir()) {
  try {
    const s = JSON.parse(fs.readFileSync(sessionPath(dir), 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

export function saveSession(session, dir = dataDir()) {
  ensureDataDir(dir);
  fs.writeFileSync(sessionPath(dir), JSON.stringify(session, null, 2) + '\n', { mode: 0o600 });
  return session;
}

export function clearSession(dir = dataDir()) {
  try { fs.unlinkSync(sessionPath(dir)); } catch { /* already gone */ }
}
