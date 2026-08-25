// ============================================================
// CampusConnect — Cloudinary media storage helper
// ------------------------------------------------------------
// OPTIONAL and fully backwards-compatible.
//
// Enabled ONLY when Cloudinary credentials are present in the environment.
// Accepts EITHER of these (any one is enough):
//   CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>
//   -- or the trio --
//   CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET
// (CLOUDINARY_UPLOAD_PRESET is optional — used only if you later switch the
//  app to unsigned/preset uploads. The current code uploads SIGNED, which is
//  the most secure and needs no preset at all.)
//
// When NOT configured, uploadMedia() returns null and every route falls back
// to storing the base64 data URL exactly as before — so nothing breaks.
// When configured, posts / stories / chat photos are uploaded to Cloudinary
// and only the returned secure https URL is stored in the database.
// ============================================================
const crypto = require('crypto');

// Parse credentials from CLOUDINARY_URL or the individual keys.
function readConfig() {
  const out = { cloud_name: '', api_key: '', api_secret: '' };
  const url = process.env.CLOUDINARY_URL || '';
  if (url.startsWith('cloudinary://')) {
    // cloudinary://key:secret@cloud_name
    try {
      const rest = url.replace('cloudinary://', '');
      const [creds, cloud] = rest.split('@');
      const [key, secret] = creds.split(':');
      out.cloud_name = (cloud || '').split(/[/?#]/)[0];
      out.api_key = key || '';
      out.api_secret = secret || '';
    } catch (_) {}
  }
  // Individual env vars override / fill gaps.
  if (process.env.CLOUDINARY_CLOUD_NAME) out.cloud_name = process.env.CLOUDINARY_CLOUD_NAME;
  if (process.env.CLOUDINARY_API_KEY) out.api_key = process.env.CLOUDINARY_API_KEY;
  if (process.env.CLOUDINARY_API_SECRET) out.api_secret = process.env.CLOUDINARY_API_SECRET;
  return out;
}

const CFG = readConfig();
const ENABLED = !!(CFG.cloud_name && CFG.api_key && CFG.api_secret);

if (!ENABLED) {
  console.log('[cloudinary] not configured — media will be stored as data URLs (set CLOUDINARY_URL to enable Cloudinary).');
} else {
  console.log(`[cloudinary] enabled — media uploads go to cloud "${CFG.cloud_name}".`);
}

// Map our mediaType to a Cloudinary resource_type.
function resourceTypeFor(mediaType, mime) {
  if (mediaType === 'video' || (mime && /^video\//.test(mime))) return 'video';
  return 'image';
}

// Upload a base64 data-URL (data:<mime>;base64,<data>) OR a raw base64 string.
// Returns the Cloudinary secure_url on success, or null when disabled / on
// failure (so the caller can fall back to storing the data URL as before).
async function uploadMedia(dataUrl, { mediaType = 'image', folder = 'campusconnect' } = {}) {
  if (!ENABLED) return null;
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  try {
    const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/);
    const mime = mimeMatch ? mimeMatch[1] : (mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
    const resource_type = resourceTypeFor(mediaType, mime);
    // Ensure we always send a proper data URL to Cloudinary.
    const fileStr = mimeMatch ? dataUrl : `data:${mime};base64,${dataUrl}`;

    const timestamp = Math.floor(Date.now() / 1000);
    // Signed upload: signature = sha1 of "folder=..&timestamp=.." + api_secret,
    // params in alphabetical order (Cloudinary's signing rule).
    const toSign = `folder=${folder}&timestamp=${timestamp}`;
    const signature = crypto.createHash('sha1').update(toSign + CFG.api_secret).digest('hex');

    const endpoint = `https://api.cloudinary.com/v1_1/${CFG.cloud_name}/${resource_type}/upload`;
    const body = new URLSearchParams();
    body.append('file', fileStr);
    body.append('api_key', CFG.api_key);
    body.append('timestamp', String(timestamp));
    body.append('folder', folder);
    body.append('signature', signature);

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.secure_url) {
      console.error('[cloudinary] upload failed:', resp.status, JSON.stringify(json && json.error ? json.error : json).slice(0, 300));
      return null;
    }
    return json.secure_url;
  } catch (e) {
    console.error('[cloudinary] upload error:', e.message);
    return null;
  }
}

// Store media if it is a data URL and Cloudinary is enabled; otherwise return
// the input unchanged (already a URL, or Cloudinary not configured / failed).
async function storeMedia(mediaData, opts) {
  if (!mediaData || typeof mediaData !== 'string') return mediaData;
  if (!mediaData.startsWith('data:')) return mediaData; // already a link
  const url = await uploadMedia(mediaData, opts);
  return url || mediaData; // fall back to the data URL if upload failed
}

module.exports = { enabled: ENABLED, uploadMedia, storeMedia };
