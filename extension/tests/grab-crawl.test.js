// Run: node --test extension/tests/grab-crawl.test.js
// Loads the real service worker in a vm with a mocked chrome.* API and checks
// the paginated crawl in handleGrabPage (cap, same-origin, de-dup, block stop).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadSW(pages) {
  const downloads = [];
  const backendPosts = [];
  const visits = [];
  let tabUrl = 'about:blank';
  const listeners = {};
  const ev = (name) => ({ addListener(fn) { if (name) listeners[name] = fn; }, removeListener() {} });
  const session = {};
  const chrome = {
    runtime: { onMessage: ev() },
    alarms: { onAlarm: ev(), get() {}, create() {}, clear() {} },
    storage: { session: { get: async (k) => (k in session ? { [k]: session[k] } : {}), set: async (o) => Object.assign(session, o) }, local: { get: async () => ({ apiBaseUrl: 'http://localhost:8002', apiKey: 'k' }) } },
    permissions: { contains: async () => true },
    tabs: {
      onUpdated: ev(),
      create: async () => ({ id: 1 }),
      update: async (_id, { url }) => { tabUrl = url; visits.push(url); },
      get: async () => ({ status: 'complete' }),
      remove: async () => {},
    },
    scripting: { executeScript: async () => [{ frameId: 0, result: pages[tabUrl] }, ...(pages[tabUrl + '#frames'] || [])] },
    cookies: { getAll: async ({ url }) => (url.startsWith('https://site.test')
      ? [{ domain: 'site.test', name: 'sess', value: 'S3CRET', path: '/', secure: true, hostOnly: true },
         { domain: '.site.test', name: 'bad', value: 'a\tb', path: '/' }]
      : []) },
    downloads: { download: (opts, cb) => { downloads.push(opts); cb(downloads.length); }, onChanged: ev('dl') },
  };
  const ctx = {
    chrome, console: { log() {}, warn() {}, error() {} }, URL, Date, Math, Set, Map, Promise,
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout,
    fetch: async (url, opts) => {
      backendPosts.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, json: async () => ({ task_id: `t${backendPosts.length}` }) };
    },
  };
  ctx.importScripts = (rel) => vm.runInContext(
    fs.readFileSync(path.join(__dirname, '..', 'background', rel), 'utf8'), ctx);
  vm.createContext(ctx);
  ctx.importScripts = ((orig) => (rel) => orig(rel))(ctx.importScripts);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background', 'service-worker.js'), 'utf8'), ctx);
  return { ctx, downloads, visits, backendPosts, listeners };
}

const O = 'https://site.test';
const page = (n, extra = {}) => ({
  title: `Gallery p${n}`,
  items: [{ url: `${O}/img${n}.jpg`, type: 'image' }, { url: `${O}/shared.jpg`, type: 'image' }],
  streamVideos: 0,
  nextLinks: [`${O}/p1`, `${O}/p2`, `${O}/p3`, `${O}/p4`, 'https://evil.test/p9'],
  blocked: '',
  ...extra,
});

test('follows pagination, same-origin only, de-dups media, respects cap', async () => {
  const pages = { [`${O}/p1`]: page(1), [`${O}/p2`]: page(2), [`${O}/p3`]: page(3), [`${O}/p4`]: page(4) };
  const { ctx, downloads, visits } = loadSW(pages);
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1#x`, maxPages: 3 });
  assert.deepEqual(visits, [`${O}/p1`, `${O}/p2`, `${O}/p3`]);
  assert.equal(r.pages, 3);
  const names = downloads.map(d => d.url);
  assert.deepEqual(names, [`${O}/img1.jpg`, `${O}/shared.jpg`, `${O}/img2.jpg`, `${O}/img3.jpg`]);
  assert.ok(downloads.every(d => d.filename.startsWith('grabbit/web/site.test/Gallery p1 ')));
  assert.ok(!visits.some(v => v.includes('evil.test')));
});

test('maxPages 1 = only the pasted page', async () => {
  const { ctx, visits } = loadSW({ [`${O}/p1`]: page(1), [`${O}/p2`]: page(2) });
  await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 1 });
  assert.deepEqual(visits, [`${O}/p1`]);
});

test('stops the whole crawl when a page is blocked, keeps earlier files', async () => {
  const pages = { [`${O}/p1`]: page(1), [`${O}/p2`]: page(2, { blocked: 'HTTP 429' }), [`${O}/p3`]: page(3) };
  const { ctx, downloads, visits } = loadSW(pages);
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 20 });
  assert.deepEqual(visits, [`${O}/p1`, `${O}/p2`]);
  assert.equal(downloads.length, 2);
  assert.match(r.stopReason, /429/);
});

test('streaming video / HLS / embeds go to backend yt-dlp, once each', async () => {
  const p1 = page(1, {
    streamVideos: 1,
    streamUrls: [`${O}/live/master.m3u8`],
    embeds: ['https://www.youtube.com/embed/abc'],
  });
  const p2 = page(2, { streamVideos: 0, embeds: ['https://www.youtube.com/embed/abc'] });
  const { ctx, backendPosts, downloads } = loadSW({ [`${O}/p1`]: p1, [`${O}/p2`]: p2 });
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 2 });
  const sent = backendPosts.filter(p => p.body).map(p => p.body.url);
  assert.deepEqual(sent, [`${O}/p1`, `${O}/live/master.m3u8`, 'https://www.youtube.com/embed/abc']);
  assert.ok(backendPosts.filter(p => p.body).every(p => p.url === 'http://localhost:8002/api/download'));
  assert.equal(downloads.length, 3); // photos still downloaded directly
  assert.equal(r.success, true);
});

