/* Games night, phone side. The same file sits in every game.
   It keeps the sign-in handed over by the hub, sends it along with the game's own requests, and draws the few
   things the game does not draw itself: the sign-in / host access box, and thumbs on words.
   It takes its colours and font from whatever it is placed in, so it looks at home in each game. */
(function () {
  if (window.GNight) return;
  var KEY = 'gn_pass';
  var me = { on: false, state: 'wait' }, cfg = {}, votes = {}, asking = false;

  function read(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function store(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  var memory = '';
  function pass() { return read(KEY) || memory; }

  // the hub hands the sign-in over in the part of the address that is never sent to a server
  function take() {
    var m = /(?:^#|&)pass=([A-Za-z0-9_-]{16,128})/.exec(location.hash);
    if (!m) return;
    memory = m[1]; store(KEY, m[1]);
    try { history.replaceState(history.state, '', location.pathname + location.search); } catch (e) {}
  }
  take();

  var plain = window.fetch.bind(window);
  function ours(u) { return typeof u === 'string' && /^(\.?\/)?api\//.test(u.replace(location.origin, '')); }
  // every request the game makes to its own server carries the sign-in
  window.fetch = function (url, o) {
    if (ours(url) && o && o.method === 'POST' && typeof o.body === 'string' && pass()) {
      try {
        var b = JSON.parse(o.body);
        b.pass = pass();
        o = Object.assign({}, o, { body: JSON.stringify(b) });
      } catch (e) {}
    }
    var sent = plain(url, o);
    if (ours(url)) sent.then(function (r) {
      if (r.status !== 403) return;
      r.clone().json().then(function (j) { if (j && j.gate && /\/act$/.test(url)) toast(j); }).catch(function () {});
    }).catch(function () {});
    return sent;
  };

  function post(path, body) {
    body.pass = pass();
    return plain(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }

  var sig = '';
  function redraw() { if (cfg.render) cfg.render(); }
  function load() {
    return post('/api/me', {}).then(function (j) {
      var now = JSON.stringify(j);
      if (now === sig) return;
      sig = now; me = j;
      redraw();
    }).catch(function () {});
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function canHost() { return !me.on || me.state === 'wait' || me.state === 'down' || (me.state === 'known' && me.approved && !me.blocked); }

  // Put the game's own "create room" button through this: it comes back untouched when the person may host.
  function gate(button) {
    if (canHost()) {
      return button + (me.on && me.state === 'known' ? '<p class="gn-who">Signed in as ' + esc(me.name) + '</p>' : '');
    }
    if (me.state === 'known' && me.blocked) return '<div class="gn-box"><p>This account cannot use these games.</p></div>';
    if (me.state === 'known') {
      return '<div class="gn-box"><p>Sorry, you don’t have host access yet 🙈</p>' +
        (me.asked ? '<p class="gn-small">Asked. You can start rooms as soon as Ishan says yes.</p><button type="button" class="gn-btn" data-gn="check">Check again</button>'
          : '<button type="button" class="gn-btn" data-gn="ask">Ask Ishan for host access</button>') +
        '<p class="gn-small">Joining with a code needs no access.</p></div>';
    }
    return '<div class="gn-box"><button type="button" class="gn-btn" data-gn="signin">Sign in with Google to start a room</button>' +
      '<p class="gn-small">Joining with a code needs no sign-in.</p></div>';
  }

  function signIn() {
    if (me.hub) location.href = me.hub + (me.hub.indexOf('?') < 0 ? '?' : '&') + 'back=' + encodeURIComponent(location.href.split('#')[0]);
  }

  function toast(j) {
    var old = document.querySelector('.gn-toast');
    if (old) old.remove();
    var d = document.createElement('div');
    d.className = 'gn-toast';
    d.setAttribute('role', 'alert');
    d.innerHTML = '<p>' + esc(j.err) + '</p>' +
      (j.gate === 'signin' ? '<button type="button" class="gn-btn" data-gn="signin">Sign in with Google</button>'
        : j.gate === 'approve' && !(me && me.asked) ? '<button type="button" class="gn-btn" data-gn="ask">Ask Ishan for host access</button>' : '') +
      '<button type="button" class="gn-btn gn-quiet" data-gn="close">Close</button>';
    document.body.appendChild(d);
  }

  // ---------- thumbs ----------
  var UP = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M7 11v9H3v-9h4Zm0 0 4-8a2.5 2.5 0 0 1 2.5 2.5V9h5.2a2 2 0 0 1 2 2.3l-1.2 7a2 2 0 0 1-2 1.7H7"/></svg>';
  var DOWN = UP.replace('<svg ', '<svg style="transform:rotate(180deg)" ');
  function id(kind, word, spicy) { return kind + '|' + (spicy ? 1 : 0) + '|' + word.toLowerCase(); }
  function attrs(kind, word, spicy, v) {
    var on = votes[id(kind, word, spicy)] === v;
    return ' type="button" data-gnv="' + v + '" data-k="' + esc(kind) + '" data-t="' + esc(word) + '" data-s="' + (spicy ? 1 : 0) + '" aria-pressed="' + on + '"';
  }
  function canVote() { return me.on && me.state !== 'down' && me.state !== 'wait'; }

  // Thumb up / thumb down under one word, question or category.
  function thumbs(kind, word, spicy, label) {
    if (!canVote() || !word) return '';
    return '<div class="gn-thumbs" role="group" aria-label="Rate ' + esc(word) + '"><span>' + esc(label || 'Keep it?') + '</span>' +
      '<button class="gn-t"' + attrs(kind, word, spicy, 1) + ' aria-label="Good one">' + UP + '</button>' +
      '<button class="gn-t"' + attrs(kind, word, spicy, -1) + ' aria-label="Dud, show it less">' + DOWN + '</button></div>';
  }

  // Many words at once (a whole board): tap the ones to drop.
  function chips(kind, words, spicy, label) {
    if (!canVote() || !words.length) return '';
    return '<details class="gn-chips"><summary>' + esc(label || 'Any dud words?') + '</summary><p class="gn-small">Tap the ones to drop. Three thumbs down hides a word.</p><div>' +
      words.map(function (w) { return '<button class="gn-chip"' + attrs(kind, w, spicy, -1) + '>' + esc(w) + '</button>'; }).join('') +
      '</div></details>';
  }

  function paint(kind, word, spicy) {
    var now = votes[id(kind, word, spicy)];
    var all = document.querySelectorAll('[data-gnv]');
    for (var i = 0; i < all.length; i++) {
      var b = all[i];
      if (id(b.getAttribute('data-k'), b.getAttribute('data-t'), b.getAttribute('data-s') === '1') === id(kind, word, spicy)) {
        b.setAttribute('aria-pressed', String(now === +b.getAttribute('data-gnv')));
      }
    }
  }

  function vote(b) {
    var s = cfg.session && cfg.session();
    if (!s) return;
    var kind = b.getAttribute('data-k'), word = b.getAttribute('data-t'), spicy = b.getAttribute('data-s') === '1';
    var k = id(kind, word, spicy), was = votes[k], want = +b.getAttribute('data-gnv');
    votes[k] = was === want ? 0 : want;
    paint(kind, word, spicy);
    post('/api/vote', Object.assign({ kind: kind, text: word, spicy: spicy, value: votes[k] }, s)).then(function (j) {
      if (!j.ok) { votes[k] = was; paint(kind, word, spicy); }
    }).catch(function () { votes[k] = was; paint(kind, word, spicy); });
  }

  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-gn],[data-gnv]') : null;
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    if (t.hasAttribute('data-gnv')) return vote(t);
    var a = t.getAttribute('data-gn');
    if (a === 'signin') signIn();
    if (a === 'close') t.closest('.gn-toast').remove();
    if (a === 'check') load();
    if (a === 'ask' && !asking) {
      asking = true; t.textContent = 'Asking…';
      post('/api/askhost', {}).then(function (j) {
        asking = false;
        if (j.ok) { var pop = t.closest('.gn-toast'); if (pop) pop.remove(); sig = ''; return load(); }
        t.textContent = 'Could not ask. Tap to try again';
      }).catch(function () { asking = false; t.textContent = 'Could not ask. Tap to try again'; });
    }
  }, true);

  var css = document.createElement('style');
  css.textContent =
    '.gn-box{margin:8px 0;padding:14px;border:2px solid currentColor;border-radius:14px;text-align:center}' +
    '.gn-box p,.gn-toast p{margin:0 0 10px}.gn-box p:last-child{margin-bottom:0}' +
    '.gn-btn{display:block;box-sizing:border-box;width:100%;min-height:50px;margin:0 0 8px;padding:8px 18px;border:2px solid currentColor;border-radius:999px;background:transparent;color:inherit;font:inherit;font-weight:700;letter-spacing:normal;cursor:pointer;touch-action:manipulation}' +
    '.gn-box .gn-btn:last-child,.gn-toast .gn-btn:last-child{margin-bottom:0}.gn-btn:active,.gn-t:active,.gn-chip:active{opacity:.65}' +
    '.gn-box .gn-small,.gn-small,.gn-who{font-size:.875rem;line-height:1.4}.gn-who{margin:8px 0 0;text-align:center}' +
    '.gn-thumbs{display:flex;align-items:center;justify-content:center;gap:12px;margin:14px 0}' +
    '.gn-t{display:inline-grid;place-items:center;flex:none;width:48px;height:48px;padding:0;border:2px solid currentColor;border-radius:50%;background:transparent;color:inherit;cursor:pointer;touch-action:manipulation}' +
    '.gn-t[aria-pressed=true]{border-width:4px}.gn-t[aria-pressed=true] svg{fill:currentColor}' +
    '.gn-chips{margin:14px 0;text-align:center}.gn-chips summary{min-height:44px;line-height:44px;cursor:pointer;font-weight:700}' +
    '.gn-chips div{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:8px}' +
    '.gn-chip{min-height:44px;padding:0 14px;border:1.5px solid currentColor;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:.9375rem;cursor:pointer;touch-action:manipulation}' +
    '.gn-chip[aria-pressed=true]{text-decoration:line-through;text-decoration-thickness:3px;border-width:4px}' +
    '.gn-toast{position:fixed;z-index:1000;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));max-width:420px;margin:0 auto;padding:16px;border-radius:16px;background:#1b1530;color:#fff;box-shadow:0 10px 34px rgba(0,0,0,.4);text-align:center;font:600 1rem/1.4 system-ui,sans-serif}' +
    '.gn-toast .gn-quiet{border-color:rgba(255,255,255,.45)}';
  (document.head || document.documentElement).appendChild(css);

  window.GNight = {
    // session(): what proves who you are in a room, e.g. { code, token }, or null. render(): draw the screen again.
    init: function (c) { cfg = c || {}; load(); },
    gate: gate,
    thumbs: thumbs,
    chips: chips,
    canHost: canHost,
    name: function () { return me.state === 'known' ? me.name : ''; }
  };
  addEventListener('pageshow', function (e) { if (e.persisted) { take(); load(); } });
  addEventListener('hashchange', function () { take(); load(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && cfg.render && !canHost()) load(); });
})();
