// routes/author.js — everything an author does on MindShift Publishing:
//   join · books (general MindShift categories) · affiliate settings + invites · earnings/royalties · bank payout details.
// Money works exactly like the affiliate program: royalties are Pending -> Confirmed (after a hold) -> available;
// the Monday batch (run by the affiliate service) queues anything >= ₦5,000 once bank details exist, and the admin pays it.
const express = require('express');
const crypto = require('crypto');
const { memo, memoDrop, admin, db, requireUser, BREVO_API_KEY, BREVO_SENDER_NAME, BREVO_SENDER_EMAIL, MIN_PAYOUT, nextMondayISO } = require('../lib/shared');
const { CATEGORIES, BY_CODE } = require('../lib/categories');
const cloud = require('../lib/cloudinary');
const { notify } = require('../lib/notify');
const LANGUAGES = ['English', 'French', 'Yoruba', 'Igbo', 'Hausa', 'Nigerian Pidgin', 'Swahili', 'Arabic', 'Portuguese', 'Spanish', 'Other'];
const MAX_PDF_MB = Number(process.env.MAX_PDF_MB || 10);   // Cloudinary's raw-file limit on the free plan

const router = express.Router();
const activityMail = require('../lib/activity-mail');   // template 16: publishing activity emails
const TS = admin.firestore.Timestamp;
const FV = admin.firestore.FieldValue;
const BREVO_WELCOME_TEMPLATE_ID = 14;      // "Congratulations, you're now a MindShift Publisher"
const BREVO_BANK_OTP_TEMPLATE_ID = 13;   // same code-email template as affiliates
const tsIso = t => (t && t.toDate ? t.toDate().toISOString() : null);
const tsMs = t => (t && t.toMillis ? t.toMillis() : 0);
const normEmail = e => String(e || '').trim().toLowerCase();
const wrap = (fn, msg) => async (req, res) => {
  try { await fn(req, res); } catch (e) { console.error(req.method, req.path, e); if (!res.headersSent) res.status(500).json({ error: msg }); }
};

// Platform terms (settings/publishing). Defaults: authors keep 90% of each sale; royalties stay Pending for 24 hours.
const getTerms = () => memo('terms', 60000, getTermsFresh);
async function getTermsFresh() {
  let s = {};
  try { const d = await db.collection('settings').doc('publishing').get(); if (d.exists) s = d.data() || {}; } catch (e) {}
  const r = Number(s.authorRoyaltyRate);
  return { royaltyRate: Number.isFinite(r) && r >= 0.1 && r <= 0.95 ? r : 0.90, holdDays: Number.isFinite(Number(s.royaltyHoldDays)) ? Number(s.royaltyHoldDays) : 1 };
}

// ── Categories (public) ───────────────────────────────────────────────────
router.get('/api/publishing/categories', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json({ categories: CATEGORIES, languages: LANGUAGES });
});

// The person's MindShift profile (name, picture, username) as it is on the main app right now.
const platformProfile = (uid) => memo('profile:' + uid, 60000, () => platformProfileFresh(uid));
async function platformProfileFresh(uid) {
  let u = {};
  try { const d = await db.collection('users').doc(uid).get(); if (d.exists) u = d.data() || {}; } catch (e) {}
  let name = String(u.name || u.displayName || '').trim(), photo = u.photo || '';
  if (!name || !photo) {
    try { const r = await admin.auth().getUser(uid); name = name || r.displayName || ''; photo = photo || r.photoURL || ''; } catch (e) {}
  }
  return { name: name.slice(0, 60), photo, username: u.username || '' };
}
async function renameBooks(uid, authorName) {
  const books = await db.collection('authorBooks').where('authorUid', '==', uid).limit(400).get();
  if (!books.empty) { const batch = db.batch(); books.forEach(d => batch.update(d.ref, { authorName })); await batch.commit(); }
}

// ── Author profile ────────────────────────────────────────────────────────
async function loadAuthor(req, res) {
  const snap = await db.collection('authors').doc(req.uid).get();
  if (!snap.exists) { res.status(404).json({ error: 'Set up your author profile first.', code: 'no_author' }); return null; }
  const a = snap.data();
  if ((a.status || 'active') !== 'active') { res.status(403).json({ error: 'Your author account is suspended. Contact contact@mindshiftbooks.shop.', code: 'suspended' }); return null; }
  return { ref: snap.ref, data: a };
}

router.get('/api/publishing/me', requireUser, wrap(async (req, res) => {
  const [snap, terms] = await Promise.all([db.collection('authors').doc(req.uid).get(), getTerms()]);
  if (!snap.exists) return res.json({ author: null, photo: (await platformProfile(req.uid)).photo, terms: { royaltyPercent: Math.round(terms.royaltyRate * 100) } });
  const a = snap.data();
  const p = await platformProfile(req.uid);
  // The name on their books is always their profile name.
  if (p.name.length >= 2 && a.penName !== p.name) {
    await renameBooks(req.uid, p.name);
    await snap.ref.update({ penName: p.name, name: p.name });
    a.penName = a.name = p.name;
  }
  const earned = a.earned || 0, paidOut = a.paidOut || 0, queued = Math.max(0, a.pendingPayout || 0);
  const available = Math.max(0, earned - paidOut - queued);
  res.json({
    photo: p.photo,
    author: {
      welcomed: !!a.welcomeSeen, penName: a.penName, name: a.name, profileName: p.name || a.name, photo: p.photo, username: p.username, email: a.email, phone: a.phone || null, status: a.status || 'active', bank: a.bank || null,
      sales: a.sales || 0, pendingPayout: queued, totalEarned: earned, totalPaidOut: paidOut, queuedPayout: queued,
      pendingRoyalty: Math.max(0, a.pendingRoyalty || 0), availableBalance: available,
      minPayout: MIN_PAYOUT, remainingToMinimum: Math.max(0, MIN_PAYOUT - available), nextPayoutDate: nextMondayISO()
    },
    terms: { royaltyPercent: Math.round(terms.royaltyRate * 100), holdDays: terms.holdDays }
  });
}, 'Could not load your author account.'));

