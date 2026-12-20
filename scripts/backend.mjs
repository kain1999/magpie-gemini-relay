#!/usr/bin/env node
// CLI for the local magpie-gemini-relay backend.
//   node scripts/backend.mjs start | stop | restart | status | open
//   node scripts/backend.mjs login <account> <password>
//   node scripts/backend.mjs import <ws_session cookie>
//   node scripts/backend.mjs enter [carId]
//   node scripts/backend.mjs logout
//   node scripts/backend.mjs usage
//   node scripts/backend.mjs chat <prompt> [model]
import { ensureBackend, stopBackend, localSetup, probeBackend } from '../lib/native.mjs';

const [, , cmd = 'status', ...args] = process.argv;

async function admin(setup, path, body) {
  const res = await fetch(`${setup.origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${setup.apiKey}` },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data;
}

const print = obj => console.log(JSON.stringify(obj, null, 2));

async function main() {
  if (cmd === 'start') {
    const s = await ensureBackend();
    print({ started: true, ...s, health: await probeBackend(s) });
  } else if (cmd === 'stop') {
    await stopBackend();
    print({ stopped: true });
  } else if (cmd === 'restart') {
    await stopBackend();
    const s = await ensureBackend();
    print({ restarted: true, ...s, health: await probeBackend(s) });
  } else if (cmd === 'status') {
    const s = localSetup();
    const health = await probeBackend(s);
    print({ setup: s.dir, origin: s.origin, running: !!health, health: health || null });
  } else if (cmd === 'open') {
    const s = await ensureBackend();
    print(await admin(s, '/admin/open-browser'));
  } else if (cmd === 'login') {
    const [account, password] = args;
    if (!account || !password) {
      console.error('用法: node scripts/backend.mjs login <account> <password>');
      process.exit(2);
    }
    const s = await ensureBackend();
    print(await admin(s, '/admin/login', { account, password }));
  } else if (cmd === 'import') {
    const cookie = args.join(' ');
    if (!cookie) {
      console.error('用法: node scripts/backend.mjs import <ws_session cookie>');
      process.exit(2);
    }
    const s = await ensureBackend();
    print(await admin(s, '/admin/import', { cookie }));
  } else if (cmd === 'enter') {
    const s = await ensureBackend();
    print(await admin(s, '/admin/enter', { carId: args[0] || '', force: true }));
  } else if (cmd === 'logout') {
    const s = await ensureBackend();
    print(await admin(s, '/admin/logout'));
  } else if (cmd === 'usage') {
    const s = await ensureBackend();
    const res = await fetch(`${s.origin}/v1/usage`, { headers: { authorization: `Bearer ${s.apiKey}` } });
    print(await res.json());
  } else if (cmd === 'chat') {
    const prompt = args.join(' ');
    if (!prompt) {
      console.error('用法: node scripts/backend.mjs chat <prompt> [model]');
      process.exit(2);
    }
    const s = await ensureBackend();
    const res = await fetch(`${s.origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.apiKey}` },
      body: JSON.stringify({ model: 'gemini-auto', stream: true, messages: [{ role: 'user', content: prompt }] })
    });
    if (!res.ok) {
      console.error('HTTP', res.status, await res.text());
      process.exit(1);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let out = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = event.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        const payload = line.slice(6).trim();
        if (payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          const piece = j.choices?.[0]?.delta?.content;
          if (piece) { out += piece; process.stdout.write(piece); }
          if (j.error) console.error('\n[error]', j.error.message);
        } catch { /* ignore */ }
      }
    }
    process.stdout.write('\n');
  } else {
    console.error(`未知命令：${cmd}`);
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('错误：', err?.message || err);
  process.exit(1);
});
