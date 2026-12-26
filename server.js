'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Game } = require('./public/engine.js');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const rooms = new Map();    // code -> Game
const streams = new Map();  // code -> Map(pid -> Set(res))
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function newCode() {
  for (let k = 0; k < 200; k++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += LETTERS[crypto.randomInt(LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

// sign-in, results and Playing now
const night = require('./gn.js')({
  game: 'asshole', hostId: g => g.hostId, starts: ['start'],
  describe(g) {
    const phase = g.phase === 'lobby' ? 'lobby' : g.phase === 'gameover' ? 'done' : 'playing';
    const h = g.byId(g.hostId);
    let result = null;
    // a game runs over many rounds: whoever has been President most is ahead, and the standings are kept as it goes
    if (g.phase === 'roundover' || g.phase === 'gameover') {
      const top = g.verdict().president;
      result = {
        players: g.players.filter(p => p.tally.rounds > 0).map(p => ({ id: p.id, name: p.name, bot: p.bot, won: top.includes(p.id), score: p.tally.president })),
        note: g.round + (g.round === 1 ? ' round' : ' rounds')
      };
    }
    return { phase, host: h ? h.name : '?', people: g.players, result };
  }
});

function broadcast(code) {
  const g = rooms.get(code), m = streams.get(code);
  if (!g || !m) return;
  night.changed(g);
  m.forEach((set, pid) => {
    const data = 'data: ' + JSON.stringify(g.snapshot(pid)) + '\n\n';
    set.forEach(res => { try { res.write(data); } catch (e) {} });
  });
}

function makeRoom() {
  const code = newCode();
  if (!code) return null;
  const g = new Game(code, { fast: process.env.AH_FAST === '1' });
  g.onChange = () => broadcast(code);
  g.onKick = (pid, token, kicked) => {
    const set = streams.get(code) && streams.get(code).get(pid);
    if (set) {
      set.forEach(res => {
        try { res.write('event: removed\ndata: ' + JSON.stringify({ kicked: !!kicked }) + '\n\n'); res.end(); } catch (e) {}
      });
      streams.get(code).delete(pid);
    }
  };
  rooms.set(code, g);
  streams.set(code, new Map());
  return g;
}

function send(res, status, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(b);
}

function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 20000) { req.destroy(); resolve({}); } });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

// The two static files are compressed once (brotli and gzip) and kept in memory. They are re-read when the file
// changes on disk, carry an ETag so a repeat visit is a 304 with no body, and Vary tells caches which one they hold.
// The live stream and the API are never compressed.
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
const assets = new Map();
function loadAsset(f) {
  const file = path.join(PUB, f);
  const mtime = fs.statSync(file).mtimeMs;
  const hit = assets.get(f);
  if (hit && hit.mtime === mtime) return hit;
  const raw = fs.readFileSync(file);
  const a = {
    mtime, raw,
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20) + '"',
    gzip: zlib.gzipSync(raw, { level: 9 }),
    br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
  };
  assets.set(f, a);
  return a;
}
function serveStatic(req, res, url) {
  const f = url.pathname === '/' ? '/index.html' : url.pathname;
  if ((req.method !== 'GET' && req.method !== 'HEAD') || (f !== '/index.html' && f !== '/engine.js')) { res.writeHead(404); return res.end('Not found'); }
  let a;
  try { a = loadAsset(f); } catch (e) { res.writeHead(404); return res.end('Not found'); }
  const headers = { 'Content-Type': MIME[path.extname(f)], 'Cache-Control': 'no-cache', 'ETag': a.etag, 'Vary': 'Accept-Encoding' };
  if (req.headers['if-none-match'] === a.etag) { res.writeHead(304, headers); return res.end(); }
  const ae = String(req.headers['accept-encoding'] || '');
  let body = a.raw;
  if (/\bbr\b/.test(ae)) { body = a.br; headers['Content-Encoding'] = 'br'; }
  else if (/\bgzip\b/.test(ae)) { body = a.gzip; headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// A stray error in a timer must not take every room down with it.
process.on('uncaughtException', e => console.error('uncaught', e));
process.on('unhandledRejection', e => console.error('unhandled', e));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && await night.handle(req, res, url.pathname)) return;
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, rooms: rooms.size });
    if (req.method === 'GET' && url.pathname === '/api/ping') return send(res, 200, { t: Date.now() });

    // Current state on demand: used to resync after a stalled stream, and as the polling fallback.
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const code = (url.searchParams.get('code') || '').toUpperCase();
      const g = rooms.get(code);
      const p = g && g.byToken(url.searchParams.get('token'));
      if (!g || !p) return send(res, 404, { err: 'Room not found' });
      return send(res, 200, { s: g.snapshot(p.id) });
    }

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      const code = (url.searchParams.get('code') || '').toUpperCase();
      const g = rooms.get(code);
      const p = g && g.byToken(url.searchParams.get('token'));
      if (!g || !p) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
      });
      if (req.socket) { req.socket.setNoDelay(true); req.socket.setKeepAlive(true, 15000); }
      res.write('retry: 2000\n\n');
      const m = streams.get(code);
      if (!m.has(p.id)) m.set(p.id, new Set());
      m.get(p.id).add(res);
      g.setConnected(p.id, true);
      res.write('data: ' + JSON.stringify(g.snapshot(p.id)) + '\n\n');
      req.on('close', () => {
        const set = m.get(p.id);
        if (set) { set.delete(res); if (!set.size) { m.delete(p.id); g.setConnected(p.id, false); } }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const b = await readBody(req);
      const code = String(b.code || '').toUpperCase();
      const find = x => {
        const room = rooms.get(String(x.code || '').toUpperCase()), me = room && room.byToken(x.token);
        return me ? { room, id: me.id, name: me.name } : null;
      };
      if (await night.handle(req, res, url.pathname, b, find, send)) return;

      // starting a room needs a sign-in with host access; joining needs only the code
      if (url.pathname === '/api/create' || url.pathname === '/api/join') {
        const no = url.pathname === '/api/create' ? await night.mayCreate(b.pass) : await night.mayJoin(b.pass);
        if (no) return send(res, no.status, no.body);
      }

      if (url.pathname === '/api/create') {
        const g = makeRoom();
        if (!g) return send(res, 503, { err: 'Server is busy. Try again.' });
        const token = crypto.randomBytes(12).toString('hex');
        const r = g.addHuman(b.name, token);
        if (r.err) { rooms.delete(g.code); streams.delete(g.code); return send(res, 400, r); }
        if (b.roles) g.act(r.pid, { type: 'roles', on: true });
        night.created(g, b.pass, r.pid);
        return send(res, 200, { code: g.code, token, pid: r.pid });
      }
      if (url.pathname === '/api/join') {
        const g = rooms.get(code);
        if (!g) return send(res, 404, { err: 'Room not found' });
        const token = crypto.randomBytes(12).toString('hex');
        const r = g.addHuman(b.name, token);
        if (r.err) return send(res, 400, r);
        const me = g.byId(r.pid);
        night.joined(g, b.pass, r.pid, me && me.name);
        return send(res, 200, { code, token, pid: r.pid });
      }
      if (url.pathname === '/api/rejoin') {
        const g = rooms.get(code);
        const p = g && g.byToken(b.token);
        if (!p) return send(res, 404, { err: 'Room not found' });
        return send(res, 200, { code, token: b.token, pid: p.id });
      }
      if (url.pathname === '/api/act') {
        let g = rooms.get(code);
        let p = g && g.byToken(b.token);
        if (!p) return send(res, 404, { err: 'Room not found' });
        const no = await night.beforeAct(g, p.id, b.a && b.a.type, b.pass);
        if (no) return send(res, 403, no);
        g = rooms.get(code); p = g && g.byToken(b.token);   // the room may have changed while we were asking
        if (!p) return send(res, 404, { err: 'Room not found' });
        const r = g.act(p.id, b.a);
        // the reply carries the sender's fresh state so their screen updates without waiting for the stream
        if (r && r.ok && g.byId(p.id) && !(b.a && b.a.type === 'leave')) r.s = g.snapshot(p.id);
        return send(res, 200, r);
      }
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    console.error(e);
    try { send(res, 500, { err: 'Server error' }); } catch (x) {}
  }
});

// Heartbeat every 10 s: keeps proxies from closing idle streams, and carries the room's change counter
// so a client that missed an update notices and resyncs.
setInterval(() => {
  streams.forEach((m, code) => {
    const g = rooms.get(code);
    if (!g) return;
    const data = 'event: hb\ndata: {"seq":' + g.seq + '}\n\n';
    m.forEach(set => set.forEach(res => { try { res.write(data); } catch (e) {} }));
  });
}, 10000);

setInterval(() => {
  const now = Date.now();
  rooms.forEach((g, code) => {
    const idle = now - g.touched > 3 * 3600 * 1000;
    const live = streams.get(code) && streams.get(code).size > 0;
    if (g.closed || (idle && !live)) { night.closed(g); g.destroy(); rooms.delete(code); streams.delete(code); }
  });
}, 10 * 60 * 1000);
night.beat(rooms, code => !!(streams.get(code) && streams.get(code).size));

['/index.html', '/engine.js'].forEach(loadAsset);   // compress before the first visitor arrives
server.listen(PORT, () => console.log('Asshole listening on ' + PORT));