// No sign-up form: the author profile is created from the account they're signed in with.
// The display name defaults to the account name and can be changed while preparing a book (or below).
router.post('/api/publishing/join', requireUser, wrap(async (req, res) => {
  const ref = db.collection('authors').doc(req.uid);
  const cur = await ref.get();
  if (cur.exists) {
    // Publishers from before the welcome screen: tapping Enter for the first time completes it and sends the email.
    if (!cur.data().welcomeSeen) {
      await ref.update({ welcomeSeen: true });
      welcomeOnce(ref, cur.data().email || req.userEmail, cur.data().penName || cur.data().name);
    }
    return res.json({ ok: true, existing: true });
  }
  const user = await db.collection('users').doc(req.uid).get();
  const u = user.exists ? user.data() : {};
  let name = String(u.name || u.displayName || req.userName || '').trim();
  if (name.length < 2) name = String(req.userEmail || '').split('@')[0] || 'Author';
  name = name.slice(0, 60);
  await ref.set({
    uid: req.uid, penName: name, name: name, email: req.userEmail, phone: null,
    bank: null, status: 'active', sales: 0, earned: 0, paidOut: 0, pendingPayout: 0, pendingRoyalty: 0, welcomeSeen: true, createdAt: TS.now()
  });
  res.json({ ok: true });
  welcomeOnce(ref, req.userEmail, name);   // first time only (an existing profile returned above); never blocks sign-up
}, 'Could not set up your author profile.'));

// Claim the right to send first, so two requests at once can't send it twice; give the claim back if sending fails.
async function welcomeOnce(ref, email, name) {
  try {
    if (!BREVO_API_KEY || !email) return;
    const won = await db.runTransaction(async (t) => {
      const cur = await t.get(ref);
      if (!cur.exists || cur.data().welcomeSentAt) return false;
      t.update(ref, { welcomeSentAt: TS.now() });
      return true;
    });
    if (!won) return;
    if (!(await sendWelcomeEmail(email, name))) await ref.update({ welcomeSentAt: null });
  } catch (e) { console.error('publisher welcome email claim failed', e.message || e); }
}

async function sendWelcomeEmail(email, name) {
  if (!BREVO_API_KEY || !email) return false;
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: { accept: 'application/json', 'api-key': BREVO_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL }, to: [{ email, name: name || undefined }], templateId: BREVO_WELCOME_TEMPLATE_ID, params: { name: name || 'there' } })
    });
    if (!r.ok) { console.error('Brevo publisher-welcome email error', r.status, await r.text().catch(() => '')); return false; }
    return true;
  } catch (e) { console.error('Brevo publisher-welcome email failed', e.message || e); return false; }
}


// ── Books ─────────────────────────────────────────────────────────────────
// Created as an empty draft the moment the author starts, then saved step by step (autosave), so nothing is lost.
// Saving is lenient (any field, any time). Sending for review is strict: everything must be complete.
// Categories are the SAME general categories as the main site (lib/categories.js): one category + up to 3 topics.
const STEPS = 6;
const bookDto = (id, b) => ({
  id, title: b.title || '', subtitle: b.subtitle || '', description: b.description || '', language: b.language || 'English',
  categoryCode: b.categoryCode || '', categoryLabel: b.categoryLabel || '', subcategories: b.subcategories || [], keywords: b.keywords || [],
  priceNGN: b.priceNGN || null, isFree: b.isFree === true, downloads: b.downloads || 0, coverUrl: b.coverUrl || null, status: b.status || 'draft', sales: b.sales || 0,
  shortCode: b.shortCode || '', authorName: b.authorName || '', wizardStep: Number.isInteger(b.wizardStep) ? b.wizardStep : 0,
  copyrightConfirmed: !!(b.copyright && b.copyright.confirmed), reviewNote: b.reviewNote || null,
  previewAuto: typeof b.previewAuto === 'boolean' ? b.previewAuto : null,
  previewName: b.preview ? b.preview.name || 'preview.pdf' : null,
  hasManuscript: !!(b.manuscript && b.manuscript.publicId), manuscriptKB: b.manuscript && b.manuscript.bytes ? Math.round(b.manuscript.bytes / 1024) : null, manuscriptName: b.manuscript ? b.manuscript.name || null : null,
  affiliateEnabled: b.affiliateEnabled === true, affiliatePercent: b.affiliateRate ? Math.round(b.affiliateRate * 1000) / 10 : null,
  ...discountDto(b)
});
// Discount: a percentage plus an optional end date (the end of that day, Lagos time). No end date = stays on until the author turns it off.
function discountDto(b) {
  const pct = Number(b.discountPercent) || null;
  const endsAt = b.discountEndsAt && b.discountEndsAt.toMillis ? b.discountEndsAt.toMillis() : null;
  const ended = !!(pct && endsAt && endsAt <= Date.now());
  return {
    discountPercent: pct, discountEndsAt: endsAt, discountEndsOn: endsAt ? new Date(endsAt + 3600000).toISOString().slice(0, 10) : '',
    discountActive: !!(pct && !ended), discountEnded: ended
  };
}

