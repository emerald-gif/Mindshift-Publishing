// routes/notifications.js — the bell on the MindShift Publishing dashboard.
//   GET  /api/publishing/notifications        -> { items, unread }   (newest first, last 60)
//   GET  /api/publishing/notifications/count  -> { unread }  (what the bell polls)
//   POST /api/publishing/notifications/read   { ids: [...] } or { all: true }
// Reads the shared workNotifications collection (app === 'author').
const express = require('express');
const { admin, db, requireUser } = require('../lib/shared');
const router = express.Router();
const APP = 'author';
const iso = t => (t && t.toDate ? t.toDate().toISOString() : null);
const wrap = (fn, msg) => async (req, res) => { try { await fn(req, res); } catch (e) { console.error(req.path, e); if (!res.headersSent) res.status(500).json({ error: msg }); } };

async function mine(uid) {
  const FP = admin.firestore.FieldPath;
  // Doc ids start with the uid + an inverted timestamp, so ascending id order is newest-first.
  return db.collection('workNotifications').where(FP.documentId(), '>=', uid + '_').where(FP.documentId(), '<', uid + '_\uf8ff').limit(120).get();
}
router.get('/api/publishing/notifications', requireUser, wrap(async (req, res) => {
  const snap = await mine(req.uid);
  const rows = snap.docs.filter(d => d.data().app === APP).slice(0, 60);
  res.json({
    items: rows.map(d => { const x = d.data(); return { id: d.id, kind: x.kind, title: x.title, body: x.body, link: x.link, read: !!x.read, createdAt: iso(x.createdAt) }; }),
    unread: rows.filter(d => !d.data().read).length
  });
}, 'Could not load notifications.'));

// The bell polls this every few seconds: only the unread number, no item payload.
router.get('/api/publishing/notifications/count', requireUser, wrap(async (req, res) => {
  const snap = await mine(req.uid);
  res.json({ unread: snap.docs.filter(d => { const x = d.data(); return x.app === APP && !x.read; }).length });
}, 'Could not load notifications.'));

router.post('/api/publishing/notifications/read', requireUser, wrap(async (req, res) => {
  const snap = await mine(req.uid);
  const want = (req.body || {}).all === true ? null : new Set((Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(String));
  const batch = db.batch(); let n = 0;
  snap.docs.forEach(d => { const x = d.data(); if (x.app === APP && !x.read && (!want || want.has(d.id))) { batch.update(d.ref, { read: true }); n += 1; } });
  if (n) await batch.commit();
  res.json({ ok: true, updated: n });
}, 'Could not update notifications.'));

module.exports = router;
