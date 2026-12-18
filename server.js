// MindShift Publishing — standalone site (its own repo + its own Render service).
// While SITE_LIVE is not "true" the whole site tells search engines to stay away (robots.txt + X-Robots-Tag),
// so it can be deployed and tested before launch. Flip SITE_LIVE=true on Render the day you launch.
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { requireUser } = require('./lib/shared');

const app = express();
const PORT = process.env.PORT || 3000;
const LIVE = process.env.SITE_LIVE === 'true';
const MAIN_SITE_URL = (process.env.PUBLIC_URL || 'https://mindshiftbooks.shop').replace(/\/$/, '');
const PUB = path.join(__dirname, 'public');

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: { policy: 'same-site' }
}));
app.use(compression());
app.use(express.json({ limit: '100kb' }));
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests, please try again later.' } }));

app.use((req, res, next) => { if (!LIVE) res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
app.get('/robots.txt', (req, res) => res.type('text/plain').send(LIVE ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n'));
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// ── Accounts ───────────────────────────────────────────────────────────────
// Same accounts as MindShift Books. Login and signup live on the main site; people come back here signed in
// (see public/auth.js + routes/session.js for the cross-subdomain relay).
app.use('/', require('./routes/session'));
function toMainSite(mainPath) {
  return (req, res) => {
    let next = String(req.query.next || '/');
    if (!/^\/(?!\/)/.test(next)) next = '/';                       // only paths on this site
    const origin = req.protocol + '://' + req.get('host');
    res.redirect(302, MAIN_SITE_URL + mainPath + '?returnTo=' + encodeURIComponent(origin + next));
  };
}
app.get('/login', toMainSite('/login'));
app.get('/signup', toMainSite('/signup'));
app.use(require('./routes/author'));
app.use(require('./routes/currency-pref'));
app.use(require('./routes/analytics'));
app.use(require('./routes/notifications'));
app.get('/api/me', requireUser, (req, res) => res.json({ uid: req.uid, email: req.userEmail, name: req.userName }));

const page = file => (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(PUB, file)); };
app.get('/', page('index.html'));
// /apply and /dashboard are the author dashboard (first visit = the short "become an author" form).
app.get('/welcome', page('welcome.html'));
app.get('/apply', page('dashboard.html'));
app.get('/dashboard', page('dashboard.html'));

app.use(express.static(PUB, {
  index: false,
  setHeaders: (res, f) => {
    if (/\.(?:jpe?g|png|webp|gif|svg|ico|woff2?)$/i.test(f)) res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    else res.setHeader('Cache-Control', 'no-cache');
  }
}));

app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
app.listen(PORT, () => console.log(`MindShift Publishing on :${PORT} (${LIVE ? 'LIVE' : 'pre-launch, hidden from search'})`));