// Validates only the fields that were sent. `strict` (book already in review / on sale) forbids blanking required fields.
function patchBook(body, current, strict) {
  const b = body || {}, u = {};
  const bad = (error) => ({ error });
  if ('title' in b) { const t = String(b.title || '').trim().slice(0, 140); if (strict && t.length < 2) return bad('A book needs a title.'); u.title = t; }
  if ('subtitle' in b) u.subtitle = String(b.subtitle || '').trim().slice(0, 200);
  if ('description' in b) { const d = String(b.description || '').trim().slice(0, 4000); if (strict && d.length < 30) return bad('Add a description (at least a couple of sentences).'); u.description = d; }
  if ('language' in b) { if (!LANGUAGES.includes(String(b.language))) return bad('Pick the language your book is written in.'); u.language = String(b.language); }
  let catCode = 'categoryCode' in b ? String(b.categoryCode || '') : current.categoryCode;
  if ('categoryCode' in b) {
    if (!catCode) { if (strict) return bad('Pick a category.'); u.categoryCode = ''; u.categoryLabel = ''; u.subcategories = []; }
    else if (!BY_CODE[catCode]) return bad('Pick a category from the list.');
    else { u.categoryCode = catCode; u.categoryLabel = BY_CODE[catCode].label; if (catCode !== current.categoryCode && !('subcategories' in b)) u.subcategories = []; }
  }
  if ('subcategories' in b || (u.subcategories === undefined && 'categoryCode' in b && catCode)) {
    const cat = BY_CODE[catCode];
    if ('subcategories' in b) u.subcategories = cat ? [...new Set((Array.isArray(b.subcategories) ? b.subcategories : []).map(String).filter(x => cat.sub.includes(x)))].slice(0, 3) : [];
  }
  if ('keywords' in b) {
    const seen = new Set(), out = [];
    for (const k of (Array.isArray(b.keywords) ? b.keywords : [])) {
      const t = String(k || '').trim().replace(/\s+/g, ' ').slice(0, 50); const key = t.toLowerCase();
      if (t && !seen.has(key)) { seen.add(key); out.push(t); }
    }
    u.keywords = out.slice(0, 7);
  }
  // Free book: the reader still goes through checkout but pays ₦0. No price, no discount, no affiliate, no royalty.
  const freeNow = 'isFree' in b ? b.isFree === true : current.isFree === true;
  if ('isFree' in b) {
    if (b.isFree === true) { u.isFree = true; u.priceNGN = 0; u.affiliateEnabled = false; u.affiliateRate = null; }
    else {
      u.isFree = false;
      if (current.isFree === true && !('priceNGN' in b)) { if (strict) return bad('Set a price to make this book paid.'); u.priceNGN = null; }
    }
  }
  if ('priceNGN' in b && !freeNow) {
    if (b.priceNGN === '' || b.priceNGN == null) { if (strict) return bad('Set a price.'); u.priceNGN = null; }
    else { const p = Math.round(Number(b.priceNGN)); if (!Number.isFinite(p) || p < 500 || p > 1000000) return bad('Price must be between ₦500 and ₦1,000,000.'); u.priceNGN = p; }
  }
  // ── Discount ──
  const lagosToday = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
  let pct = Number(current.discountPercent) || null;
  let endsAt = current.discountEndsAt && current.discountEndsAt.toMillis ? current.discountEndsAt.toMillis() : null;
  if ('discountPercent' in b) {
    const raw = b.discountPercent;
    if (raw === '' || raw == null || Number(raw) === 0) { pct = null; endsAt = null; u.discountPercent = null; u.discountEndsAt = null; }
    else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 90) return bad('A discount must be a whole number between 1% and 90%.');
      pct = n; u.discountPercent = n;
    }
  }
  if ('discountEndsOn' in b) {
    const raw = String(b.discountEndsOn || '');
    if (!raw) { endsAt = null; u.discountEndsAt = null; }
    else {
      const t = Date.parse(raw + 'T23:59:59+01:00');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(t)) return bad('Pick a valid end date.');
      if (raw < lagosToday) return bad('The end date can’t be in the past.');
      if (t - Date.now() > 366 * 86400000) return bad('A discount can run for up to a year. Pick an earlier end date.');
      if (pct) { endsAt = t; u.discountEndsAt = TS.fromMillis(t); }
    }
  }
  if (freeNow) {
    if ('discountPercent' in b && Number(b.discountPercent)) return bad('A free book can’t have a discount.');
    pct = null; u.discountPercent = null; u.discountEndsAt = null;
  }
  const priceNow = 'priceNGN' in u ? u.priceNGN : current.priceNGN;
  if (pct && priceNow && Math.round(priceNow * (100 - pct) / 100) < 100) return bad('That would take the price below ₦100. Lower the discount.');

  if ('copyrightConfirmed' in b) u.copyright = b.copyrightConfirmed === true ? { confirmed: true, at: TS.now() } : null;
  if ('wizardStep' in b) { const w = Math.round(Number(b.wizardStep)); if (Number.isFinite(w) && w >= 0 && w < STEPS) u.wizardStep = w; }
  return { update: u };
}

router.get('/api/publishing/books', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const snap = await db.collection('authorBooks').where('authorUid', '==', req.uid).limit(200).get();
  const books = snap.docs.map(d => ({ sort: tsMs(d.data().createdAt), dto: bookDto(d.id, d.data()) })).sort((a, b) => b.sort - a.sort).map(x => x.dto);
  res.json({ books });
}, 'Could not load your books.'));

// Starts a draft (empty). The dashboard then autosaves into it.
router.post('/api/publishing/books', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const ref = db.collection('authorBooks').doc();   // auto id (20 chars) — also the product id used in affiliate links
  await ref.set({
    bookId: ref.id, authorUid: req.uid, authorName: me.data.penName, title: '', subtitle: '', description: '', language: 'English',
    categoryCode: '', categoryLabel: '', subcategories: [], keywords: [], priceNGN: null, coverUrl: null, wizardStep: 0,
    status: 'draft', affiliateEnabled: false, affiliateRate: null, sales: 0, createdAt: TS.now(), updatedAt: TS.now()
  });
  res.json({ ok: true, id: ref.id });
}, 'Could not start your book.'));