test('page with only streaming video counts as success', async () => {
  const only = { title: 'Video', items: [], streamVideos: 1, nextLinks: [], blocked: '' };
  const { ctx, backendPosts } = loadSW({ [`${O}/v`]: only });
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/v`, maxPages: 1 });
  assert.equal(r.success, true);
  assert.deepEqual(backendPosts.map(p => p.body.url), [`${O}/v`]);
});

test('staging copy deleted only after OUR download completes', async () => {
  const { ctx, backendPosts, listeners } = loadSW({});
  const F = 'http://localhost:8002/files/a.mp4';
  const G = 'http://localhost:8002/files/b.mp4';
  const r1 = await ctx.downloadBackendFile(F, 'k', 'grabbit/yt/a.mp4');
  const r2 = await ctx.downloadBackendFile(G, 'k', 'grabbit/yt/b.mp4');
  backendPosts.length = 0;
  await ctx.handleDownloadChanged({ id: r1.downloadId, state: { current: 'in_progress' } });
  await ctx.handleDownloadChanged({ id: 999, state: { current: 'complete' } }); // unrelated download
  assert.equal(backendPosts.length, 0);
  await ctx.handleDownloadChanged({ id: r2.downloadId, state: { current: 'interrupted' } });
  assert.equal(backendPosts.length, 0); // failed → keep staging file
  await ctx.handleDownloadChanged({ id: r1.downloadId, state: { current: 'complete' } });
  assert.deepEqual(backendPosts.map(p => [p.method, p.url]), [['DELETE', F]]);
  await ctx.handleDownloadChanged({ id: r1.downloadId, state: { current: 'complete' } });
  assert.equal(backendPosts.length, 1); // only once
  assert.equal(typeof listeners.dl, 'function'); // registered at top level
});

test('iframe results merge into the page; only top frame drives pagination', async () => {
  const top = page(1, { nextLinks: [] });
  const frames = [{ frameId: 7, result: { title: 'player', items: [], streamVideos: 1,
    streamUrls: [`${O}/hls/a.m3u8`], embeds: [], nextLinks: [`${O}/p9`], blocked: 'HTTP 429' } }];
  const { ctx, backendPosts, visits } = loadSW({ [`${O}/p1`]: top, [`${O}/p1#frames`]: frames });
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 5 });
  assert.deepEqual(visits, [`${O}/p1`]);            // iframe's link/blocked ignored
  assert.equal(r.stopReason, '');
  const sent = backendPosts.filter(p => p.body).map(p => p.body.url);
  assert.deepEqual(sent, [`${O}/p1`, `${O}/hls/a.m3u8`]);
});

test('"use my login" off by default: no cookies sent', async () => {
  const p = page(1, { streamVideos: 1, nextLinks: [] });
  const { ctx, backendPosts } = loadSW({ [`${O}/p1`]: p });
  await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 1 });
  const posts = backendPosts.filter(x => x.body);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.cookies, undefined);
});

test('"use my login" on: only that URL\'s cookies, control-char ones dropped', async () => {
  const p = page(1, { streamVideos: 1, nextLinks: [], embeds: ['https://www.youtube.com/embed/z'] });
  const { ctx, backendPosts } = loadSW({ [`${O}/p1`]: p });
  await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 1, useLogin: true });
  const posts = backendPosts.filter(x => x.body);
  assert.deepEqual(posts[0].body.cookies, [
    { domain: 'site.test', name: 'sess', value: 'S3CRET', path: '/', secure: true, hostOnly: true },
  ]);
  assert.equal(posts[1].body.url, 'https://www.youtube.com/embed/z');
  assert.equal(posts[1].body.cookies, undefined); // other site: none of site.test's cookies
});

test('videos-only skips photos but keeps direct videos and streams', async () => {
  const p = page(1, { nextLinks: [], streamVideos: 1,
    items: [{ url: `${O}/a.jpg`, type: 'image' }, { url: `${O}/clip.mp4`, type: 'video' }] });
  const { ctx, downloads, backendPosts } = loadSW({ [`${O}/p1`]: p });
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 1, videosOnly: true });
  assert.deepEqual(downloads.map(d => d.url), [`${O}/clip.mp4`]);
  assert.deepEqual(backendPosts.filter(x => x.body).map(x => x.body.url), [`${O}/p1`]);
  assert.equal(r.success, true);
});

test('videos-only on a photo-only page reports nothing found', async () => {
  const p = page(1, { nextLinks: [] });
  const { ctx, downloads } = loadSW({ [`${O}/p1`]: p });
  const r = await ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 1, videosOnly: true });
  assert.equal(downloads.length, 0);
  assert.equal(r.success, false);
  assert.match(r.error, /No downloadable/);
});

test('clearAllJobs stops a running grab and empties the queue', async () => {
  const pages = { [`${O}/p1`]: page(1), [`${O}/p2`]: page(2), [`${O}/p3`]: page(3) };
  const { ctx, visits } = loadSW(pages);
  const run = ctx.handleGrabPage({ pageUrl: `${O}/p1`, maxPages: 3 });
  await new Promise(r => setTimeout(r, 0));
  await ctx.clearAllJobs();
  const r = await run;
  assert.equal(r.error, 'Cancelled');
  assert.ok(visits.length < 3, `visited ${visits.length}`);
});
