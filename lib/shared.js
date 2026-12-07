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

module.exports = { admin, db, requireUser };
