'use strict';
// Мінімальна KV, сумісна з Upstash Redis REST: POST / з тілом ["GET", key] чи
// ["SET", key, value, "EX", sec] -> {"result": ...}. Помилки -> HTTP 400 {"error": ...}.
// Ігри використовують ТІЛЬКИ GET і SET ... EX; решта додана для діагностики.
//
// Дані в пам'яті, снапшот у JSON-файл (атомарний rename), щоб кімнати
// переживали рестарт сервісу. TTL кімнат = 24 год, тож втрата не критична.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const MAX_KEYS = 20000;          // захист від спаму випадковими кімнатами
const MAX_VALUE_BYTES = 100 * 1024;
const MAX_BODY_BYTES = 256 * 1024;
const SNAPSHOT_EVERY_MS = 15000;
const SWEEP_EVERY_MS = 60000;

function createKv({ file }) {
  const store = new Map(); // key -> { v: string, exp: number|null (ms) }
  let dirty = false;

  function load() {
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const now = Date.now();
      for (const [k, e] of Object.entries(raw)) {
        if (e && typeof e.v === 'string' && (e.exp == null || e.exp > now)) store.set(k, e);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('kv: не вдалось прочитати снапшот, стартую порожнім:', err.message);
    }
  }

  function flush() {
    if (!file || !dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(store)), { mode: 0o600 });
      fs.renameSync(tmp, file);
      dirty = false;
    } catch (err) {
      console.error('kv: помилка запису снапшота:', err.message);
    }
  }

  function sweep() {
    const now = Date.now();
    for (const [k, e] of store) if (e.exp != null && e.exp <= now) { store.delete(k); dirty = true; }
  }

  function live(key) {
    const e = store.get(key);
    if (!e) return null;
    if (e.exp != null && e.exp <= Date.now()) { store.delete(key); dirty = true; return null; }
    return e;
  }

  // Повертає значення "result"; кидає Error з повідомленням для {"error"}.
  function exec(cmd) {
    if (!Array.isArray(cmd) || cmd.length === 0) throw new Error('ERR invalid command');
    const name = String(cmd[0]).toUpperCase();
    switch (name) {
      case 'PING': return 'PONG';
      case 'GET': {
        if (cmd.length !== 2) throw new Error("ERR wrong number of arguments for 'get' command");
        const e = live(String(cmd[1]));
        return e ? e.v : null;
      }
      case 'SET': {
        if (cmd.length < 3) throw new Error("ERR wrong number of arguments for 'set' command");
        const key = String(cmd[1]);
        const val = String(cmd[2]);
        if (Buffer.byteLength(val) > MAX_VALUE_BYTES) throw new Error('ERR value too large');
        let exp = null;
        for (let i = 3; i < cmd.length; i += 2) {
          const opt = String(cmd[i]).toUpperCase();
          const n = Number(cmd[i + 1]);
          if ((opt !== 'EX' && opt !== 'PX') || !Number.isFinite(n) || n <= 0) throw new Error('ERR syntax error');
          exp = Date.now() + (opt === 'EX' ? n * 1000 : n);
        }
        if (!store.has(key) && store.size >= MAX_KEYS) { sweep(); if (store.size >= MAX_KEYS) throw new Error('ERR storage full'); }
        store.set(key, { v: val, exp });
        dirty = true;
        return 'OK';
      }
      case 'DEL': {
        let n = 0;
        for (const k of cmd.slice(1)) if (store.delete(String(k))) { n++; dirty = true; }
        return n;
      }
      case 'DBSIZE': sweep(); return store.size;
      default: throw new Error(`ERR unknown command '${name}'`);
    }
  }

  load();
  const timers = [setInterval(flush, SNAPSHOT_EVERY_MS), setInterval(sweep, SWEEP_EVERY_MS)];
  timers.forEach((t) => t.unref());

  return { exec, flush, size: () => store.size, stop() { timers.forEach(clearInterval); flush(); } };
}

// Loopback HTTP-обгортка: handler'и ігор ходять сюди звичайним fetch + Bearer-токен,
// так api/*.js лишаються ідентичними Vercel-версії.
function startKvServer({ file }) {
  const kv = createKv({ file });
  const token = crypto.randomBytes(24).toString('hex');

  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });

    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { send(413, { error: 'body too large' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      try {
        const cmd = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        send(200, { result: kv.exec(cmd) });
      } catch (err) {
        send(400, { error: err.message });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        token,
        kv,
        close: () => new Promise((r) => { kv.stop(); server.close(() => r()); }),
      });
    });
  });
}

module.exports = { createKv, startKvServer };
