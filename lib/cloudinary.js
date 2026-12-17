// lib/cloudinary.js — signs direct-to-Cloudinary uploads. Files go from the author's browser straight to Cloudinary;
// this server only ever sees the tiny signing request (same pattern the main store uses for videos).
const crypto = require('crypto');
const CLOUD = process.env.CLOUDINARY_CLOUD_NAME;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;
const configured = () => !!(CLOUD && API_KEY && API_SECRET);
const sign = (params) => crypto.createHash('sha1').update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&') + API_SECRET).digest('hex');
// Delete one file. Never throws: a failed clean-up is logged and must not break the author's action.
async function destroy(publicId, resourceType, type) {
  if (!publicId || !configured()) return;
  try {
    const params = { invalidate: true, public_id: publicId, timestamp: Math.round(Date.now() / 1000), ...(type ? { type } : {}) };
    const body = new URLSearchParams({ ...params, api_key: API_KEY, signature: sign(params) });
    const r = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/${resourceType}/destroy`, { method: 'POST', body });
    const out = await r.json().catch(() => ({}));
    if (!r.ok || !['ok', 'not found'].includes(out.result)) console.warn('[cloudinary] delete failed', publicId, r.status, out.result || '');
  } catch (e) { console.warn('[cloudinary] delete failed', publicId, e.message || e); }
}
// The preview copy the store saves for a book or preview file. Must match previewId() in the main repo's author-catalog.js.
const storePreviewId = (source) => 'mindshift-previews/' + crypto.createHash('sha1').update(source + API_SECRET).digest('hex').slice(0, 24) + '.pdf';
// A private PDF (book or author's preview) plus the store's preview copy of it.
const removePdf = async (publicId) => { if (publicId && configured()) await Promise.all([destroy(publicId, 'raw', 'authenticated'), destroy(storePreviewId(publicId), 'raw')]); };
const removeStorePreview = async (source) => { if (source && configured()) await destroy(storePreviewId(source), 'raw'); };
const removeCover = (url) => { const m = String(url || '').match(/(mindshift-covers\/[A-Za-z0-9]+_[a-f0-9]{8})/); return m ? destroy(m[1], 'image') : null; };

module.exports = { CLOUD, API_KEY, configured, sign, removePdf, removeStorePreview, removeCover };
