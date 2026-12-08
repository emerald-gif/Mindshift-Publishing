// lib/cloudinary.js — signs direct-to-Cloudinary uploads. Files go from the author's browser straight to Cloudinary;
// this server only ever sees the tiny signing request (same pattern the main store uses for videos).
const crypto = require('crypto');
const CLOUD = process.env.CLOUDINARY_CLOUD_NAME;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;
const configured = () => !!(CLOUD && API_KEY && API_SECRET);
const sign = (params) => crypto.createHash('sha1').update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&') + API_SECRET).digest('hex');
module.exports = { CLOUD, API_KEY, configured, sign };