// Free <-> paid and the affiliates on the book. Going FREE pauses every accepted invite (a free book pays no commission) and tells each
// affiliate. Going PAID again leaves them paused until the author resumes them, so nobody starts earning again by surprise; the author
// is told how many are waiting.
async function onPricingSwitch(book, bookId, nowFree, authorUid, authorName) {
  const col = db.collection('affiliateInvites');
  if (nowFree) {
    const q = await col.where('productId', '==', bookId).where('status', '==', 'accepted').limit(400).get();
    if (q.empty) return;
    const batch = db.batch();
    q.docs.forEach(d => batch.update(d.ref, { status: 'paused', pausedReason: 'free', pausedAt: TS.now(), updatedAt: TS.now() }));
    await batch.commit();
    for (const d of q.docs) {
      const i = d.data(); if (!i.affiliateCode) continue;
      const a = await db.collection('affiliates').doc(i.affiliateCode).get();
      if (a.exists && a.data().uid) notify({ uid: a.data().uid, app: 'affiliate', kind: 'info', title: `Invite paused: ${book.title}`, body: `${authorName} made this book free, so it can’t earn commission. Your invite is paused.`, link: '#products' });
      activityMail.emailEvent({ app: 'affiliate', id: i.affiliateCode, kind: 'invitePaused', params: { title: book.title, authorName } });
    }
  } else {
    const q = await col.where('productId', '==', bookId).where('status', '==', 'paused').limit(400).get();
    if (q.empty) return;
    notify({ uid: authorUid, app: 'author', kind: 'info', title: `${q.size} affiliate invite${q.size === 1 ? ' is' : 's are'} on hold`, body: `“${book.title}” is priced again. Resume the invites in the Affiliate tab so those affiliates earn again.`, link: '#affiliate' });
    activityMail.emailEvent({ app: 'author', id: authorUid, kind: 'invitesOnHold', params: { title: book.title, count: q.size } });
  }
}
router.put('/api/publishing/books/:id', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const ref = db.collection('authorBooks').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Book not found.' });
  const strict = !['draft', 'unpublished'].includes(snap.data().status || 'draft');
  const r = patchBook(req.body, snap.data(), strict); if (r.error) return res.status(400).json({ error: r.error });
  if (Object.keys(r.update).length) await ref.update({ ...r.update, updatedAt: TS.now() });
  const was = snap.data(), wasFree = was.isFree === true, nowFree = ('isFree' in r.update ? r.update.isFree : was.isFree) === true;
  if (wasFree !== nowFree) onPricingSwitch({ ...was, ...r.update }, snap.id, nowFree, req.uid, me.data.penName).catch(e => console.warn('[pricing switch]', e && e.message || e));   // after the reply: never slows or breaks a save
  res.json({ ok: true, savedAt: new Date().toISOString() });
}, 'Could not save your changes.'));

// Only drafts that never sold can be deleted.
router.delete('/api/publishing/books/:id', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const ref = db.collection('authorBooks').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Book not found.' });
  if ((snap.data().status || 'draft') !== 'draft' || (snap.data().sales || 0) > 0) return res.status(400).json({ error: 'Only unpublished drafts can be deleted.' });
  const b = snap.data();
  await ref.delete();
  await Promise.all([cloud.removePdf(b.manuscript && b.manuscript.publicId), cloud.removePdf(b.preview && b.preview.publicId), cloud.removeCover(b.coverUrl)]);
  res.json({ ok: true });
}, 'Could not delete that draft.'));

// ── Files: PDF + cover go straight to Cloudinary (signed upload) ──────────────────────────────
// Manuscript = PRIVATE raw file (type 'authenticated'): nobody can open it by URL; the store streams it only to buyers.
// Cover = ordinary public image. public_id is signed, so an author can only upload to their own book's names.
async function ownBook(req, res) {
  const me = await loadAuthor(req, res); if (!me) return null;
  const ref = db.collection('authorBooks').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().authorUid !== req.uid) { res.status(404).json({ error: 'Book not found.' }); return null; }
  return { ref, data: snap.data() };
}
router.post('/api/publishing/books/:id/upload-signature', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  if (!cloud.configured()) return res.status(500).json({ error: 'File uploads are not set up yet. Please try again later.' });
  const kind = String((req.body || {}).kind || '');
  const rand = crypto.randomBytes(4).toString('hex');
  const timestamp = Math.round(Date.now() / 1000);
  if (kind === 'manuscript') {
    const publicId = `mindshift-manuscripts/${bk.ref.id}_${rand}.pdf`;     // raw files keep their extension in the id
    const params = { public_id: publicId, timestamp, type: 'authenticated' };
    return res.json({ cloudName: cloud.CLOUD, apiKey: cloud.API_KEY, resourceType: 'raw', publicId, timestamp, type: 'authenticated', signature: cloud.sign(params), maxMB: MAX_PDF_MB });
  }
  if (kind === 'preview') {   // optional: the author's own preview, stored privately like the book
    const publicId = `mindshift-manuscripts/${bk.ref.id}_preview_${rand}.pdf`;
    const params = { public_id: publicId, timestamp, type: 'authenticated' };
    return res.json({ cloudName: cloud.CLOUD, apiKey: cloud.API_KEY, resourceType: 'raw', publicId, timestamp, type: 'authenticated', signature: cloud.sign(params), maxMB: MAX_PDF_MB });
  }
  if (kind === 'cover') {
    const publicId = `mindshift-covers/${bk.ref.id}_${rand}`;
    const params = { public_id: publicId, timestamp };
    return res.json({ cloudName: cloud.CLOUD, apiKey: cloud.API_KEY, resourceType: 'image', publicId, timestamp, signature: cloud.sign(params), maxMB: 5 });
  }
  res.status(400).json({ error: 'Unknown upload type.' });
}, 'Could not prepare the upload.'));

router.put('/api/publishing/books/:id/manuscript', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  const publicId = String((req.body || {}).publicId || '');
  if (!new RegExp('^mindshift-manuscripts/' + bk.ref.id + '_[a-f0-9]{8}\\.pdf$').test(publicId)) return res.status(400).json({ error: 'That upload is not valid for this book.' });
  const bytes = Math.max(0, Math.round(Number((req.body || {}).bytes) || 0));
  const name = String((req.body || {}).name || '').slice(0, 120);
  const old = bk.data.manuscript && bk.data.manuscript.publicId;
  await bk.ref.update({ manuscript: { publicId, bytes, name, uploadedAt: TS.now() }, updatedAt: TS.now() });
  if (old && old !== publicId) await cloud.removePdf(old);
  res.json({ ok: true });
}, 'Could not save your PDF.'));

