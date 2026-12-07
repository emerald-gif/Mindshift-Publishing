# MindShift Publishing

Standalone site for authors. Own repo, own Render service, same Firebase accounts as MindShift Books.

## Render environment
| Key | Value |
|---|---|
| `SERVICE_ACCOUNT_JSON` | same Firebase service account as the main and affiliate services |
| `USER_SESSION_SECRET` | **exactly the same value** as the main and affiliate services (otherwise cross-site sign-in silently fails) |
| `FIRESTORE_DATABASE_ID` | only if the main site uses a non-default database |
| `PUBLIC_URL` | `https://mindshiftbooks.shop` |
| `SITE_LIVE` | `false` until launch (hides the site from Google), then `true` |

Custom domain: add it in Render, then a CNAME at your DNS (e.g. `publish.mindshiftbooks.shop`). It must end in `.mindshiftbooks.shop` so the shared login cookie and the main site's returnTo check both work.

## How sign-in works
- No login form here. `/login` and `/signup` redirect to the main site, which sends people back to the page they came from.
- On arrival `public/auth.js` asks `/api/session/status` (routes/session.js) for a one-time Firebase token, using the shared `.mindshiftbooks.shop` cookie, and signs the person in.
- Server routes that need an account use `requireUser` (lib/shared.js) and read the Firebase ID token from the `Authorization: Bearer` header. `GET /api/me` is a working example.

## Pages
- `/` landing (`public/index.html`)
- `/apply` placeholder (`public/building.html`) until the application form is built
- `/healthz` for Render

## Author dashboard (`/dashboard`, also `/apply`)
Books (general MindShift categories + up to 3 topics) · Affiliate · Earnings · Payout settings.
Extra Render env: `BREVO_API_KEY` (bank-change code email, template 3 — same as affiliates).

### Money (works like the affiliate program, KDP-style report)
- Author earns `authorRoyaltyRate` (default 70%) of each sale. Settings doc `settings/publishing`: `{ authorRoyaltyRate, royaltyHoldDays }`.
- Royalty: Pending -> Confirmed after the hold -> available. Monday batch (affiliate service) queues anything >= ₦5,000 with bank details; admin marks it paid in the usual Payouts screen (`kind:'author'`).
- Created at fulfilment by the main service (`server/author-royalties.js`).

### Affiliate (two ways, no default %)
1. Per book: author switches affiliate on and sets the commission (1% – their royalty %). Paid out of the author's share.
2. Invite one affiliate by email: stored in `affiliateInvites`. **No email is sent**; it shows on that affiliate's Products screen, they accept, and get a link at the invited rate.

### Still to build before books can sell
Manuscript upload, review flow, and store checkout/`/review` pages reading `authorBooks`. Until an admin sets a book to `published` (`POST /api/admin/author-books/:id/status` on the affiliate service) it earns nothing.
