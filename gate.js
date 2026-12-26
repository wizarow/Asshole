'use strict';
// Who may start and join rooms. The list lives in Supabase (free plan) and is managed from the Games night hub.
// The three values below are public ones (safe in code). While URL or KEY is empty, or GATE_OFF=1 is set (local
// play and browser tests), the gate is off. If Supabase cannot be reached, everyone is let through.
const CONFIG = {
  url: 'https://gaomvpcdbngenhpyhhzi.supabase.co',   // Supabase project URL
  key: 'sb_publishable_xMb5woC6vXXkaGwMBHLYvA_Ji2aLdSS',   // Supabase publishable key. Never the secret key.
  hub: 'https://ishans-games-hub.onrender.com/',   // the Games night hub, where people sign in
  guests: true   // true: the room code is enough to join without signing in. false: Google sign-in for everyone.
};

const URL_ = (process.env.GATE_URL || CONFIG.url).replace(/\/+$/, '');
const KEY = process.env.GATE_KEY || CONFIG.key;
const HUB = process.env.GATE_HUB || CONFIG.hub;
const GUESTS = process.env.GATE_GUESTS ? process.env.GATE_GUESTS !== '0' : CONFIG.guests;
const TIMEOUT = +process.env.GATE_TIMEOUT_MS || 3500;

const on = process.env.GATE_OFF !== '1' && !!(URL_ && KEY);

async function rpc(fn, args) {
  const r = await fetch(URL_ + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: { apikey: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!r.ok) throw new Error(fn + ' ' + r.status);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

// Guests carry no pass. To still "let everyone through" when the list is unreachable, the answer for an empty
// pass doubles as a health check, remembered briefly so guests don't pay for it on every tap.
let health = { at: 0, down: false };

// -> { state: 'off' | 'down' | 'guest' | 'known', name, approved, blocked, admin }
async function check(pass) {
  if (!on) return { state: 'off' };
  pass = typeof pass === 'string' ? pass.slice(0, 128) : '';
  if (!pass && Date.now() - health.at < 30000) return { state: health.down ? 'down' : 'guest' };
  try {
    const who = await rpc('gn_check', { p_pass: pass });
    health = { at: Date.now(), down: false };
    if (!who) return { state: 'guest' };
    return { state: 'known', name: who.name, approved: !!who.approved, blocked: !!who.blocked, admin: !!who.admin, asked: !!who.asked };
  } catch (e) {
    console.error('gate unreachable:', e.message);
    health = { at: Date.now(), down: true };
    return { state: 'down' };
  }
}

let game = '?';
function setGame(id) { game = id; }

// A line in the access log. Never holds up or breaks the game.
function visit(pass, action, room, who) {
  if (!on || !pass) return;
  rpc('gn_visit', { p_pass: pass, p_game: game, p_action: action, p_room: room, p_who: who || null })
    .catch(e => console.error('gate log:', e.message));
}

// "Can I host?" It shows on the hub's admin page until answered.
async function askHost(pass) {
  if (!on || typeof pass !== 'string' || !pass) return false;
  try { return !!(await rpc('gn_ask_host', { p_pass: pass.slice(0, 128) })); }
  catch (e) { console.error('gate ask:', e.message); return false; }
}

module.exports = { on, hub: HUB, guests: GUESTS, rpc, setGame, check, visit, askHost };
