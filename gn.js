'use strict';
// Games night, server side. The same file sits in every game, next to gate.js (sign-in) and gn-client.js (buttons).
// It handles who may start a room, sends results to the leaderboard, keeps "Playing now" up to date, and remembers
// the group's words. Nothing here ever holds up or breaks a game: if the list cannot be reached, play goes on.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gate = require('./gate.js');

const BLOCKED = 'This account cannot use these games';
const NEED_HOST = 'Sorry, you don’t have host access yet 🙈 Ask Ishan for it to start a room.';
const BEAT_MS = +process.env.GN_BEAT_MS || 60000;

const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const norm = t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase();
const mayHost = who => who.state === 'known' && who.approved && !who.blocked;
const itemKey = (kind, spicy, t) => kind + '|' + (spicy ? 1 : 0) + '|' + norm(t);

/*
 * game      the hub's id for this game
 * describe  (room) => { phase: 'lobby' | 'playing' | 'done', host: 'name', people: [{ id, name, bot }],
 *                       result: null | { players: [{ id, name, bot, won, score }], note },
 *                       items: [{ kind, text, spicy, own, theme }],
 *                       drawings: [{ key, id, artist, word, votes, strokes }] }
 *           'done' means a finished game is on screen: whatever comes next is a new one.
 * kinds     which of the group's word lists this game uses
 * usePack   (room, { kind: { own, hidden, recent, liked } }) => hand the lists to the rules
 * hostId    (room) => the id of the player who holds the host seat
 * starts    the actions that start a game
 */