// Save or remove the author's own preview. With none saved, the store makes one from the first pages.
router.put('/api/publishing/books/:id/preview', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  if (typeof (req.body || {}).auto === 'boolean') {   // the author's answer to "shall we create one for you?"
    await bk.ref.update({ previewAuto: req.body.auto, updatedAt: TS.now() });
    if (!req.body.auto && bk.data.manuscript) await cloud.removeStorePreview(bk.data.manuscript.publicId);
    return res.json({ ok: true });
  }
  if ((req.body || {}).remove === true) {
    await bk.ref.update({ preview: null, previewAuto: null, updatedAt: TS.now() });
    if (bk.data.preview) await cloud.removePdf(bk.data.preview.publicId);
    return res.json({ ok: true });
  }
  const publicId = String((req.body || {}).publicId || '');
  if (!new RegExp('^mindshift-manuscripts/' + bk.ref.id + '_preview_[a-f0-9]{8}\\.pdf$').test(publicId)) return res.status(400).json({ error: 'That upload is not valid for this book.' });
  const name = String((req.body || {}).name || '').slice(0, 120);
  const old = bk.data.preview && bk.data.preview.publicId;
  await bk.ref.update({ preview: { publicId, name, uploadedAt: TS.now() }, updatedAt: TS.now() });
  if (old && old !== publicId) await cloud.removePdf(old);
  if (bk.data.manuscript) await cloud.removeStorePreview(bk.data.manuscript.publicId);   // the automatic one is no longer used
  res.json({ ok: true });
}, 'Could not save your preview.'));

router.put('/api/publishing/books/:id/cover', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  const url = String((req.body || {}).url || '');
  const prefix = `https://res.cloudinary.com/${cloud.CLOUD}/image/upload/`;
  if (!url.startsWith(prefix) || !url.includes(`/mindshift-covers/${bk.ref.id}_`) || url.length > 400) return res.status(400).json({ error: 'That upload is not valid for this book.' });
  const old = bk.data.coverUrl;
  await bk.ref.update({ coverUrl: url, updatedAt: TS.now() });
  // a cover that has been on sale may still appear in emails and shared cards, so only unused ones are removed
  if (old && old !== url && (bk.data.status || 'draft') === 'draft' && !(bk.data.sales > 0)) await cloud.removeCover(old);
  res.json({ ok: true, url });
}, 'Could not save your cover.'));

// Author sends a finished book to MindShift for review. Everything must be complete, including the copyright confirmation.
router.post('/api/publishing/books/:id/submit', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  const b = bk.data;
  if (!['draft', 'unpublished'].includes(b.status || 'draft')) return res.status(400).json({ error: b.status === 'review' ? 'This book is already in review.' : 'This book is already published.' });
  const missing = [];
  if (String(b.title || '').trim().length < 2) missing.push('title');
  if (String(b.description || '').trim().length < 30) missing.push('description');
  if (!b.language) missing.push('language');
  if (!b.categoryCode) missing.push('category');
  if (!(b.isFree === true || b.priceNGN >= 500)) missing.push('price');
  if (!b.coverUrl) missing.push('cover');
  if (!(b.manuscript && b.manuscript.publicId)) missing.push('PDF');
  if (!(b.preview && b.preview.publicId) && typeof b.previewAuto !== 'boolean') missing.push('preview choice');
  if (!(b.copyright && b.copyright.confirmed)) missing.push('copyright confirmation');
  if (missing.length) return res.status(400).json({ error: 'Still needed: ' + missing.join(', ') + '.', missing });
  await bk.ref.update({ status: 'review', authorHold: false, submittedAt: TS.now(), updatedAt: TS.now() });
  notify({ uid: req.uid, app: 'author', kind: 'book', title: `Sent for review: ${b.title}`, body: 'MindShift will check your book and publish it once it’s approved.', link: '#books' });
  activityMail.emailEvent({ app: 'author', id: req.uid, kind: 'bookSubmitted', params: { title: b.title } });
  res.json({ ok: true });
}, 'Could not submit your book.'));

// Author takes their own published book off sale. It stays theirs: they can edit it and send it for review again
// (the submit route already accepts 'unpublished'). The store's catalog drops it on its next sync (within a minute).
router.post('/api/publishing/books/:id/unpublish', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  const b = bk.data;
  if ((b.status || 'draft') !== 'published') return res.status(400).json({ error: b.status === 'review' ? 'This book is in review, not on sale yet.' : 'This book isn’t published.' });
  await bk.ref.update({ status: 'unpublished', authorHold: true, unpublishedAt: TS.now(), updatedAt: TS.now() });   // authorHold: admin can't re-publish it until the author sends it for review again
  notify({ uid: req.uid, app: 'author', kind: 'book', title: `Taken off sale: ${b.title || 'your book'}`, body: 'Readers can’t buy it now. Edit it and send it for review whenever you want it back on sale.', link: '#books/' + bk.ref.id });
  res.json({ ok: true });
}, 'Could not unpublish your book.'));

// Author pulls a book back out of review to keep working on it. A book that was on sale before goes back to
// 'unpublished'; a first-time book goes back to 'draft'. Either way they can send it for review again.
router.post('/api/publishing/books/:id/cancel-review', requireUser, wrap(async (req, res) => {
  const bk = await ownBook(req, res); if (!bk) return;
  const b = bk.data;
  if ((b.status || 'draft') !== 'review') return res.status(400).json({ error: 'This book isn’t in review.' });
  await bk.ref.update({ status: b.publishedAt ? 'unpublished' : 'draft', authorHold: true, updatedAt: TS.now() });
  res.json({ ok: true });
}, 'Could not cancel the review.'));

