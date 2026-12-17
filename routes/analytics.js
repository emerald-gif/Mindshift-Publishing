// routes/analytics.js — author analytics + abandoned checkouts.
// Numbers come from per-day counters the main store keeps (authorDaily), the author's affiliate links/commissions,
// and checkouts that started for the author's books (authorCheckouts). Buyers' emails are shown to the author who
// sold them the book (Customers + Abandoned Checkout); affiliates stay masked.
const express = require('express');
const { admin, db, requireUser } = require('../lib/shared');

const router = express.Router();
const tsIso = t => (t && t.toDate ? t.toDate().toISOString() : null);
const wrap = (fn, msg) => async (req, res) => {
  try { await fn(req, res); } catch (e) { console.error(req.method, req.path, e); if (!res.headersSent) res.status(500).json({ error: msg }); }
};
const lagosDay = (ms) => new Date(ms + 3600000).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ABANDONED_AFTER_MS = 60 * 60 * 1000;   // a started checkout counts as abandoned after an hour

function resolveRange(q) {
  const today = lagosDay(Date.now());
  const key = String(q.range || '30d');
  if (key === 'custom' && DAY_RE.test(String(q.from)) && DAY_RE.test(String(q.to)) && q.from <= q.to) return { key, from: String(q.from), to: String(q.to) > today ? today : String(q.to) };
  if (key === 'all') return { key, from: '2000-01-01', to: today };
  const days = { '7d': 7, '30d': 30, '90d': 90 }[key] || 30;
  return { key: ['7d', '30d', '90d'].includes(key) ? key : '30d', from: addDays(today, -(days - 1)), to: today };
}
// "Ayo Odusanya" -> "Ayo O." — authors see which affiliates sell their books, not full identities.
const maskName = (n) => { const p = String(n || '').trim().split(/\s+/).filter(Boolean); return p.length ? (p.length > 1 ? `${p[0]} ${p[p.length - 1][0].toUpperCase()}.` : p[0]) : 'Affiliate'; };
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

async function myBooks(uid) {
  const snap = await db.collection('authorBooks').where('authorUid', '==', uid).limit(200).get();
  const m = {}; snap.forEach(d => { m[d.id] = { title: d.data().title || 'Untitled book', coverUrl: d.data().coverUrl || null }; });
  return m;
}
async function requireAuthor(req, res) {
  const s = await db.collection('authors').doc(req.uid).get();
  if (!s.exists) { res.status(404).json({ error: 'Set up your author profile first.', code: 'no_author' }); return false; }
  return true;
}

router.get('/api/publishing/analytics', requireUser, wrap(async (req, res) => {
  if (!(await requireAuthor(req, res))) return;
  const range = resolveRange(req.query);
  const FP = admin.firestore.FieldPath;
  const [books, snap] = await Promise.all([
    myBooks(req.uid),
    db.collection('authorDaily').where(FP.documentId(), '>=', `${req.uid}_${range.from}`).where(FP.documentId(), '<=', `${req.uid}_${range.to}`).limit(1100).get()
  ]);

  const total = { views: 0, checkouts: 0, sales: 0, revenue: 0, royalty: 0 };
  const byDay = {}, byBook = {};
  snap.forEach(d => {
    const x = d.data(), day = x.date;
    const dd = byDay[day] || (byDay[day] = { views: 0, sales: 0, royalty: 0 });
    Object.keys(x.byBook || {}).forEach(id => {
      const b = x.byBook[id], bk = byBook[id] || (byBook[id] = { views: 0, checkouts: 0, sales: 0, revenue: 0, royalty: 0 });
      for (const k of ['views', 'checkouts', 'sales', 'revenue', 'royalty']) { const v = Number(b[k]) || 0; bk[k] += v; total[k] += v; }
      dd.views += Number(b.views) || 0; dd.sales += Number(b.sales) || 0; dd.royalty += Number(b.royalty) || 0;
    });
  });

  // Day-by-day series (zero-filled), capped so "All time" stays small.
  let from = range.from;
  if (range.key === 'all') from = Object.keys(byDay).sort()[0] || range.to;
  const series = [];
  for (let d = from, n = 0; d <= range.to && n < 400; d = addDays(d, 1), n++) series.push({ d, ...(byDay[d] || { views: 0, sales: 0, royalty: 0 }) });

  // Affiliates selling these books (all time, masked names).
  const ids = Object.keys(books), aff = {};
  const commissions = [], links = [];
  for (const c of chunk(ids, 30).slice(0, 3)) {
    const [cs, ls] = await Promise.all([
      db.collection('affiliateCommissions').where('productId', 'in', c).limit(500).get(),
      db.collection('affiliateLinks').where('productId', 'in', c).limit(500).get()
    ]);
    cs.forEach(d => commissions.push(d.data())); ls.forEach(d => links.push(d.data()));
  }
  const row = (code) => aff[code] || (aff[code] = { code, clicks: 0, sales: 0, commission: 0, invited: false });
  links.forEach(l => { if (l.affiliateCode) row(l.affiliateCode).clicks += Number(l.clicks) || 0; });
  commissions.forEach(c => {
    if (!c.affiliateCode || ['cancelled', 'refunded'].includes(c.status)) return;
    const r = row(c.affiliateCode); r.sales += 1; r.commission += Number(c.amount) || 0; if (c.invited) r.invited = true;
  });
  const top = Object.values(aff).sort((a, b) => b.commission - a.commission || b.clicks - a.clicks).slice(0, 25);
  const names = {};
  if (top.length) { const docs = await db.getAll(...top.map(a => db.collection('affiliates').doc(a.code))); docs.forEach(d => { if (d.exists) names[d.id] = d.data().name; }); }

  res.json({
    range,
    metrics: { ...total, conversionRate: total.views ? total.sales / total.views : 0, checkoutRate: total.views ? total.checkouts / total.views : 0 },
    series,
    products: Object.keys(byBook).map(id => ({ productId: id, title: (books[id] || {}).title || 'Removed book', coverUrl: (books[id] || {}).coverUrl || null, ...byBook[id] }))
      .sort((a, b) => b.royalty - a.royalty || b.views - a.views),
    affiliates: top.map(a => ({ name: maskName(names[a.code]), invited: a.invited, clicks: a.clicks, sales: a.sales, commission: a.commission }))
  });
}, 'Could not load your analytics.'));