module.exports = function (opts) {
  const { game, describe, kinds = [], usePack, hostId, starts = ['start', 'again'] } = opts;
  gate.setGame(game);
  const states = new WeakMap();

  function state(room) {
    let st = states.get(room);
    if (!st) {
      st = { host: '', seats: new Map(), match: null, done: false, sent: '', used: new Set(), votable: new Set(),
             drawn: new Set(), listed: '', packs: {}, queue: Promise.resolve() };
      states.set(room, st);
    }
    return st;
  }

  // one after the other, so a later result can never be overtaken by an earlier one
  function write(st, fn, args) {
    st.queue = st.queue.then(() => gate.rpc(fn, args)).catch(e => console.error('gn ' + fn + ':', e.message));
  }

  function list(room, st, d, force) {
    if (!st.host) return;
    const count = d.people.filter(p => !p.bot).length;
    const where = d.phase === 'lobby' ? 'waiting' : 'playing';
    const line = where + '|' + count + '|' + d.host;
    if (!force && line === st.listed) return;
    st.listed = line;
    write(st, 'gn_room', { p_by: st.host, p_game: game, p_room: room.code, p_host: d.host || '?', p_players: count, p_state: where });
  }

  function unlist(room) {
    const st = states.get(room);
    if (!st || !st.listed || !st.host) return;
    st.listed = '';
    write(st, 'gn_room', { p_by: st.host, p_game: game, p_room: room.code, p_host: '?', p_players: 0, p_state: 'waiting' });
  }

  // Call after anything changes in a room.
  function changed(room) {
    if (!gate.on) return;
    try {
      const d = describe(room), st = state(room);
      if (d.phase === 'lobby') st.match = null;
      else if (!st.match || (st.done && d.phase !== 'done')) {
        st.match = room.code + '-' + crypto.randomBytes(8).toString('hex');
        st.sent = ''; st.done = false; st.used = new Set(); st.drawn = new Set();
      }
      if (d.phase === 'done') st.done = true;
      list(room, st, d);
      if (!st.host || !st.match) return;

      if (d.result && d.result.players.length) {
        const players = d.result.players.map(p => ({
          pass: p.bot ? '' : st.seats.get(p.id) || '', name: p.name, bot: !!p.bot, won: !!p.won,
          score: Number.isInteger(p.score) ? p.score : null
        }));
        const sig = JSON.stringify([players, d.result.note || null]);
        if (sig !== st.sent) {
          st.sent = sig;
          write(st, 'gn_record', { p_by: st.host, p_match: st.match, p_game: game, p_room: room.code, p_players: players, p_note: d.result.note || null });
        }
      }

      const fresh = {};
      for (const it of d.items || []) {
        const k = itemKey(it.kind, it.spicy, it.text);
        st.votable.add(k);
        if (st.used.has(k)) continue;
        st.used.add(k);
        (fresh[it.kind] = fresh[it.kind] || []).push({ text: it.text, spicy: !!it.spicy, own: !!it.own, theme: it.theme || null });
      }
      for (const kind of Object.keys(fresh)) write(st, 'gn_used', { p_by: st.host, p_kind: kind, p_match: st.match, p_items: fresh[kind] });

      for (const dr of d.drawings || []) {
        if (st.drawn.has(dr.key)) continue;
        st.drawn.add(dr.key);
        write(st, 'gn_drawing', { p_by: st.host, p_match: st.match, p_pass: st.seats.get(dr.id) || '', p_artist: dr.artist,
                                  p_word: dr.word, p_votes: dr.votes, p_strokes: dr.strokes });
      }
    } catch (e) { console.error('gn changed:', e.message); }
  }

  async function loadPacks(room) {
    const st = state(room);
    if (!gate.on || !st.host || !kinds.length) return;
    try {
      for (const kind of kinds) {
        const p = await gate.rpc('gn_pack', { p_by: st.host, p_kind: kind });
        if (p) st.packs[kind] = p;
      }
      if (usePack) usePack(room, st.packs);
    } catch (e) { console.error('gn pack:', e.message); }
  }

  // ---------- the door ----------
  async function mayCreate(pass) {
    const who = await gate.check(pass);
    if (who.state === 'guest') return { status: 403, body: { err: 'Sign in to start a room', gate: 'signin' } };
    if (who.state === 'known' && who.blocked) return { status: 403, body: { err: BLOCKED, gate: 'blocked' } };
    if (who.state === 'known' && !who.approved) return { status: 403, body: { err: NEED_HOST, gate: 'approve' } };
    return null;
  }

  async function mayJoin(pass) {
    const who = await gate.check(pass);
    if (who.state === 'known' && who.blocked) return { status: 403, body: { err: BLOCKED, gate: 'blocked' } };
    if (who.state === 'guest' && !gate.guests) return { status: 403, body: { err: 'Sign in with Google to join', gate: 'signin' } };
    return null;
  }

  function seat(room, id, pass) {
    pass = text(pass, 128);
    if (pass) state(room).seats.set(id, pass);
  }

  // whose sign-in the room's results and listing go in under
  function host(room, pass) {
    pass = text(pass, 128);
    if (pass) state(room).host = pass;
  }

  function created(room, pass, id) {
    const st = state(room);
    host(room, pass);
    seat(room, id, pass);
    gate.visit(st.host, 'create', room.code);
    changed(room);
    loadPacks(room);
  }

  function joined(room, pass, id, name) {
    seat(room, id, pass);
    const st = state(room);
    if (text(pass, 128)) gate.visit(text(pass, 128), 'join', room.code);
    else gate.visit(st.host, 'join', room.code, (name || 'Someone') + ' (guest)');
    changed(room);
  }

  // Start is checked at the moment it is pressed, so a room left open after signing out cannot be started. The
  // sign-in the room was opened with also counts, so a table is not stuck when the host seat passes on.
  async function startRefusal(room, pass) {
    pass = text(pass, 128);
    const st = state(room);
    const mine = await gate.check(pass);
    if (mine.state === 'off' || mine.state === 'down') return null;
    if (mayHost(mine)) { st.host = pass; return null; }
    if (mine.state === 'known' && mine.blocked) return { err: BLOCKED, gate: 'blocked' };
    if (st.host && st.host !== pass) {
      const opener = await gate.check(st.host);
      if (opener.state === 'down' || mayHost(opener)) return null;
    }
    return mine.state === 'guest'
      ? { err: 'Sign in with Google to start the game', gate: 'signin' }
      : { err: 'You need host access to start a game', gate: 'approve' };
  }

  // Call before an action is carried out. Gives the refusal to send back, or null to carry on.
  async function beforeAct(room, id, type, pass) {
    seat(room, id, pass);
    if (!gate.on || !starts.includes(type) || (hostId && hostId(room) !== id)) return null;
    const no = await startRefusal(room, pass);
    if (no) return no;
    gate.visit(state(room).host, 'start', room.code);
    await loadPacks(room);      // freshest lists before the cards are dealt
    return null;
  }

  // ---------- requests of our own ----------
  let script = null;
  // -> true when the request was ours and has been answered
  async function handle(req, res, pathname, body, find, send) {
    if (req.method === 'GET' && pathname === '/gn.js') {
      if (!script) script = fs.readFileSync(path.join(__dirname, 'gn-client.js'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(script);
      return true;
    }
    if (req.method !== 'POST') return false;
    if (pathname === '/api/me') {
      send(res, 200, Object.assign({ on: gate.on, hub: gate.hub, guests: gate.guests }, await gate.check(body.pass)));
      return true;
    }
    if (pathname === '/api/askhost') { send(res, 200, { ok: await gate.askHost(body.pass) }); return true; }
    if (pathname === '/api/vote') {
      const found = find(body);      // { room, id, name } for someone who is really in that room, or null
      if (!found) { send(res, 404, { err: 'Room not found' }); return true; }
      const st = state(found.room);
      const kind = text(body.kind, 20), word = text(body.text, 120), spicy = body.spicy === true;
      // only something that was really played here, so the lists cannot be stuffed
      if (!st.host || !st.votable.has(itemKey(kind, spicy, word)) || ![1, 0, -1].includes(body.value)) {
        send(res, 400, { err: 'That cannot be voted on' }); return true;
      }
      seat(found.room, found.id, body.pass);
      try {
        const ok = await gate.rpc('gn_vote', { p_by: st.host, p_kind: kind, p_spicy: spicy, p_text: word,
          p_pass: st.seats.get(found.id) || '', p_name: found.name, p_value: body.value });
        send(res, 200, { ok: !!ok });
      } catch (e) { console.error('gn vote:', e.message); send(res, 200, { ok: false }); }
      return true;
    }
    return false;
  }

  // Once a minute: rooms with someone on them stay on "Playing now", the rest come off.
  function beat(rooms, live) {
    if (!gate.on) return;
    setInterval(() => {
      rooms.forEach((room, code) => {
        try {
          if (live(code)) list(room, state(room), describe(room), true);
          else unlist(room);
        } catch (e) { console.error('gn beat:', e.message); }
      });
    }, BEAT_MS).unref();
  }

  // lets the rules see the lists (and tells the page what to show)
  const packs = room => state(room).packs;

  return { on: gate.on, handle, mayCreate, mayJoin, created, joined, host, seat, beforeAct, changed, closed: unlist, beat, packs, loadPacks };
};
