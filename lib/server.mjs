// Local OpenAI-compatible backend for the relayed Gemini web app (aa.claudechn.com).
// Started detached by the Magpie plugin (or `node lib/server.mjs`), listens on 127.0.0.1.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, dataDir, ensureDataDir } from './state.mjs';
import { Engine, RelayError, MODELS, messagesToPrompt, resolveModel } from './engine.mjs';
import { PortalError } from './relay.mjs';
import { BrowserError } from './browser.mjs';

const VERSION = '0.1.1';
const MAX_BODY = 16 * 1024 * 1024;

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  try { process.stdout.write(line + '\n'); } catch { /* ignore */ }
}

function json(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-key',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    ...extraHeaders
  });
  res.end(body);
}

function openaiError(res, status, message, { type, code, headers } = {}) {
  const errType = type || (status === 401 ? 'authentication_error' : status >= 500 ? 'api_error' : 'invalid_request_error');
  const extra = { ...(headers || {}) };
  if (status === 401) extra['x-magpie-sign-in'] = 'expired';
  json(res, status, { error: { message, type: errType, param: null, code: code || null } }, extra);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RelayError('请求体过大', { status: 413, code: 'too_large' });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new RelayError('请求体不是合法的 JSON', { status: 400, code: 'invalid_json' });
  }
}

function estimateTokens(text) {
  // Rough: CJK chars ≈ 1 token each, other bytes ≈ 4 chars per token.
  const s = String(text || '');
  let cjk = 0;
  for (const ch of s) if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
  const rest = s.length - cjk;
  return Math.max(1, Math.round(cjk + rest / 4));
}

function chunkText(text, size = 24) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    out.push(text.slice(i, i + size));
    i += size;
  }
  return out;
}

export function createServer({ dir = dataDir() } = {}) {
  ensureDataDir(dir);
  const cfg = loadConfig(dir);
  const engine = new Engine({ dir, log });
  let actualPort = cfg.port;

  const authorized = (req) => {
    const auth = req.headers.authorization || '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const key = bearer || String(req.headers['x-api-key'] || '').trim();
    return key && key === loadConfig(dir).apiKey;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type, x-api-key',
        'access-control-allow-methods': 'GET, POST, OPTIONS'
      });
      res.end();
      return;
    }

    try {
      if (path === '/health' && req.method === 'GET') {
        json(res, 200, { ok: true, name: 'magpie-gemini-relay', version: VERSION, pid: process.pid, port: actualPort, ...engine.status() });
        return;
      }
      if (path === '/' && req.method === 'GET') {
        json(res, 200, { name: 'magpie-gemini-relay', version: VERSION, signedIn: engine.status().signedIn });
        return;
      }

      // Everything below needs the local API key.
      if (!authorized(req)) {
        openaiError(res, 401, 'Unauthorized: 需要本地 API key（在插件数据目录 config.json 的 apiKey）', { code: 'invalid_api_key' });
        return;
      }

      if (path === '/v1/models' && req.method === 'GET') {
        const created = Math.floor(Date.now() / 1000);
        json(res, 200, {
          object: 'list',
          data: MODELS.map(m => ({ id: m.id, object: 'model', created, owned_by: 'gemini-relay', name: m.name, description: m.hint }))
        });
        return;
      }

      if (path === '/v1/usage' && req.method === 'GET') {
        const u = await engine.usage();
        json(res, 200, u);
        return;
      }

      if (path === '/v1/chat/completions' && req.method === 'POST') {
        await handleChat(req, res, engine);
        return;
      }

      // ---- admin ----
      if (path === '/admin/status' && req.method === 'GET') {
        const u = await engine.usage().catch(err => ({ error: err.message }));
        json(res, 200, { ...engine.status(), ...u });
        return;
      }
      if (path === '/admin/login' && req.method === 'POST') {
        const body = await readBody(req);
        json(res, 200, await engine.login(body.account, body.password));
        return;
      }
      if (path === '/admin/import' && req.method === 'POST') {
        const body = await readBody(req);
        json(res, 200, await engine.importCookie(body.cookie || body.wsSession || ''));
        return;
      }
      if (path === '/admin/open-browser' && req.method === 'POST') {
        json(res, 200, await engine.openPortal());
        return;
      }
      if (path === '/admin/import-from-browser' && req.method === 'POST') {
        json(res, 200, await engine.importFromBrowser());
        return;
      }
      if (path === '/admin/enter' && req.method === 'POST') {
        const body = await readBody(req);
        const carId = await engine.enterCar({ force: body.force !== false, carId: body.carId || '' });
        json(res, 200, { ok: true, carId, ...engine.status() });
        return;
      }
      if (path === '/admin/logout' && req.method === 'POST') {
        json(res, 200, await engine.logout());
        return;
      }
      if (path === '/admin/shutdown' && req.method === 'POST') {
        json(res, 200, { ok: true });
        setTimeout(() => { try { server.close(); } catch { /* ignore */ } process.exit(0); }, 100);
        return;
      }

      openaiError(res, 404, `未知接口：${req.method} ${path}`, { type: 'invalid_request_error', code: 'not_found' });
    } catch (err) {
      const mapped = mapError(err);
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      openaiError(res, mapped.status, mapped.message, { code: mapped.code });
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // Another instance is probably already serving this port; let the caller's /health probe decide.
      log(`port ${cfg.port} already in use: ${err.message}`);
      const healthUrl = `http://127.0.0.1:${cfg.port}/health`;
      fetch(healthUrl, { signal: AbortSignal.timeout(2000) }).then(r => r.json()).then(j => {
        if (j && j.name === 'magpie-gemini-relay') {
          log('another magpie-gemini-relay backend is already running; exiting');
          process.exit(0);
        }
        process.exit(1);
      }).catch(() => process.exit(1));
      return;
    }
    log('server error', err.message);
    process.exit(1);
  });

  server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ } });

  return {
    server,
    engine,
    listen(port = cfg.port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          actualPort = server.address().port;
          resolve(actualPort);
        });
      });
    }
  };
}

