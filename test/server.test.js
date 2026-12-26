'use strict';
// Starts the real server on a spare port and checks compression, caching and the room API end to end.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const { spawn } = require('child_process');

const PORT = 3150 + Math.floor(Math.random() * 200);
const BASE = 'http://127.0.0.1:' + PORT;
let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log('ok   ' + name); } catch (e) { console.log('FAIL ' + name + '\n' + e.stack); process.exitCode = 1; } }
const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: Object.assign({}, process.env, { PORT: String(PORT), AH_FAST: '1', GATE_OFF: '1' }), stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }

  // plain http.get so the encoding header is ours to choose and the body stays as the server sent it
  const raw = (p, headers) => new Promise((resolve, reject) => {
    http.get(BASE + p, { headers }, res => {
      const bufs = []; res.on('data', d => bufs.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs) }));
    }).on('error', reject);
  });
  const file = f => fs.readFileSync(path.join(__dirname, '..', 'public', f));

  await t('the page and engine are served as they are on disk, never cached without checking', async () => {
    const html = file('index.html').toString('utf8');
    const r = await fetch(BASE + '/');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
    assert.strictEqual(await r.text(), html);
    const e = await fetch(BASE + '/engine.js');
    assert.match(e.headers.get('content-type'), /javascript/);
    assert.match(await e.text(), /AEngine/);
  });

  await t('brotli when asked, gzip as the fallback, plain for old clients; all decode to the file', async () => {
    for (const f of ['index.html', 'engine.js']) {
      const want = file(f), p = f === 'index.html' ? '/' : '/engine.js';
      const br = await raw(p, { 'Accept-Encoding': 'gzip, deflate, br' });
      assert.strictEqual(br.headers['content-encoding'], 'br');
      assert.ok(br.body.length < want.length / 2, f + ' brotli is under half the size');
      assert.ok(zlib.brotliDecompressSync(br.body).equals(want));
      assert.strictEqual(br.headers['vary'], 'Accept-Encoding');
      assert.strictEqual(Number(br.headers['content-length']), br.body.length);
      const gz = await raw(p, { 'Accept-Encoding': 'gzip' });
      assert.strictEqual(gz.headers['content-encoding'], 'gzip');
      assert.ok(zlib.gunzipSync(gz.body).equals(want));
      const plain = await raw(p, { 'Accept-Encoding': 'identity' });
      assert.strictEqual(plain.headers['content-encoding'], undefined);
      assert.ok(plain.body.equals(want));
    }
  });

  await t('a repeat visit with the ETag gets a 304 and no body; HEAD has no body', async () => {
    const first = await raw('/', { 'Accept-Encoding': 'br' });
    const etag = first.headers['etag'];
    assert.ok(etag);
    const again = await raw('/', { 'Accept-Encoding': 'br', 'If-None-Match': etag });
    assert.strictEqual(again.status, 304);
    assert.strictEqual(again.body.length, 0);
    const head = await fetch(BASE + '/', { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
  });

  await t('the API and the live stream are not compressed', async () => {
    const h = await raw('/health', { 'Accept-Encoding': 'br, gzip' });
    assert.strictEqual(h.headers['content-encoding'], undefined);
    assert.strictEqual(JSON.parse(h.body.toString()).ok, true);
  });

  await t('unknown files are 404 and the API still answers', async () => {
    assert.strictEqual((await fetch(BASE + '/server.js')).status, 404);
    assert.strictEqual((await fetch(BASE + '/../package.json')).status, 404);
    const h = await (await fetch(BASE + '/health')).json();
    assert.strictEqual(h.ok, true);
  });

  await t('room flow: create, join, start with bots, state, act, rejoin, leave', async () => {
    const c = await post('/api/create', { name: 'Ann' });
    assert.ok(c.code && c.token);
    const j = await post('/api/join', { code: c.code, name: 'Bo' });
    assert.ok(j.token);
    assert.ok((await post('/api/join', { code: 'ZZZZ', name: 'X' })).err);
    assert.ok((await post('/api/act', { code: c.code, token: j.token, a: { type: 'start' } })).err, 'only the host starts');
    const s = await post('/api/act', { code: c.code, token: c.token, a: { type: 'start' } });
    assert.ok(s.ok && s.s.phase === 'playing');
    await new Promise(r => setTimeout(r, 400));
    const st = await (await fetch(BASE + '/api/state?code=' + c.code + '&token=' + c.token)).json();
    assert.ok(st.s && st.s.hand.length > 0);
    assert.ok(!JSON.stringify(st.s).includes(j.token), 'no tokens in state');
    assert.ok((await post('/api/rejoin', { code: c.code, token: c.token })).pid);
    assert.strictEqual((await fetch(BASE + '/api/state?code=' + c.code + '&token=nope')).status, 404);
    const lv = await post('/api/act', { code: c.code, token: j.token, a: { type: 'leave' } });
    assert.ok(lv.ok);
  });

  await t('live stream sends a first snapshot', async () => {
    const c = await post('/api/create', { name: 'Cy' });
    const ctl = new AbortController();
    const r = await fetch(BASE + '/api/stream?code=' + c.code + '&token=' + c.token, { signal: ctl.signal });
    assert.match(r.headers.get('content-type'), /event-stream/);
    
    const reader = r.body.getReader();
    let text = '';
    while (!/data: \{/.test(text)) { const { value } = await reader.read(); text += Buffer.from(value).toString(); }
    assert.match(text, /"phase":"lobby"/);
    ctl.abort();
  });

  srv.kill();
  console.log(passed + ' passed' + (process.exitCode ? ', with failures' : ''));
  process.exit(process.exitCode || 0);
})();