// ── Affiliate, way 1: open a book to every affiliate and set the commission YOU give ──────────
// There is no default percentage. The commission is paid out of your royalty, so it can't exceed it.
router.put('/api/publishing/books/:id/affiliate', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const ref = db.collection('authorBooks').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Book not found.' });
  const enabled = !!(req.body || {}).enabled;
  if (enabled && snap.data().isFree === true) return res.status(400).json({ error: 'A free book doesn’t pay commission, so it can’t have an affiliate program.' });
  if (enabled && snap.data().status !== 'published') return res.status(400).json({ error: 'Publish this book first, then open it to affiliates.' });
  const terms = await getTerms();
  if (!enabled) { await ref.update({ affiliateEnabled: false, updatedAt: TS.now() }); return res.json({ ok: true }); }
  const pct = Number((req.body || {}).commissionPercent);
  const max = Math.floor(terms.royaltyRate * 100);
  if (!Number.isFinite(pct) || pct < 1 || pct > max) return res.status(400).json({ error: `Commission must be between 1% and ${max}% (it comes out of your ${max}% share).` });
  await ref.update({ affiliateEnabled: true, affiliateRate: Math.round(pct * 10) / 1000, updatedAt: TS.now() });
  res.json({ ok: true });
}, 'Could not save the affiliate settings.'));

// ── Affiliate, way 2: invite one specific affiliate by email ──────────────────────────────────
// NO email is sent. The invite shows up on that person's Products screen in the affiliate dashboard
// (they must be signed in with that email), where they accept or decline. Accepting gives them their own
// link for the book at the commission set here — even if the book isn't open to everyone.
const inviteId = (bookId, email) => crypto.createHash('sha256').update(`${bookId}|${email}`).digest('base64url').replace(/[-_]/g, '').slice(0, 20);
const inviteDto = (id, i) => ({ id, productId: i.productId, bookTitle: i.bookTitle, email: i.email, commissionPercent: Math.round(i.commissionRate * 1000) / 10, status: i.status, createdAt: tsIso(i.createdAt) });

router.get('/api/publishing/affiliate/invites', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const snap = await db.collection('affiliateInvites').where('authorUid', '==', req.uid).limit(300).get();
  const invites = snap.docs.filter(d => d.data().status !== 'revoked')
    .map(d => ({ sort: tsMs(d.data().createdAt), dto: inviteDto(d.id, d.data()) })).sort((a, b) => b.sort - a.sort).map(x => x.dto);
  res.json({ invites });
}, 'Could not load invitations.'));

// Invitation emails to strangers are capped per author per day (resets on restart), so this can't be used to spam addresses.
const _inviteMail = new Map();
function inviteMailAllowed(uid) {
  const k = uid + ':' + new Date().toISOString().slice(0, 10), n = _inviteMail.get(k) || 0;
  if (n >= 10) return false;
  if (_inviteMail.size > 2000) _inviteMail.clear();
  _inviteMail.set(k, n + 1); return true;
}
router.post('/api/publishing/affiliate/invites', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const { bookId, email, commissionPercent } = req.body || {};
  const em = normEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (em === normEmail(me.data.email)) return res.status(400).json({ error: 'You can\u2019t invite yourself.' });
  const bookSnap = await db.collection('authorBooks').doc(String(bookId || '')).get();
  if (!bookSnap.exists || bookSnap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Book not found.' });
  if (bookSnap.data().isFree === true) return res.status(400).json({ error: 'A free book doesn’t pay commission, so you can’t invite an affiliate for it.' });
  if (bookSnap.data().status !== 'published') return res.status(400).json({ error: 'Publish this book first, then invite an affiliate.' });
  const terms = await getTerms(), max = Math.floor(terms.royaltyRate * 100);
  const pct = Number(commissionPercent);
  if (!Number.isFinite(pct) || pct < 1 || pct > max) return res.status(400).json({ error: `Commission must be between 1% and ${max}%.` });
  const total = (await db.collection('affiliateInvites').where('authorUid', '==', req.uid).count().get()).data().count;
  const id = inviteId(bookSnap.id, em);
  const ref = db.collection('affiliateInvites').doc(id);
  const existing = await ref.get();
  if (!existing.exists && total >= 500) return res.status(400).json({ error: 'You have reached the invitation limit.' });
  const rate = Math.round(pct * 10) / 1000;
  const aff = await db.collection('affiliates').where('email', '==', em).limit(1).get();   // tell them in their dashboard, if they already have an account
  const affUid = aff.empty ? null : aff.docs[0].data().uid;
  if (existing.exists && existing.data().status === 'accepted') {
    await ref.update({ commissionRate: rate, updatedAt: TS.now() });            // new rate applies to future sales
    if (affUid) notify({ uid: affUid, app: 'affiliate', kind: 'info', title: `Commission updated: ${bookSnap.data().title}`, body: `${me.data.penName} changed your rate to ${pct}% for future sales.`, link: '#products' });
  } else {
    await ref.set({
      inviteId: id, productId: bookSnap.id, bookTitle: bookSnap.data().title, authorUid: req.uid, authorName: me.data.penName,
      email: em, commissionRate: rate, status: 'pending', createdAt: TS.now(), updatedAt: TS.now()
    });
    if (affUid) notify({ uid: affUid, app: 'affiliate', kind: 'invite', title: `Invitation: ${bookSnap.data().title}`, body: `${me.data.penName} invited you to promote this book at ${pct}% commission. Open Products to accept.`, link: '#products' });
    if (!existing.exists) {   // one email per invitation, never a repeat when the author re-sends
      const params = { title: bookSnap.data().title, authorName: me.data.penName, rate };
      if (!aff.empty) activityMail.emailEvent({ app: 'affiliate', id: aff.docs[0].id, kind: 'invited', params });
      else if (inviteMailAllowed(req.uid)) activityMail.emailTo({ app: 'affiliate', to: em, kind: 'invited', params: Object.assign({ newAccount: true }, params) });   // no account yet: invite them to create one
    }
  }
  res.json({ ok: true, id });
}, 'Could not create the invitation.'));

