// Grabbit — pure helpers for "paste any URL → grab page media".
// Loaded by the service worker via importScripts(); also require()-able from
// node for tests (see extension/tests/web-media.test.js).

const WEB_MEDIA_MAX_ITEMS = 300;

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'heic'];
const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv'];

// chrome.downloads rejects these characters (and control chars) in filenames.
const BAD_FILENAME_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*~]/g;

/** Make a single path segment safe for chrome.downloads.download({filename}). */
function sanitizeSegment(name, maxLen = 80) {
  let s = String(name ?? '')
    .replace(BAD_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    // Leading/trailing dots are rejected (".", "..", hidden files).
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

/** Lower-case file extension from a URL path, or '' if none. */
function extFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').pop() || '';
    const m = last.match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Guess media type from URL extension: 'image' | 'video' | null. */
function mediaTypeFromUrl(url) {
  const ext = extFromUrl(url);
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (VIDEO_EXTS.includes(ext)) return 'video';
  return null;
}

/**
 * Build a download filename for item #index (0-based) of a page grab.
 * "003_photo.jpg" — the numeric prefix keeps page order and avoids collisions
 * between identically named CDN files (e.g. many "image.jpg").
 */
function filenameFromUrl(url, index, type) {
  const prefix = String(index + 1).padStart(3, '0');
  let base = '';
  try {
    base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    base = '';
  }
  base = sanitizeSegment(base, 80);
  let ext = '';
  const m = base.match(/\.([a-z0-9]{2,5})$/i);
  if (m) {
    ext = m[1].toLowerCase();
    base = base.slice(0, -m[0].length);
  }
  const known = [...IMAGE_EXTS, ...VIDEO_EXTS];
  if (!known.includes(ext)) {
    // Extension-less CDN URLs (e.g. /photo/12345?w=1080): pick by type.
    if (m) base = `${base}_${ext}`; // keep odd suffix as part of the name
    ext = type === 'video' ? 'mp4' : 'jpg';
  }
  base = sanitizeSegment(base, 80);
  return base ? `${prefix}_${base}.${ext}` : `${prefix}.${ext}`;
}

/**
 * Normalise + de-duplicate raw collector output.
 * Keeps only http(s) URLs, drops duplicates (first occurrence wins, so page
 * order is preserved), caps the list at WEB_MEDIA_MAX_ITEMS.
 */
function dedupeMedia(items) {
  const seen = new Set();
  const out = [];
  for (const it of items || []) {
    if (!it || typeof it.url !== 'string') continue;
    let u;
    try {
      u = new URL(it.url);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    u.hash = '';
    const key = u.href;
    if (seen.has(key)) continue;
    seen.add(key);
    const type = it.type === 'video' ? 'video' : 'image';
    out.push({ url: key, type });
    if (out.length >= WEB_MEDIA_MAX_ITEMS) break;
  }
  return out;
}

/** Folder for one page grab: "web/<host>/<page title or timestamp>". */
function pageFolder(pageUrl, title, now = new Date()) {
  let host = 'unknown';
  try {
    host = sanitizeSegment(new URL(pageUrl).hostname, 80) || 'unknown';
  } catch { /* keep default */ }
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const t = sanitizeSegment(title, 60);
  return `web/${host}/${t ? `${t} ${stamp}` : stamp}`;
}

if (typeof module !== 'undefined') {
  module.exports = {
    WEB_MEDIA_MAX_ITEMS, sanitizeSegment, extFromUrl, mediaTypeFromUrl,
    filenameFromUrl, dedupeMedia, pageFolder,
  };
}
