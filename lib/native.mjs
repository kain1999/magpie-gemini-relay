// Local backend lifecycle for the Magpie plugin side: paths, probes, detached start/stop.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, loadConfig, configPath, ensureDataDir } from './state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(HERE, 'server.mjs');

export function relaySetup() {
  const dir = dataDir();
  const cfg = loadConfig(dir);
  const origin = `http://127.0.0.1:${cfg.port}`;
  return {
    dir,
    port: cfg.port,
    apiKey: cfg.apiKey,
    origin,
    baseURL: `${origin}/v1`
  };
}

// The backend has been set up before when config.json exists on disk.
export function localBackend() {
  try {
    if (!fs.existsSync(configPath())) return null;
  } catch {
    return null;
  }
  return relaySetup();
}

export function localSetup() {
  ensureDataDir();
  return relaySetup();
}

export async function probeBackend(setup = relaySetup(), timeoutMs = 1500) {
  try {
    const res = await fetch(`${setup.origin}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const j = await res.json();
    if (j?.name !== 'magpie-gemini-relay') return null;
    return j;
  } catch {
    return null;
  }
}

function spawnBackend(setup) {
  const node = process.env.GEMINI_RELAY_NODE || process.execPath;
  const logFile = path.join(setup.dir, 'backend.log');
  let out = 'ignore';
  try {
    out = fs.openSync(logFile, 'a');
  } catch { /* ignore */ }
  const child = spawn(node, [SERVER_ENTRY], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: { ...process.env, GEMINI_RELAY_DATA_DIR: setup.dir }
  });
  child.on('error', (err) => console.error(`[gemini-relay] backend spawn error: ${err.message}`));
  child.unref();
  return child;
}

// Make sure the local backend is running; starts it detached when needed.
export async function ensureBackend({ timeoutMs = 20000 } = {}) {
  const setup = localSetup();
  const alive = await probeBackend(setup);
  if (alive) return setup;
  try {
    if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`找不到后端入口 ${SERVER_ENTRY}`);
  } catch (err) {
    throw new Error(`本地后端不可用：${err.message}`);
  }
  spawnBackend(setup);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 300));
    if (await probeBackend(setup, 1000)) return setup;
  }
  throw new Error(`本地后端在 ${Math.round(timeoutMs / 1000)} 秒内没有启动（日志：${path.join(setup.dir, 'backend.log')}）`);
}

export async function stopBackend() {
  const setup = relaySetup();
  try {
    await fetch(`${setup.origin}/admin/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${setup.apiKey}` },
      signal: AbortSignal.timeout(3000)
    });
  } catch { /* already down */ }
  try {
    const pid = Number(fs.readFileSync(path.join(setup.dir, 'server.pid'), 'utf8').trim());
    if (pid > 0) {
      try { process.kill(pid); } catch { /* gone */ }
    }
  } catch { /* no pid file */ }
  try { fs.unlinkSync(path.join(setup.dir, 'server.pid')); } catch { /* ignore */ }
}

export { SERVER_ENTRY };