function mapError(err) {
  if (err instanceof RelayError) return { status: err.status || 502, code: err.code, message: err.message };
  if (err instanceof PortalError) return { status: err.auth ? 401 : 502, code: err.auth ? 'auth' : 'portal', message: err.message };
  if (err instanceof BrowserError) return { status: err.code === 'timeout' ? 504 : 502, code: err.code, message: err.message };
  const msg = String(err?.message || err);
  return { status: 502, code: 'upstream', message: msg };
}

function failureMessage(status, code, message) {
  // Friendly hints for the common failures.
  if (status === 401 || code === 'auth' || code === 'session') {
    return `拼车站登录或车位会话已失效：${message}。请在 Magpie 里重新登录 Gemini 拼车站。`;
  }
  if (code === 'quota') return message;
  return message;
}

async function handleChat(req, res, engine) {
  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RelayError('请求体必须是 JSON 对象', { status: 400, code: 'invalid_body' });
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw new RelayError('messages 不能为空', { status: 400, code: 'invalid_messages' });
  }
  const prompt = messagesToPrompt(body.messages);
  if (!prompt.trim()) throw new RelayError('messages 里没有可用文本', { status: 400, code: 'invalid_messages' });

  const cfg = engine.config();
  const target = resolveModel(body.model);
  const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const modelId = body.model || target.id;
  const stream = body.stream === true || String(body.stream || '').toLowerCase() === 'true';
  const startedAt = Date.now();
  log(`chat start model=${modelId} stream=${stream} promptChars=${prompt.length}`);

  if (!stream) {
    let result;
    try {
      result = await engine.chat({ model: target.id, prompt, timeoutMs: cfg.responseTimeoutMs });
    } catch (err) {
      const m = mapError(err);
      log(`chat failed after ${Date.now() - startedAt}ms: ${m.status} ${m.code} ${m.message.slice(0, 200)}`);
      openaiError(res, m.status, failureMessage(m.status, m.code, m.message), { code: m.code });
      return;
    }
    log(`chat done in ${Date.now() - startedAt}ms chars=${(result.text || '').length}`);
    const text = result.text || '';
    const promptTokens = estimateTokens(prompt);
    const completionTokens = estimateTokens(text);
    json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
    });
    return;
  }

  // Streaming: hold the response until the first content arrives so that failures still
  // produce a proper JSON error status instead of a broken SSE stream.
  const gate = { sent: false, queue: [], finished: false, error: null };
  let wake = null;
  const notify = () => { if (wake) { const w = wake; wake = null; w(); } };
  const push = (piece) => { gate.queue.push(piece); notify(); };

  const run = engine.chat({
    model: target.id,
    prompt,
    timeoutMs: cfg.responseTimeoutMs,
    onDelta: (piece) => { if (piece) push(piece); }
  }).then(
    (result) => { gate.result = result; gate.finished = true; notify(); log(`chat stream done in ${Date.now() - startedAt}ms chars=${(result.text || '').length}`); },
    (err) => { gate.error = err; gate.finished = true; notify(); log(`chat stream failed after ${Date.now() - startedAt}ms: ${String(err?.message || err).slice(0, 200)}`); }
  );

  // Wait for the first event.
  while (!gate.queue.length && !gate.finished) {
    await new Promise(r => { wake = r; setTimeout(() => { if (wake === r) { wake = null; r(); } }, 2000); });
  }
  if (!gate.queue.length && gate.error) {
    const m = mapError(gate.error);
    openaiError(res, m.status, failureMessage(m.status, m.code, m.message), { code: m.code });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*'
  });
  const send = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client gone */ } };
  const base = { id, object: 'chat.completion.chunk', created, model: modelId };
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });

  let sentText = '';
  let aborted = false;
  req.on('close', () => { aborted = true; notify(); });

  const drain = async () => {
    while (gate.queue.length) {
      const piece = gate.queue.shift();
      sentText += piece;
      // Split large pieces so clients receive smooth incremental chunks.
      for (const part of piece.length > 48 ? chunkText(piece, 24) : [piece]) {
        send({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
        await new Promise(r => setTimeout(r, 5));
      }
    }
  };

  while (true) {
    await drain();
    if (aborted) break;
    if (gate.finished) {
      await drain();
      if (gate.error) {
        const m = mapError(gate.error);
        send({ error: { message: failureMessage(m.status, m.code, m.message), type: 'api_error', code: m.code } });
      }
      break;
    }
    await new Promise(r => { wake = r; setTimeout(() => { if (wake === r) { wake = null; r(); } }, 500); });
  }

  if (!aborted && !gate.error) {
    // If the page gave no deltas at all, fall back to the final text.
    if (!sentText && gate.result?.text) {
      for (const part of chunkText(gate.result.text, 24)) {
        send({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
      }
      sentText = gate.result.text;
    }
    const promptTokens = estimateTokens(prompt);
    const completionTokens = estimateTokens(sentText);
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } });
    try { res.write('data: [DONE]\n\n'); } catch { /* ignore */ }
  }
  try { res.end(); } catch { /* ignore */ }
  run.catch(() => {});
}

export async function startServer({ dir = dataDir(), log: logFn } = {}) {
  const inst = createServer({ dir });
  const port = await inst.listen(loadConfig(dir).port);
  try { fs.writeFileSync(path.join(dir, 'server.pid'), String(process.pid)); } catch { /* ignore */ }
  (logFn || log)(`magpie-gemini-relay backend listening on http://127.0.0.1:${port} (data ${dir})`);
  return { ...inst, port };
}

if (process.argv[1] && /server\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))) {
  startServer().catch((err) => {
    log('fatal', err?.stack || err?.message || String(err));
    process.exit(1);
  });
  process.on('uncaughtException', (err) => log('uncaughtException', err?.stack || err?.message || String(err)));
  process.on('unhandledRejection', (err) => log('unhandledRejection', err?.stack || err?.message || String(err)));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}
