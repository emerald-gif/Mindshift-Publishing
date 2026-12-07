# MindShift Publishing

Standalone site for authors. Own repo, own Render service.

## Deploy (Render)
- Build command: `npm install`
- Start command: `npm start`
- Environment: `SITE_LIVE=false` until launch (hides the site from Google), then `SITE_LIVE=true`
- Custom domain: add it in Render, then add the CNAME at your DNS (e.g. `publish.mindshiftbooks.shop`)

## Pages
- `/` landing page (`public/index.html`)
- `/apply`, `/login` placeholders (`public/building.html`) until those pages are built
- `/healthz` for Render's health check
