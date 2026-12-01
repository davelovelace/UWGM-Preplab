/* Prep Lab installable web app: sign-in, transport and offline queue.
 * Loaded before the app code. It gives the app a transport (PREPLAB_CALL) that talks to the Apps Script
 * JSON endpoint with the person's Google ID token, keeps a queue of hours entries made while offline,
 * and starts the app once the person is signed in.
 */
(function () {
  'use strict';
  var CFG = window.PREPLAB_CONFIG || {};
  var K = { token: 'preplab_token', queue: 'preplab_queue', boot: 'preplab_boot' };
  var state = { token: '', exp: 0, email: '', waiters: [], started: false, flushing: false, gisReady: false };
  window.__deferStart = true;

  // ---------------------------------------------------------------- storage
  function store(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) { /* private mode */ } }
  function load(k) { try { var v = localStorage.getItem(k); return v === null ? null : v; } catch (e) { return null; } }
  function loadJson(k, d) { try { var v = load(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }
  function queue() { return loadJson(K.queue, []); }

  // ---------------------------------------------------------------- token
  function parseJwt(t) {
    var p = String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    while (p.length % 4) p += '=';
    return JSON.parse(decodeURIComponent(escape(atob(p))));
  }
  function nowSec() { return Math.floor(Date.now() / 1000); }
  function setToken(t) {
    var p = parseJwt(t);
    state.token = t; state.exp = Number(p.exp) || 0; state.email = p.email || '';
    store(K.token, t);
  }
  function tokenValid(margin) { return !!state.token && state.exp - (margin || 60) > nowSec(); }
  (function restore() { var t = load(K.token); if (t) { try { setToken(t); } catch (e) { store(K.token, null); } } })();

  // ---------------------------------------------------------------- sign-in gate
  var gate = null, gateMsg = null;
  function buildGate() {
    if (gate) return;
    gate = document.createElement('div');
    gate.id = 'signin';
    gate.style.cssText = 'position:fixed;inset:0;background:#1F3864;color:#fff;z-index:100;display:none;align-items:center;justify-content:center;padding:24px;text-align:center;font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif';
    gate.innerHTML = '<div style="max-width:360px"><div style="font-size:28px;font-weight:700;margin-bottom:8px">Prep Lab</div>' +
      '<p id="signin-text" style="margin:0 0 20px;color:#cfd8ea">Sign in with your Google account to continue.</p>' +
      '<div id="gbtn" style="display:flex;justify-content:center;min-height:44px"></div>' +
      '<p id="signin-status" style="margin:16px 0 0;color:#cfd8ea;font-size:14px"></p>' +
      '<p id="signin-msg" style="margin:12px 0 0;color:#ffd7d3;font-size:14px;word-break:break-word"></p>' +
      '<div id="signin-actions" style="margin-top:14px;display:none;gap:10px;justify-content:center">' +
      '<button id="signin-retry" style="padding:8px 16px;border-radius:8px;border:0;font-size:14px;cursor:pointer">Try again</button>' +
      '<button id="signin-out" style="padding:8px 16px;border-radius:8px;border:1px solid #ffffff66;background:transparent;color:#fff;font-size:14px;cursor:pointer">Sign out</button></div></div>';
    document.body.appendChild(gate);
    gateMsg = gate.querySelector('#signin-msg');
    gate.querySelector('#signin-retry').addEventListener('click', function () { location.reload(); });
    gate.querySelector('#signin-out').addEventListener('click', function () { signOut(); });
  }
  function gateStatus(t) { buildGate(); gate.querySelector('#signin-status').textContent = t || ''; }
  // show a problem on screen (never a blank page); the buttons let the person retry or start over
  function showProblem(text) {
    showGate();
    gateStatus('');
    gateError(text);
    gate.querySelector('#signin-actions').style.display = 'flex';
  }
  function showGate(text) {
    buildGate();
    if (text) gate.querySelector('#signin-text').textContent = text;
    gate.style.display = 'flex';
    renderGoogleButton();
  }
  function hideGate() { if (gate) gate.style.display = 'none'; }
  function gateError(msg) { buildGate(); gateMsg.textContent = msg || ''; }

  // ---------------------------------------------------------------- Google Identity Services
  function onCredential(resp) {
    try {
      setToken(resp.credential);
      gateError('');
      var ws = state.waiters; state.waiters = [];
      ws.forEach(function (w) { w.resolve(state.token); });
      if (state.loaded) { hideGate(); flushQueue(); return; }      // renewing a sign-in while the app is open
      gateStatus('Signed in as ' + state.email + '. Loading your data…');
      beginApp();
      flushQueue();
    } catch (e) { showProblem('That sign-in could not be read (' + (e && e.message ? e.message : e) + '). Please try again.'); }
  }
  function whenGisReady(cb) {
    var tries = 0;
    (function poll() {
      if (window.google && window.google.accounts && window.google.accounts.id) { cb(true); return; }
      if (++tries > 50) { cb(false); return; }
      setTimeout(poll, 200);
    })();
  }
  function initGis(cb) {
    whenGisReady(function (ok) {
      if (!ok) { cb(false); return; }
      if (!state.gisReady) {
        window.google.accounts.id.initialize({ client_id: CFG.clientId, callback: onCredential, auto_select: true, cancel_on_tap_outside: false, itp_support: true });
        state.gisReady = true;
      }
      cb(true);
    });
  }
  function renderGoogleButton() {
    initGis(function (ok) {
      if (!ok) { gateError('Could not reach Google sign-in. Check your connection and reload.'); return; }
      var holder = gate.querySelector('#gbtn');
      holder.replaceChildren();
      window.google.accounts.id.renderButton(holder, { theme: 'filled_blue', size: 'large', text: 'signin_with', shape: 'pill', width: 280 });
    });
  }
  // ask for a fresh token: try silently, and fall back to showing the sign-in screen
  function getToken() {
    if (tokenValid(60)) return Promise.resolve(state.token);
    return new Promise(function (resolve, reject) {
      state.waiters.push({ resolve: resolve, reject: reject });
      if (state.waiters.length > 1) return;
      initGis(function (ok) {
        if (!ok) { showGate('Sign in with your Google account to continue.'); return; }
        try { window.google.accounts.id.prompt(); } catch (e) { /* gate below covers it */ }
        setTimeout(function () { if (state.waiters.length) showGate('Your sign-in expired. Please sign in again.'); }, 4000);
      });
    });
  }
  function signOut() {
    try { if (window.google && window.google.accounts) window.google.accounts.id.disableAutoSelect(); } catch (e) { /* ignore */ }
    store(K.token, null); store(K.boot, null); store(K.queue, null);
    location.reload();
  }

  // ---------------------------------------------------------------- transport
  function isNetworkError(e) { return e && (e.name === 'TypeError' || e.__network); }
  function post(fn, args, retried) {
    return getToken().then(function (token) {
      return fetch(CFG.apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: token, fn: fn, args: args }), credentials: 'omit' });
    }).then(function (res) {
      return res.text().then(function (txt) {
        var j;
        try { j = JSON.parse(txt); } catch (e) { var er = new Error('The server did not answer correctly. Check that the web app is deployed with access set to "Anyone".'); er.code = 'BADRESPONSE'; throw er; }
        if (j.ok) return j.result;
        if (j.code === 'AUTH' && !retried) { state.token = ''; state.exp = 0; store(K.token, null); return post(fn, args, true); }
        var e2 = new Error(j.error || 'Request failed.'); e2.code = j.code; throw e2;
      });
    });
  }

  // ---------------------------------------------------------------- offline queue (hours entries only)
  function enqueue(fn, args) {
    var q = queue(); q.push({ id: String(Date.now()) + Math.random().toString(36).slice(2, 6), fn: fn, args: args, queuedAt: new Date().toISOString(), error: '' });
    store(K.queue, q); renderNet();
  }
  function flushQueue() {
    if (state.flushing || navigator.onLine === false || !tokenValid(60)) return Promise.resolve();
    var q = queue(); if (!q.length) return Promise.resolve();
    state.flushing = true;
    var chain = Promise.resolve();
    q.forEach(function (item) {
      chain = chain.then(function () {
        if (item.__stop) return;
        return post(item.fn, item.args).then(function () { item.__done = true; }, function (e) {
          if (isNetworkError(e)) { q.forEach(function (x) { x.__stop = true; }); return; }
          item.error = e.message || 'Could not be sent.';
        });
      });
    });
    return chain.then(function () {
      var left = q.filter(function (x) { return !x.__done; }).map(function (x) { delete x.__stop; return x; });
      store(K.queue, left.length ? left : null); state.flushing = false; renderNet();
    }, function () { state.flushing = false; });
  }

  window.PREPLAB_CALL = function (fn, args) {
    var online = navigator.onLine !== false;
    if (fn === 'apiBootstrap' && !online) {
      var cached = loadJson(K.boot, null);
      if (cached) { window.__offline = true; state.loaded = true; hideGate(); renderNet(); return Promise.resolve(cached); }
    }
    if (fn === 'apiLogHours' && !online) { enqueue(fn, args); return Promise.resolve({ ok: true, queued: true, sessionId: '', specimenTotal: null }); }
    return post(fn, args).then(function (result) {
      if (fn === 'apiBootstrap') { store(K.boot, result); window.__offline = false; state.loaded = true; hideGate(); renderNet(); }
      if (queue().length) flushQueue();
      return result;
    }, function (e) {
      if (isNetworkError(e)) {
        if (fn === 'apiLogHours') { enqueue(fn, args); return { ok: true, queued: true, sessionId: '', specimenTotal: null }; }
        if (fn === 'apiBootstrap') { var c = loadJson(K.boot, null); if (c) { window.__offline = true; state.loaded = true; hideGate(); renderNet(); return c; } }
        if (fn === 'apiBootstrap') showProblem('No connection. Check your internet and try again.');
        throw new Error('You are offline. This needs a connection.');
      }
      if (fn === 'apiBootstrap') showProblem(e.message || 'The app could not load.');
      throw e;
    });
  };

  // ---------------------------------------------------------------- status chip + sign out
  function renderNet() {
    var host = document.querySelector('header');
    if (!host) return;
    var chip = document.getElementById('netstate');
    if (!chip) {
      chip = document.createElement('button');
      chip.id = 'netstate';
      chip.style.cssText = 'background:#ffffff22;color:#fff;border:0;border-radius:999px;padding:5px 12px;font-size:13px;cursor:pointer;display:none';
      chip.addEventListener('click', showQueue);
      var who = document.getElementById('who'); host.insertBefore(chip, who);
      var out = document.createElement('button');
      out.id = 'signout'; out.textContent = 'Sign out';
      out.style.cssText = 'background:transparent;color:#cfd8ea;border:0;font-size:13px;cursor:pointer;text-decoration:underline';
      out.addEventListener('click', signOut); host.appendChild(out);
    }
    var n = queue().length, off = navigator.onLine === false || window.__offline;
    var text = (off ? 'Offline' : '') + (off && n ? ' · ' : '') + (n ? n + ' waiting to send' : '');
    chip.textContent = text; chip.style.display = text ? '' : 'none';
    if (queue().some(function (x) { return x.error; })) chip.style.background = '#b42318';
    else chip.style.background = '#ffffff22';
  }
  function showQueue() {
    var q = queue(); if (!q.length || !window.ask || !window.el) return;
    var list = window.el('div', {}, q.map(function (x) {
      var a = x.args[0] || {};
      return window.el('div', { style: 'border-bottom:1px solid #e3e7ee;padding:8px 0' },
        window.el('div', { text: (a.date || '') + ' · ' + (a.hours || '') + ' h · ' + (a.activity || '') }),
        x.error ? window.el('div', { class: 'err', text: x.error }) : window.el('div', { class: 'muted', text: 'Waiting for a connection' }),
        window.el('button', { class: 'btn', style: 'margin-top:6px', text: 'Discard', onclick: function (e) { var nq = queue().filter(function (y) { return y.id !== x.id; }); store(K.queue, nq.length ? nq : null); renderNet(); e.target.closest('.overlay').remove(); if (nq.length) showQueue(); } }));
    }));
    window.ask({ title: 'Entries waiting to send', body: list, buttons: [{ label: 'Close', value: null }] });
  }

  // ---------------------------------------------------------------- never a silent blank screen
  function reportError(msg) {
    var bar = document.getElementById('diagbar');
    if (!bar && document.body) {
      bar = document.createElement('div'); bar.id = 'diagbar';
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:200;background:#b42318;color:#fff;font:13px/1.4 Arial,sans-serif;padding:10px 14px;word-break:break-word;max-height:40vh;overflow:auto';
      bar.addEventListener('click', function () { bar.remove(); });
      document.body.appendChild(bar);
    }
    if (bar) bar.textContent = 'Something went wrong: ' + msg + '  (tap to dismiss)';
  }
  window.addEventListener('error', function (e) { reportError((e && e.message) || 'unknown error'); });
  window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; reportError((r && r.message) || String(r || 'unknown error')); });

  // ---------------------------------------------------------------- start
  function beginApp() {
    if (state.started) return;
    state.started = true;
    var go = function () { if (typeof window.start === 'function') window.start(); renderNet(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
  }
  function boot() {
    buildGate();
    window.addEventListener('online', function () { window.__offline = false; renderNet(); flushQueue(); });
    window.addEventListener('offline', function () { renderNet(); });
    if (!CFG.apiUrl || !CFG.clientId || /PASTE/.test(CFG.apiUrl + CFG.clientId)) {
      showGate('This app has not been configured yet. Fill in config.js (see SETUP-PWA.md).');
      return;
    }
    if (tokenValid(60)) { beginApp(); flushQueue(); return; }
    if (navigator.onLine === false && loadJson(K.boot, null)) { beginApp(); return; }   // open offline from the last visit
    showGate('Sign in with your Google account to continue.');
    initGis(function (ok) { if (ok) { try { window.google.accounts.id.prompt(); } catch (e) { /* the button is shown */ } } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
  window.PREPLAB_DEBUG = { state: state, queue: queue, flush: flushQueue };
})();
