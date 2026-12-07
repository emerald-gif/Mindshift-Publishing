// public/auth.js — sign-in state for the publishing site.
// There is no login form here. Signed-out people are sent to the main site's /login and come back signed in:
// Firebase sessions are per-origin, so on arrival we ask OUR server (which can read the shared .mindshiftbooks.shop
// cookie) for a one-time Firebase token and sign in with it. Needs the Firebase compat SDK scripts loaded first.
(function () {
  var CFG = {
    apiKey: "AIzaSyDTn70s1_uIiSOR6lPLY_nKh8Ff1FViFCs",
    authDomain: "mindshiftbooks-c4451.firebaseapp.com",
    projectId: "mindshiftbooks-c4451",
    appId: "1:388697987853:web:f023df9412c22285012e44"
  };
  // Add ?authdebug=1 to any page's address to see a small box with what sign-in is doing (for troubleshooting).
  var DEBUG = /[?&]authdebug=1/.test(location.search), dbgEl, dbg = { sdk: !!window.firebase, status: '-', signin: '-', user: '-' };
  function show() {
    if (!DEBUG) return;
    if (!dbgEl) { dbgEl = document.createElement('pre'); dbgEl.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:99999;margin:0;padding:10px;background:#111;color:#9f9;font:12px/1.4 monospace;white-space:pre-wrap;border-radius:8px'; document.body.appendChild(dbgEl); }
    dbgEl.textContent = 'sdk loaded: ' + dbg.sdk + '\nsession status: ' + dbg.status + '\ncustom sign-in: ' + dbg.signin + '\nuser: ' + dbg.user;
  }
  if (!window.firebase) { show(); return; }
  if (!firebase.apps.length) firebase.initializeApp(CFG);
  var auth = firebase.auth();
  var listeners = [], current, restoreTried = false, resolveReady;
  var ready = new Promise(function (r) { resolveReady = r; });

  // No user on this origin: is the person signed in on the main site? If so, sign in here with a custom token.
  async function tryRestore() {
    if (restoreTried) return false;           // one attempt per page load, so a failed restore can't loop
    restoreTried = true;
    try {
      var res = await fetch('/api/session/status', { credentials: 'same-origin' });
      dbg.status = 'HTTP ' + res.status; show();
      if (!res.ok) return false;
      var d = await res.json();
      dbg.status += d.loggedIn ? ' loggedIn' : ' not logged in'; show();
      if (!d.loggedIn || !d.customToken) return false;
      await auth.signInWithCustomToken(d.customToken);
      dbg.signin = 'ok'; show();
      return true;                             // onAuthStateChanged fires again with the real user
    } catch (e) {
      dbg.signin = 'FAILED ' + ((e && (e.code || e.message)) || e); show();
      try { console.error('[publishing auth] restore failed', e); } catch (x) {}
      return false;
    }
  }

  // Refresh the shared cookie so the other sites keep seeing this sign-in.
  function sync(user) {
    return user.getIdToken().then(function (t) {
      return fetch('/api/session/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + t }, keepalive: true });
    }).catch(function () {});
  }

  auth.onAuthStateChanged(async function (user) {
    if (!user && await tryRestore()) return;   // wait for the restored sign-in instead of reporting a false sign-out
    current = user || null;
    dbg.user = current ? (current.email || current.uid) : 'none'; show();
    if (current) sync(current);
    resolveReady(current);
    listeners.forEach(function (fn) { try { fn(current); } catch (e) {} });
  });

  async function signOut() {
    try {
      if (auth.currentUser) {
        var t = await auth.currentUser.getIdToken();
        await fetch('/api/session/clear', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
      }
    } catch (e) {}
    return auth.signOut();
  }

  window.MSBAuth = {
    ready: ready,
    getUser: function () { return auth.currentUser; },
    getIdToken: function () { return auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null); },
    onChange: function (fn) { listeners.push(fn); if (current !== undefined) fn(current); },
    // Send a signed-out person to log in on the main site; they return to `next` (a path on this site).
    signIn: function (next) { location.href = '/login?next=' + encodeURIComponent(next || (location.pathname + location.search)); },
    signOut: signOut
  };
})();