// Resume paused invites (one, or all of this author's). A paused invite can only resume once its book has a price.
async function resumeInvite(doc, authorName) {
  const i = doc.data();
  const b = await db.collection('authorBooks').doc(i.productId).get();
  if (!b.exists || b.data().isFree === true) return false;
  await doc.ref.update({ status: 'accepted', resumedAt: TS.now(), updatedAt: TS.now() });
  if (i.affiliateCode) {
    const a = await db.collection('affiliates').doc(i.affiliateCode).get();
    if (a.exists && a.data().uid) notify({ uid: a.data().uid, app: 'affiliate', kind: 'info', title: `Invite active again: ${i.bookTitle}`, body: `${authorName} resumed your invitation. Sales through your link earn commission again.`, link: '#products' });
    activityMail.emailEvent({ app: 'affiliate', id: i.affiliateCode, kind: 'inviteResumed', params: { title: i.bookTitle, authorName, rate: i.commissionRate } });
  }
  return true;
}
router.post('/api/publishing/affiliate/invites/resume-all', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const q = await db.collection('affiliateInvites').where('authorUid', '==', req.uid).where('status', '==', 'paused').limit(200).get();
  const resumed = [];
  for (const d of q.docs) if (await resumeInvite(d, me.data.penName)) resumed.push(d.id);
  res.json({ ok: true, resumed, waiting: q.size - resumed.length });
}, 'Could not resume the invitations.'));
router.post('/api/publishing/affiliate/invites/:id/resume', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const snap = await db.collection('affiliateInvites').doc(String(req.params.id)).get();
  if (!snap.exists || snap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Invitation not found.' });
  if (snap.data().status !== 'paused') return res.status(400).json({ error: 'This invitation isn’t paused.' });
  if (!(await resumeInvite(snap, me.data.penName))) return res.status(400).json({ error: 'Set a price on this book first. A free book can’t pay commission.' });
  res.json({ ok: true });
}, 'Could not resume the invitation.'));
router.post('/api/publishing/affiliate/invites/:id/revoke', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const ref = db.collection('affiliateInvites').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().authorUid !== req.uid) return res.status(404).json({ error: 'Invitation not found.' });
  const inv = snap.data();
  await ref.update({ status: 'revoked', updatedAt: TS.now() });   // their link stops using the special rate immediately
  if (inv.affiliateCode) {
    const a = await db.collection('affiliates').doc(inv.affiliateCode).get();
    if (a.exists && a.data().uid) notify({ uid: a.data().uid, app: 'affiliate', kind: 'info', title: `Special rate withdrawn: ${inv.bookTitle}`, body: `${inv.authorName || 'The author'} ended your invitation for this book.`, link: '#products' });
  }
  res.json({ ok: true });
}, 'Could not revoke the invitation.'));

// ── Earnings (royalty ledger + payouts) ───────────────────────────────────────────────────────
const ROY_LABEL = { pending: 'Pending', confirmed: 'Confirmed', cancelled: 'Cancelled', refunded: 'Refunded' };
const PAYOUT_LABEL = { pending: 'Processing', processing: 'Processing', paid: 'Completed', failed: 'Failed', reversed: 'Reversed' };
router.get('/api/publishing/earnings', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const FieldPath = admin.firestore.FieldPath;
  const [roy, pay] = await Promise.all([
    db.collection('authorRoyalties').where(FieldPath.documentId(), '>=', req.uid + '_').where(FieldPath.documentId(), '<', req.uid + '_\uf8ff').limit(200).get(),
    db.collection('payouts').where('authorUid', '==', req.uid).limit(100).get().catch(() => null)
  ]);
  res.json({
    royalties: roy.docs.map(d => { const r = d.data(); return {
      id: d.id, book: r.bookTitle, date: tsIso(r.createdAt), saleAmount: r.saleAmount || 0, rate: r.royaltyRate || 0,
      affiliateCommission: r.affiliateCommission || 0, royalty: r.amount || 0, status: ROY_LABEL[r.status] || 'Pending',
      availableOn: r.status === 'pending' ? tsIso(r.availableAt) : null
    }; }),
    payouts: (pay ? pay.docs : []).map(d => ({ sort: tsMs(d.data().createdAt), dto: {
      id: d.id, reference: 'PO-' + d.id.slice(0, 8).toUpperCase(), amount: d.data().amount || 0,
      status: PAYOUT_LABEL[d.data().status || 'pending'] || 'Processing', createdAt: tsIso(d.data().createdAt), paidAt: tsIso(d.data().paidAt)
    } })).sort((a, b) => b.sort - a.sort).map(x => x.dto)
  });
}, 'Could not load your earnings.'));

// ── Bank details (email-code protected, locked while a payout is queued) — same flow as affiliates ─
const OTP_TTL = 10 * 60 * 1000, OTP_COOLDOWN = 60 * 1000, VERIFIED_TTL = 5 * 60 * 1000;
const maskEmail = e => { const [u, d] = String(e || '').split('@'); return u && d ? u.slice(0, 2) + '*'.repeat(Math.max(1, u.length - 2)) + '@' + d : e; };
async function sendOtp(email, name, code, firstTime) {
  if (!BREVO_API_KEY || !email) return { ok: false, error: 'Email delivery is not configured.' };
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: { accept: 'application/json', 'api-key': BREVO_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL }, to: [{ email, name: name || undefined }], templateId: BREVO_BANK_OTP_TEMPLATE_ID, params: { name: name || 'there', code, firstTime } })
    });
    if (r.ok) return { ok: true };
    console.error('Brevo bank-otp email error', r.status, await r.text().catch(() => ''));
    return { ok: false, error: `Could not send the verification code (email error ${r.status}). Please try again.` };
  } catch (e) { console.error('Brevo bank-otp send failed', e.message || e); return { ok: false, error: 'Could not send the verification code. Please try again.' }; }
}
const LOCKED = 'You have a payout queued for this Monday, so your bank details are locked until it\u2019s paid out. You can update them right after.';

