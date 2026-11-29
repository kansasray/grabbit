// Run: node --test extension/tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('../lib/web-media.js');

test('filenameFromUrl keeps name + ext with order prefix', () => {
  assert.equal(w.filenameFromUrl('https://cdn.x.com/a/photo.JPG?w=1', 0, 'image'), '001_photo.jpg');
  assert.equal(w.filenameFromUrl('https://x.com/v/clip.mp4', 11, 'video'), '012_clip.mp4');
});

test('filenameFromUrl handles extension-less / odd / unicode / unsafe names', () => {
  assert.equal(w.filenameFromUrl('https://x.com/photo/12345', 2, 'image'), '003_12345.jpg');
  assert.equal(w.filenameFromUrl('https://x.com/media/abc', 0, 'video'), '001_abc.mp4');
  assert.equal(w.filenameFromUrl('https://x.com/img.php', 0, 'image'), '001_img_php.jpg');
  assert.equal(w.filenameFromUrl('https://x.com/%E8%B2%93%E5%92%AA.png', 0, 'image'), '001_貓咪.png');
  assert.equal(w.filenameFromUrl('https://x.com/a%3Ab%7Cc%3F.png', 0, 'image'), '001_a_b_c_.png');
  assert.equal(w.filenameFromUrl('https://x.com/', 4, 'image'), '005.jpg');
  assert.equal(w.filenameFromUrl('https://x.com/..', 0, 'image'), '001.jpg');
});

test('dedupeMedia drops non-http, dup (ignoring #hash), keeps order, caps', () => {
  const out = w.dedupeMedia([
    { url: 'https://a.com/1.jpg', type: 'image' },
    { url: 'blob:https://a.com/xyz', type: 'video' },
    { url: 'data:image/png;base64,AAA', type: 'image' },
    { url: 'https://a.com/1.jpg#frag', type: 'image' },
    { url: 'https://a.com/2.mp4', type: 'video' },
    { url: 'not a url', type: 'image' },
    null,
  ]);
  assert.deepEqual(out, [
    { url: 'https://a.com/1.jpg', type: 'image' },
    { url: 'https://a.com/2.mp4', type: 'video' },
  ]);
  const many = Array.from({ length: 400 }, (_, i) => ({ url: `https://a.com/${i}.jpg`, type: 'image' }));
  assert.equal(w.dedupeMedia(many).length, w.WEB_MEDIA_MAX_ITEMS);
});

test('pageFolder uses host + sanitized title + timestamp', () => {
  const d = new Date(2026, 10, 29, 9, 5, 7);
  assert.equal(w.pageFolder('https://www.ex.com/p', 'My: Page / 1', d), 'web/www.ex.com/My_ Page _ 1 20261129-090507');
  assert.equal(w.pageFolder('https://ex.com/p', '', d), 'web/ex.com/20261129-090507');
  assert.equal(w.pageFolder('https://ex.com/p', '...', d), 'web/ex.com/20261129-090507');
});
