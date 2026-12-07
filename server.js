// MindShift Publishing — standalone site (its own repo + its own Render service).
// While SITE_LIVE is not "true" the whole site tells search engines to stay away (robots.txt + X-Robots-Tag),
// so it can be deployed and tested before launch. Flip SITE_LIVE=true on Render the day you launch.
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const LIVE = process.env.SITE_LIVE === 'true';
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

app.use((req, res, next) => { if (!LIVE) res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
app.get('/robots.txt', (req, res) => res.type('text/plain').send(LIVE ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n'));
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

const page = file => (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(PUB, file)); };
app.get('/', page('index.html'));
// Pages that don't exist yet. Replace each line with the real page as you build it.
['/apply', '/login'].forEach(r => app.get(r, page('building.html')));

app.use(express.static(PUB, {
  index: false,
  setHeaders: (res, f) => {
    if (/\.(?:jpe?g|png|webp|gif|svg|ico|woff2?)$/i.test(f)) res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    else res.setHeader('Cache-Control', 'no-cache');
  }
}));

app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
app.listen(PORT, () => console.log(`MindShift Publishing on :${PORT} (${LIVE ? 'LIVE' : 'pre-launch, hidden from search'})`));