router.get('/api/publishing/abandoned', requireUser, wrap(async (req, res) => {
  if (!(await requireAuthor(req, res))) return;
  const [books, snap] = await Promise.all([myBooks(req.uid), db.collection('authorCheckouts').where('authorUid', '==', req.uid).limit(500).get()]);
  const now = Date.now();
  const rows = []; let recovered = 0, paid = 0;
  snap.forEach(d => {
    const x = d.data();
    if (x.status === 'recovered') { recovered += 1; return; }
    if (x.status === 'paid') { paid += 1; return; }
    const started = x.startedAt && x.startedAt.toMillis ? x.startedAt.toMillis() : 0;
    rows.push({
      id: d.id, productId: x.bookId, email: x.email || null, name: x.buyerName || null, title: (books[x.bookId] || {}).title || 'Removed book', amount: x.amount || 0, startedAt: tsIso(x.startedAt),
      status: now - started > ABANDONED_AFTER_MS ? 'Abandoned' : 'In progress'
    });
  });
  rows.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  res.json({ rows, recovered, completed: paid });
}, 'Could not load abandoned checkouts.'));

// Customers = people who bought one of this author's books. Built from the author's royalty ledger (one row per
// book sold; the main store saves the buyer's email/name on each). Sales from before that was added have no email.
router.get('/api/publishing/customers', requireUser, wrap(async (req, res) => {
  if (!(await requireAuthor(req, res))) return;
  const FP = admin.firestore.FieldPath;
  const snap = await db.collection('authorRoyalties').where(FP.documentId(), '>=', req.uid + '_').where(FP.documentId(), '<', req.uid + '_\uf8ff').limit(2000).get();
  const by = {}; let noEmail = 0;
  snap.forEach(d => {
    const r = d.data();
    if (['refunded', 'cancelled'].includes(r.status)) return;
    const email = String(r.customerEmail || '').trim().toLowerCase();
    if (!email) { noEmail += 1; return; }
    const c = by[email] || (by[email] = { email, name: null, orders: new Set(), spent: 0, firstAt: null, lastAt: null, purchases: [] });
    if (r.customerName && !c.name) c.name = r.customerName;
    const at = tsIso(r.createdAt);
    if (r.orderReference) c.orders.add(r.orderReference);
    c.spent += Number(r.saleAmount) || 0;
    if (at && (!c.firstAt || at < c.firstAt)) c.firstAt = at;
    if (at && (!c.lastAt || at > c.lastAt)) c.lastAt = at;
    c.purchases.push({ book: r.bookTitle || 'Book', amount: Number(r.saleAmount) || 0, date: at, reference: r.orderReference || null });
  });
  const customers = Object.values(by).map(c => ({
    email: c.email, name: c.name, orders: c.orders.size || c.purchases.length, books: c.purchases.length, spent: c.spent, firstAt: c.firstAt, lastAt: c.lastAt,
    purchases: c.purchases.sort((a, b) => (b.date || '').localeCompare(a.date || ''))
  })).sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  res.json({ customers, withoutEmail: noEmail });
}, 'Could not load your customers.'));

module.exports = router;
