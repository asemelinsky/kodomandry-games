'use strict';
// Self-hosted сервер для kodomandry-games (заміна Vercel + Upstash на VPS).
// Zero-dependency. Запуск: node index.js  (systemd: backend-node@kodomandry-games)
//
// Що робить:
//   • статика за БІЛИМ СПИСКОМ (лише index.html хаба і <гра>/index.html) — .git, api/, reports/ тощо недосяжні;
//   • /api/<гра> -> існуючі Vercel-handler'и з api/*.js БЕЗ змін (тонка Vercel-сумісна обгортка req/res);
//   • локальна Upstash-сумісна KV (server/kv.js) замість зниклої Upstash-бази;
//   • /health для backend-healthcheck.
//
// Env: PORT (8085), HOST (127.0.0.1), DATA_DIR (<repo>/data).

const http = require('http');
const fs = require('fs');
const path = require('path');
const { startKvServer } = require('./kv');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8085;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

const GAMES = ['rps', 'tic-tac-toe', 'memory', 'battleship', 'bell']; // URL = тека
const API_NAMES = ['rps', 'tictactoe', 'memory', 'battleship', 'bell']; // /api/<name> = api/<name>.js
const MAX_BODY_BYTES = 64 * 1024;

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

// ---- статика (білий список) ---------------------------------------------
function staticFileFor(pathname) {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/' || p === '/index.html') return path.join(ROOT, 'index.html');
  const m = p.match(/^\/([a-z-]+)(?:\/index\.html)?$/);
  if (m && GAMES.includes(m[1])) return path.join(ROOT, m[1], 'index.html');
  return null;
}

function serveStatic(req, res, pathname) {
  const file = staticFileFor(pathname);
  if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  let body;
  try { body = fs.readFileSync(file); } catch { return false; }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    ...SEC_HEADERS,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

// ---- API (Vercel-сумісні req/res) ---------------------------------------
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return resolve(undefined);
    const tooLarge = () => Object.assign(new Error('body too large'), { status: 413, close: true });
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) { req.resume(); return reject(tooLarge()); }
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return; // зливаємо залишок, щоб клієнт встиг отримати 413
      size += c.length;
      if (size > MAX_BODY_BYTES) { aborted = true; chunks.length = 0; reject(tooLarge()); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function vercelify(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
  return res;
}

async function main() {
  const kv = await startKvServer({ file: path.join(DATA_DIR, 'kv.json') });
  // Handler'и читають env на кожен виклик; KV_* має пріоритет над UPSTASH_* — ставимо обидва.
  process.env.KV_REST_API_URL = process.env.UPSTASH_REDIS_REST_URL = kv.url;
  process.env.KV_REST_API_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN = kv.token;

  const handlers = Object.fromEntries(API_NAMES.map((n) => [n, require(path.join(ROOT, 'api', `${n}.js`))]));

  const server = http.createServer(async (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { res.writeHead(400); return res.end(); }

    try {
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, rooms: kv.kv.size(), uptime: Math.round(process.uptime()) }));
      }

      const api = pathname.match(/^\/api\/([a-z]+)\/?$/);
      if (api && handlers[api[1]]) {
        vercelify(res);
        try { req.body = await readJsonBody(req); }
        catch (e) {
          if (e.close) res.setHeader('Connection', 'close'); // після 413 не тримаємо keep-alive
          return res.status(e.status || 400).json({ ok: false, error: e.message });
        }
        return await handlers[api[1]](req, res);
      }

      if (serveStatic(req, res, pathname)) return;

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS });
      res.end('Not found');
    } catch (err) {
      console.error('request error:', req.method, pathname, err);
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); }
      if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'internal error' }));
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`kodomandry-games слухає http://${HOST}:${PORT} · KV loopback ${kv.url} · дані ${DATA_DIR}`);
  });

  const shutdown = (sig) => {
    console.log(`${sig}: зупиняюсь, зберігаю KV…`);
    server.close(() => kv.close().then(() => process.exit(0)));
    setTimeout(() => kv.close().finally(() => process.exit(0)), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => { console.error('fatal:', err); process.exit(1); });
