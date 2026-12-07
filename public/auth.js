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
  if (!window.firebase) return;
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
      if (!res.ok) return false;
      var d = await res.json();
      if (!d.loggedIn || !d.customToken) return false;
      await auth.signInWithCustomToken(d.customToken);
      return true;                             // onAuthStateChanged fires again with the real user
    } catch (e) { return false; }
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