router.post('/api/publishing/bank/otp', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const a = me.data;
  if ((a.pendingPayout || 0) > 0) return res.status(409).json({ error: LOCKED });
  const last = a.bankOtp && a.bankOtp.requestedAt ? tsMs(a.bankOtp.requestedAt) : 0;
  const wait = OTP_COOLDOWN - (Date.now() - last);
  if (wait > 0) return res.status(429).json({ error: `Please wait ${Math.ceil(wait / 1000)}s before requesting another code.` });
  const code = String(crypto.randomInt(100000, 999999));
  const sent = await sendOtp(a.email || req.userEmail, a.penName, code, !a.bank);
  if (!sent.ok) return res.status(502).json({ error: sent.error });
  await me.ref.update({
    bankOtp: { hash: crypto.createHash('sha256').update(code).digest('hex'), expiresAt: TS.fromMillis(Date.now() + OTP_TTL), requestedAt: TS.now(), attempts: 0 },
    bankVerified: FV.delete()
  });
  res.json({ ok: true, sentTo: maskEmail(a.email || req.userEmail) });
}, 'Could not send a verification code. Please try again.'));

router.post('/api/publishing/bank/otp/verify', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const otp = String((req.body || {}).otp || '').trim();
  if (!otp) return res.status(400).json({ error: 'Enter the verification code sent to your email.' });
  const a = me.data;
  if ((a.pendingPayout || 0) > 0) return res.status(409).json({ error: LOCKED });
  const o = a.bankOtp;
  if (!o || !o.hash) return res.status(400).json({ error: 'Request a verification code first.' });
  if (Date.now() > tsMs(o.expiresAt)) return res.status(400).json({ error: 'That code has expired. Please request a new one.' });
  if ((o.attempts || 0) >= 5) return res.status(429).json({ error: 'Too many incorrect attempts. Please request a new code.' });
  if (crypto.createHash('sha256').update(otp).digest('hex') !== o.hash) {
    await me.ref.update({ 'bankOtp.attempts': FV.increment(1) });
    return res.status(400).json({ error: 'That code is incorrect. Please try again.' });
  }
  await me.ref.update({ bankVerified: { until: TS.fromMillis(Date.now() + VERIFIED_TTL) }, bankOtp: FV.delete() });
  res.json({ ok: true });
}, 'Could not verify that code. Please try again.'));

// Naira (Nigerian bank) or US-dollar (international) payout account. Earnings are held in naira either way;
// a dollar account is paid the naira balance converted at the rate on payout day.
function buildBank(b) {
  b = b || {};
  const cur = b.currency === 'USD' ? 'USD' : 'NGN';
  const t = (v, n) => String(v || '').trim().slice(0, n);
  const bank = { currency: cur, bankName: t(b.bankName, 80), accountName: t(b.accountName, 120), accountNumber: t(b.accountNumber, 34) };
  if (!bank.bankName || !bank.accountName || !bank.accountNumber) return { error: 'Bank name, account name and account number are all required.' };
  if (cur === 'NGN') return /^\d{10}$/.test(bank.accountNumber) ? { bank } : { error: 'Account number should be exactly 10 digits.' };
  bank.accountNumber = bank.accountNumber.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9-]{6,34}$/.test(bank.accountNumber)) return { error: 'Enter a valid account number or IBAN.' };
  bank.swift = t(b.swift, 11).replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(bank.swift)) return { error: 'Enter the bank\u2019s SWIFT/BIC code (8 or 11 characters).' };
  bank.country = t(b.country, 60);
  if (!bank.country) return { error: 'Enter the bank\u2019s country.' };
  const routing = t(b.routing, 9);
  if (routing) { if (!/^\d{9}$/.test(routing)) return { error: 'A US routing number is 9 digits.' }; bank.routing = routing; }
  return { bank };
}

router.put('/api/publishing/bank', requireUser, wrap(async (req, res) => {
  const me = await loadAuthor(req, res); if (!me) return;
  const { bankName, accountName, accountNumber, phone } = req.body || {};
  if (!String(bankName || '').trim() || !String(accountName || '').trim() || !String(accountNumber || '').trim()) return res.status(400).json({ error: 'Bank name, account name and account number are all required.' });
  const built = buildBank(req.body); if (built.error) return res.status(400).json({ error: built.error });
  if ((me.data.pendingPayout || 0) > 0) return res.status(409).json({ error: LOCKED });
  if (Date.now() > (me.data.bankVerified && me.data.bankVerified.until ? tsMs(me.data.bankVerified.until) : 0)) return res.status(401).json({ error: 'Please verify with the code sent to your email first.', needsVerification: true });
  const bank = built.bank;
  const upd = { bank, bankVerified: FV.delete() };
  const ph = String(phone || '').trim().slice(0, 30);
  if (ph && /^[+\d][\d\s()-]{6,}$/.test(ph)) upd.phone = ph;
  await me.ref.update(upd);
  notify({ uid: req.uid, app: 'author', kind: 'security', title: 'Bank details updated', body: 'Your payout bank account was changed. If this wasn’t you, contact support right away.', link: '#settings' });
  res.json({ ok: true, bank, phone: upd.phone || null });
}, 'Could not update your bank details. Please try again.'));

// ---- Email notification settings (template 16 emails) ----
router.get('/api/publishing/email-prefs', requireUser, wrap(async (req, res) => {
  const snap = await db.collection('authors').doc(req.uid).get();
  if (!snap.exists) return res.status(404).json({ error: 'No author account yet.' });
  res.json({ items: activityMail.prefsView('author', snap.data()), email: snap.data().email || null });
}, 'Could not load your notification settings.'));
router.put('/api/publishing/email-prefs', requireUser, wrap(async (req, res) => {
  const ref = db.collection('authors').doc(req.uid), snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: 'No author account yet.' });
  const merged = Object.assign({}, snap.data().emailPrefs || {}, activityMail.cleanPrefs('author', req.body));
  await ref.update({ emailPrefs: merged });
  res.json({ ok: true, items: activityMail.prefsView('author', { emailPrefs: merged }) });
}, 'Could not save your notification settings.'));

module.exports = router;
