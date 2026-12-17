// lib/shared.js
// Firebase Admin init + the requireUser middleware. Same Firebase project as the main site and the affiliate
// service (mindshiftbooks-c4451), so authors use their normal MindShift accounts.
const admin = require('firebase-admin');

try {
  if (process.env.SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    console.log('firebase-admin initialized, project_id =', serviceAccount.project_id);
  } else {
    admin.initializeApp();
    console.log('firebase-admin initialized from default credentials');
  }
} catch (e) {
  console.error('firebase-admin init FAILED:', e.message || e);
}

const FIRESTORE_DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || null;
const db = admin.apps.length
  ? (FIRESTORE_DATABASE_ID ? require('firebase-admin/firestore').getFirestore(admin.app(), FIRESTORE_DATABASE_ID) : admin.firestore())
  : null;

// The browser signs in with Firebase and sends its ID token as "Authorization: Bearer <token>".
async function requireUser(req, res, next) {
  try {
    const [scheme, token] = (req.headers.authorization || '').split(' ');
    if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Please sign in to continue.' });
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    req.userEmail = (decoded.email || '').toLowerCase();
    req.userName = decoded.name || null;
    req.emailVerified = decoded.email_verified === true;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }
}

const BREVO_API_KEY = process.env.BREVO_API_KEY || null;
const BREVO_SENDER_NAME = process.env.BREVO_SENDER_NAME || 'MindShift Publishing';
const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL || 'contact@mindshiftbooks.shop';
const MIN_PAYOUT = 5000;   // ₦5,000 minimum, same as affiliates
const lagosNow = () => new Date(Date.now() + 3600000);
// Next Monday (Lagos) — payouts are queued every Monday, same schedule as the affiliate program.
function nextMondayISO() {
  const now = lagosNow();
  let ahead = (8 - now.getUTCDay()) % 7; if (ahead === 0) ahead = 7;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead)).toISOString().slice(0, 10);
}

// Tiny in-memory TTL cache for read-mostly lookups (profile, platform terms) so every dashboard call doesn't repeat them.
const _memo = new Map();
async function memo(key, ms, fn) {
  const hit = _memo.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  const val = await fn();
  _memo.set(key, { val, exp: Date.now() + ms });
  if (_memo.size > 2000) { const now = Date.now(); for (const [k, v] of _memo) if (v.exp < now) _memo.delete(k); }
  return val;
}
const memoDrop = (key) => _memo.delete(key);

module.exports = { memo, memoDrop, admin, db, requireUser, BREVO_API_KEY, BREVO_SENDER_NAME, BREVO_SENDER_EMAIL, MIN_PAYOUT, lagosNow, nextMondayISO };
