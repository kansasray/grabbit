// Grabbit background service worker

importScripts('../lib/web-media.js');

const DOWNLOAD_BASE_DIR = 'grabbit';

// Active backend polls: { taskId: { apiBase, apiKey, filename, subfolder, queueId, pollCount } }
const activePollTasks = new Map();

// ─── Message handling ──────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'download') {
    handleDownload(message)
      .then(sendResponse)
      .catch(err => {
        console.error('Grabbit SW download error:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.action === 'queueUpdate') {
    handleQueueUpdate(message.item)
      .then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  if (message.action === 'downloadAll') {
    handleDownloadAll(message)
      .then(sendResponse)
      .catch(err => {
        console.error('Grabbit SW downloadAll error:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.action === 'downloadViaBackend') {
    handleBackendDownload(message)
      .then(sendResponse)
      .catch(err => {
        console.error('Grabbit SW backend download error:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.action === 'clearAllJobs') {
    clearAllJobs()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === 'grabPage') {
    handleGrabPage(message)
      .then(sendResponse)
      .catch(err => {
        console.error('Grabbit SW grabPage error:', err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.action === 'recordDownload') {
    recordDownloadHistory(message.mediaKeys)
      .then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  if (message.action === 'findExistingDownloads') {
    findExistingDownloads(message.subfolder)
      .then(filenames => sendResponse({ success: true, filenames }))
      .catch(err => sendResponse({ success: false, filenames: [], error: err.message }));
    return true;
  }

  if (message.action === 'recordStart' || message.action === 'recordStop' || message.action === 'recordStatus') {
    handleRecordingAction(message.action)
      .then(sendResponse)
      .catch(err => {
        console.error(`Grabbit SW recording ${message.action} error:`, err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }
});

// ─── Recording (OBS) ───────────────────────────────────────────

async function recordingApi(path, method = 'GET') {
  const settings = await chrome.storage.local.get(['apiBaseUrl', 'apiKey']);
  if (!settings.apiBaseUrl) throw new Error('Backend not configured');
  const baseUrl = settings.apiBaseUrl.replace(/\/$/, '');
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'X-API-Key': settings.apiKey || '' },
  });
  const body = await resp.text();
  if (!resp.ok) {
    let detail = body;
    try { detail = JSON.parse(body).detail || body; } catch {}
    throw new Error(`${resp.status}: ${detail}`);
  }
  return body ? JSON.parse(body) : {};
}

async function handleRecordingAction(action) {
  if (action === 'recordStart') {
    const data = await recordingApi('/api/record/start', 'POST');
    await chrome.storage.local.set({
      recordingState: { active: true, recording_id: data.recording_id, started_at: data.started_at },
    });
    return { success: true, ...data };
  }

  if (action === 'recordStop') {
    const data = await recordingApi('/api/record/stop', 'POST');
    await chrome.storage.local.set({ recordingState: { active: false } });

    const settings = await chrome.storage.local.get(['apiBaseUrl', 'apiKey']);
    const baseUrl = settings.apiBaseUrl.replace(/\/$/, '');
    const fileUrl = `${baseUrl}${data.download_url}`;
    const downloadPath = `${DOWNLOAD_BASE_DIR}/audio/${data.filename}`;
    try {
      await downloadBackendFile(fileUrl, settings.apiKey, downloadPath);
    } catch (err) {
      console.error('Grabbit SW: recording file download failed:', err);
    }
    return { success: true, ...data };
  }

  if (action === 'recordStatus') {
    const data = await recordingApi('/api/record/status', 'GET');
    await chrome.storage.local.set({
      recordingState: data.active
        ? { active: true, recording_id: data.recording_id, started_at: data.started_at }
        : { active: false },
    });
    return { success: true, ...data };
  }
}

// ─── chrome.alarms for MV3 service worker lifecycle ────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'grabbit-poll-tasks') {
    await pollAllActiveTasks();
  }
});

function ensureAlarmRunning() {
  if (activePollTasks.size > 0) {
    // Create alarm if not already running (every 6 seconds — minimum for MV3 is ~0.1 min)
    // We use delayInMinutes: 0.1 (6 seconds) as minimum
    chrome.alarms.get('grabbit-poll-tasks', (alarm) => {
      if (!alarm) {
        chrome.alarms.create('grabbit-poll-tasks', {
          delayInMinutes: 0.1,
          periodInMinutes: 0.1,
        });
        console.log('Grabbit SW: started poll alarm');
      }
    });
  }
}

function stopAlarmIfIdle() {
  if (activePollTasks.size === 0) {
    chrome.alarms.clear('grabbit-poll-tasks');
    console.log('Grabbit SW: stopped poll alarm (no active tasks)');
  }
}

// ─── Direct download (IG photos, etc.) ─────────────────────────

async function handleDownload({ url, filename, subfolder }) {
  const downloadPath = subfolder
    ? `${DOWNLOAD_BASE_DIR}/${subfolder}/${filename}`
    : `${DOWNLOAD_BASE_DIR}/${filename}`;

  console.log('Grabbit SW: downloading', downloadPath, url?.substring(0, 80));

  try {
    return await chromeDownload(url, downloadPath);
  } catch (err) {
    console.warn('Grabbit SW: direct download failed, trying fetch-blob:', err.message);
    return await fetchAndDownload(url, downloadPath);
  }
}

function chromeDownload(url, filename, headers) {
  return new Promise((resolve, reject) => {
    const options = { url, filename, conflictAction: 'uniquify' };
    // chrome.downloads supports custom headers for http(s) URLs — used to
    // send X-API-Key so backend files stream to disk with no buffering.
    if (headers) options.headers = headers;
    chrome.downloads.download(
      options,
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (downloadId === undefined) {
          reject(new Error('Download returned no ID'));
        } else {
          console.log('Grabbit SW: download started, id:', downloadId);
          resolve({ success: true, downloadId });
        }
      }
    );
  });
}

async function fetchAndDownload(url, filename) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Fetch failed: ${resp.status}`);
  const blob = await resp.blob();
  // MV3 service workers have no URL.createObjectURL — a data: URL is the
  // only way to hand a fetched blob to chrome.downloads. Fine here: this
  // fallback only serves small IG CDN media, never large videos.
  const dataUrl = await blobToDataUrl(blob);
  return chromeDownload(dataUrl, filename);
}

/**
 * Convert a Blob to a data: URL.
 * MV3 service workers have no URL.createObjectURL, so to feed a fetched blob
 * into chrome.downloads.download we encode it as a data URL instead.
 */
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read blob'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Download a backend file. The API key is sent in the X-API-Key header (never
 * in the URL — a query-string key leaks into access logs and browser history).
 *
 * Streams via the browser download manager (chrome.downloads supports custom
 * headers) — NO buffering. The previous fetch→blob→base64 data-URL pipeline
 * held ~2.4x the file size in service-worker memory and hard-failed above
 * ~400MB (V8 max string length), breaking large video downloads.
 */
async function downloadBackendFile(fileUrl, apiKey, downloadPath) {
  const headers = [{ name: 'X-API-Key', value: apiKey || '' }];
  // Cheap HEAD preflight keeps failure detection (404/401 → queue error);
  // chrome.downloads alone reports HTTP errors only via its own UI.
  const head = await fetch(fileUrl, {
    method: 'HEAD',
    headers: { 'X-API-Key': apiKey || '' },
  });
  if (!head.ok) throw new Error(`File fetch failed: ${head.status}`);
  const result = await chromeDownload(fileUrl, downloadPath, headers);
  await rememberStagingCleanup(result.downloadId, fileUrl);
  return result;
}

// ─── Staging cleanup ───────────────────────────────────────────
// The backend keeps its own copy (~/Downloads/grabbit/audio/) after the
// extension saves one under grabbit/<subfolder>/. Once Chrome reports OUR
// copy 'complete', DELETE the backend copy so exactly one remains. An
// interrupted download keeps the staging file (so it can be retried).
// The map lives in storage.session so it survives SW restarts; the listener
// is registered at top level so a completion event wakes the SW.

const CLEANUP_KEY = 'pendingStagingCleanup';

async function rememberStagingCleanup(downloadId, fileUrl) {
  if (downloadId === undefined) return;
  const data = await chrome.storage.session.get(CLEANUP_KEY);
  const map = data[CLEANUP_KEY] || {};
  map[downloadId] = fileUrl;
  await chrome.storage.session.set({ [CLEANUP_KEY]: map });
}

async function handleDownloadChanged(delta) {
  const state = delta.state && delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const data = await chrome.storage.session.get(CLEANUP_KEY);
  const map = data[CLEANUP_KEY] || {};
  const fileUrl = map[delta.id];
  if (!fileUrl) return; // not a backend file
  delete map[delta.id];
  await chrome.storage.session.set({ [CLEANUP_KEY]: map });
  if (state !== 'complete') return;

  const { apiKey } = await chrome.storage.local.get('apiKey');
  try {
    const resp = await fetch(fileUrl, { method: 'DELETE', headers: { 'X-API-Key': apiKey || '' } });
    if (!resp.ok && resp.status !== 404) console.warn('Grabbit SW: staging cleanup failed', resp.status);
  } catch (err) {
    console.warn('Grabbit SW: staging cleanup error', err.message);
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  handleDownloadChanged(delta).catch(err => console.warn('Grabbit SW: cleanup', err.message));
});

// ─── Download queue (chrome.storage.session) ───────────────────

async function handleQueueUpdate(item) {
  const data = await chrome.storage.session.get('downloadQueue');
  const queue = data.downloadQueue || [];
  const idx = queue.findIndex(q => q.id === item.id);
  if (idx >= 0) {
    queue[idx] = { ...queue[idx], ...item };
  } else {
    queue.push(item);
  }
  if (queue.length > 50) queue.splice(0, queue.length - 50);
  await chrome.storage.session.set({ downloadQueue: queue });
}

// ─── Download multiple files sequentially ──────────────────────

async function handleDownloadAll({ items, subfolder }) {
  const results = [];
  for (const item of items) {
    try {
      const result = await handleDownload({
        url: item.url,
        filename: item.filename,
        subfolder,
      });
      results.push(result);
    } catch (err) {
      results.push({ success: false, error: err.message, filename: item.filename });
    }
  }
  return { success: true, results };
}

// ─── Backend download (yt-dlp) ─────────────────────────────────

/**
 * Initiate a backend download via POST /api/download, then poll for completion.
 * Used for IG Reels, YT videos, or anything requiring yt-dlp.
 */
async function handleBackendDownload({ pageUrl, format, filenameHint, subfolder, queueId, useLogin }) {
  // Get backend settings
  const settings = await chrome.storage.local.get(['apiBaseUrl', 'apiKey']);
  const apiBase = settings.apiBaseUrl;
  const apiKey = settings.apiKey;

  if (!apiBase) {
    throw new Error('Backend not configured — open Grabbit settings to set API URL');
  }

  const baseUrl = apiBase.replace(/\/$/, '');

  // "Use my login" (popup checkbox, off by default): forward only the cookies
  // Chrome would send to THIS url. They go to the local backend in this one
  // request and are never stored by the extension (not in queue/poll state).
  const cookies = useLogin ? await cookiesForUrl(pageUrl) : null;

  // POST /api/download
  const resp = await fetch(`${baseUrl}/api/download`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey || '',
    },
    body: JSON.stringify({
      url: pageUrl,
      format: format || 'best',
      filename_hint: filenameHint || null,
      ...(cookies && cookies.length ? { cookies } : {}),
    }),
  });

  if (!resp.ok) {
    // With cookies attached, never echo the response body into the UI.
    const body = cookies ? '' : `: ${await resp.text()}`;
    throw new Error(`Backend error ${resp.status}${body}`);
  }

  const data = await resp.json();
  const taskId = data.task_id;
  console.log('Grabbit SW: backend task created:', taskId);

  // Update queue to show "queued" status
  if (queueId) {
    await handleQueueUpdate({
      id: queueId,
      status: 'queued',
      backendTaskId: taskId,
      progress: 0,
    });
  }

  // Register for polling
  activePollTasks.set(taskId, {
    apiBase: baseUrl,
    apiKey: apiKey || '',
    subfolder: subfolder || '',
    queueId: queueId || null,
    filenameHint: filenameHint || null,
    pollCount: 0,
    maxPolls: 120, // 120 × 6s = 12 minutes
  });
  ensureAlarmRunning();

  return { success: true, taskId };
}

/** Cookies Chrome would send to `url`, in the backend's CookieItem shape. */
async function cookiesForUrl(url) {
  try {
    const list = await chrome.cookies.getAll({ url });
    return list
      .filter(c => !/[\t\r\n]/.test(c.name + c.value + c.domain + c.path))
      .slice(0, 300)
      .map(c => ({
        domain: c.domain, name: c.name, value: c.value, path: c.path || '/',
        secure: !!c.secure, hostOnly: !!c.hostOnly,
        ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}),
      }));
  } catch (err) {
    console.warn('Grabbit SW: could not read cookies:', err.message);
    return [];
  }
}

/**
 * Poll all active backend tasks. Called by chrome.alarms.
 */
async function pollAllActiveTasks() {
  const taskIds = [...activePollTasks.keys()];
  for (const taskId of taskIds) {
    try {
      await pollSingleTask(taskId);
    } catch (err) {
      console.error(`Grabbit SW: poll error for ${taskId}:`, err.message);
    }
  }
  stopAlarmIfIdle();
}

/**
 * Poll a single backend task and handle completion/failure.
 */
async function pollSingleTask(taskId) {
  const info = activePollTasks.get(taskId);
  if (!info) return;

  info.pollCount++;
  if (info.pollCount > info.maxPolls) {
    // Timeout
    activePollTasks.delete(taskId);
    if (info.queueId) {
      await handleQueueUpdate({ id: info.queueId, status: 'error', error: 'Backend download timed out' });
    }
    return;
  }

  // GET /api/status/{task_id}
  const resp = await fetch(`${info.apiBase}/api/status/${taskId}`, {
    headers: { 'X-API-Key': info.apiKey },
  });

  if (!resp.ok) {
    console.warn(`Grabbit SW: status poll failed (${resp.status}) for ${taskId}`);
    return; // Will retry on next alarm
  }

  const status = await resp.json();

  // Update queue with progress
  if (info.queueId) {
    await handleQueueUpdate({
      id: info.queueId,
      status: status.status === 'completed' ? 'downloading_file' : status.status,
      progress: status.progress || 0,
      filename: status.filename || info.filenameHint,
    });
  }

  if (status.status === 'completed' && status.download_url) {
    // Download the completed file
    activePollTasks.delete(taskId);

    const fileUrl = `${info.apiBase}${status.download_url}`;
    const filename = status.filename || 'download';
    const downloadPath = info.subfolder
      ? `${DOWNLOAD_BASE_DIR}/${info.subfolder}/${filename}`
      : `${DOWNLOAD_BASE_DIR}/${filename}`;

    console.log('Grabbit SW: backend task completed, downloading file:', downloadPath);

    try {
      // Fetch the file with the API key in the X-API-Key header (no key in URL).
      await downloadBackendFile(fileUrl, info.apiKey, downloadPath);

      if (info.queueId) {
        await handleQueueUpdate({ id: info.queueId, status: 'done', filename, progress: 100 });
      }
    } catch (err) {
      console.error('Grabbit SW: file download failed:', err.message);
      if (info.queueId) {
        await handleQueueUpdate({ id: info.queueId, status: 'error', error: err.message });
      }
    }
  } else if (status.status === 'failed') {
    activePollTasks.delete(taskId);
    if (info.queueId) {
      await handleQueueUpdate({
        id: info.queueId,
        status: 'error',
        error: status.error || 'Backend download failed',
      });
    }
  }
  // Otherwise still in progress — will poll again on next alarm
}

// ─── Grab all media from any page URL ─────────────────────────

// Bumped by "Clear all": running grabs compare their start generation and
// stop at the next checkpoint (their tab is closed by their own finally).
let grabGeneration = 0;

async function clearAllJobs() {
  grabGeneration++;
  activePollTasks.clear(); // backend tasks keep running server-side but are no longer fetched
  stopAlarmIfIdle();
  await chrome.storage.session.set({ downloadQueue: [] });
}

const GRAB_LOAD_TIMEOUT_MS = 30000;
const GRAB_DOWNLOAD_GAP_MS = 250; // pace downloads; don't hammer the CDN
const GRAB_PAGE_GAP_MS = 3000;    // pause between paginated pages
const GRAB_MAX_PAGES_LIMIT = 50;
const GRAB_MAX_STREAM_JOBS = 30; // yt-dlp jobs per grab (each is a full video download)

/**
 * Open pageUrl in a background tab (so the user's login cookies apply),
 * scroll it to trigger lazy-loading, collect <img>/<video>/og:* media URLs,
 * close the tab, then download every item to grabbit/web/<host>/<page>/.
 */
async function handleGrabPage({ pageUrl, queueId, maxPages, useLogin, videosOnly }) {
  const u = new URL(pageUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http(s) URLs are supported');
  }
  const origin = `${u.origin}/*`;
  if (!(await chrome.permissions.contains({ origins: [origin] }))) {
    throw new Error(`No permission for ${u.hostname} — click Download again and allow access`);
  }
  const pageCap = Math.max(1, Math.min(GRAB_MAX_PAGES_LIMIT, parseInt(maxPages, 10) || 1));

  const setQueue = (patch) => queueId && handleQueueUpdate({ id: queueId, ...patch });
  await setQueue({ status: 'downloading', progress: 0, filename: `Loading ${u.hostname}…` });

  // Crawl state. Pages are visited one at a time in ONE background tab, with a
  // pause between pages — batch-hammering a site can get the user's own
  // browser blocked (see ~/.claude/rules/letter.md 2026-11-11).
  const queue = [normalizePageUrl(pageUrl)];
  const visited = new Set();
  const seenMedia = new Set();
  let folder = null;
  let firstTitle = '';
  let fileIndex = 0;
  let ok = 0;
  let streamVideos = 0;
  let stopReason = '';
  const streamSent = new Set();
  let streamError = '';
  const failures = [];

  const myGeneration = grabGeneration;
  const cancelled = () => grabGeneration !== myGeneration;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  try {
    while (queue.length && visited.size < pageCap) {
      if (cancelled()) return { success: false, error: 'Cancelled' };
      const url = queue.shift();
      if (visited.has(url)) continue;
      if (visited.size > 0) await sleep(pageGapMs(u.hostname));
      visited.add(url);

      await chrome.tabs.update(tab.id, { url });
      await waitForTabComplete(tab.id, GRAB_LOAD_TIMEOUT_MS);
      // allFrames: players often live in iframes. Frames we have no host
      // permission for are skipped by Chrome; the top frame (frameId 0)
      // decides title / pagination / block detection.
      const injections = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: collectPageMedia,
      });
      const page = mergeFrameResults(injections);
      if (!page) { stopReason = 'could not read a page'; break; }
      if (page.blocked) {
        stopReason = `site blocked further access (${page.blocked}) — stopped`;
        break;
      }

      if (folder === null) {
        firstTitle = page.title;
        folder = pageFolder(pageUrl, page.title);
      }
      streamVideos += page.streamVideos || 0;

      // Streaming video (blob/MSE player, HLS/DASH manifest) or embedded
      // players: there is no single file to save — hand the URL to the
      // backend's yt-dlp, which reassembles the stream into an .mp4.
      const streamTargets = [...(page.streamUrls || []), ...(page.embeds || [])];
      if (page.streamVideos > 0 || (page.streamUrls || []).length) streamTargets.unshift(url);
      for (const target of streamTargets) {
        if (streamSent.has(target) || streamSent.size >= GRAB_MAX_STREAM_JOBS) continue;
        streamSent.add(target);
        try {
          await sendStreamToBackend(target, folder, page.title, useLogin);
        } catch (err) {
          streamError = err.message;
        }
      }

      for (const link of page.nextLinks || []) {
        let n;
        try { n = new URL(link); } catch { continue; }
        if (n.origin !== u.origin) continue; // never wander off-site
        const key = normalizePageUrl(n.href);
        if (!visited.has(key) && !queue.includes(key)) queue.push(key);
      }

      const fresh = dedupeMedia(page.items)
        .filter(it => !seenMedia.has(it.url))
        .filter(it => !videosOnly || it.type === 'video');
      for (const it of fresh) {
        if (cancelled()) return { success: false, error: 'Cancelled' };
        seenMedia.add(it.url);
        const path = `${DOWNLOAD_BASE_DIR}/${folder}/${filenameFromUrl(it.url, fileIndex++, it.type)}`;
        try {
          await chromeDownload(it.url, path);
          ok++;
        } catch (err) {
          failures.push(`${it.url.slice(0, 60)}: ${err.message}`);
        }
        await sleep(GRAB_DOWNLOAD_GAP_MS + Math.random() * GRAB_DOWNLOAD_GAP_MS);
        if (fileIndex >= WEB_MEDIA_MAX_ITEMS * pageCap) break;
      }

      await setQueue({
        status: 'downloading',
        progress: Math.round((visited.size / Math.max(visited.size, Math.min(pageCap, visited.size + queue.length))) * 100),
        filename: `${firstTitle || u.hostname} — page ${visited.size}, ${ok} files`,
      });
    }
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }

  const notes = [];
  if (visited.size > 1) notes.push(`${visited.size} pages`);
  if (streamSent.size) notes.push(`${streamSent.size} video(s) sent to yt-dlp — see their own rows`);
  if (streamError) notes.push(`yt-dlp: ${streamError.slice(0, 80)}`);
  if (stopReason) notes.push(stopReason);
  const summary = `${firstTitle || u.hostname} — ${ok}/${fileIndex} files${notes.length ? ` (${notes.join('; ')})` : ''}`;
  if (failures.length) console.warn('Grabbit SW grabPage failures:', failures);

  if (ok === 0 && streamSent.size > 0 && !streamError) {
    await setQueue({ status: 'done', progress: 100, filename: summary });
    return { success: true, pages: visited.size, downloaded: 0, total: 0, folder, stopReason };
  }
  if (ok === 0) {
    const error = fileIndex === 0
      ? `No downloadable photos/videos found${notes.length ? ` (${notes.join('; ')})` : ''}`
      : (failures[0] || 'All downloads failed');
    await setQueue({ status: 'error', filename: summary, error });
    return { success: false, error };
  }
  await setQueue({
    status: stopReason ? 'error' : 'done',
    progress: 100,
    filename: summary,
    ...(stopReason ? { error: stopReason } : {}),
  });
  return { success: true, pages: visited.size, downloaded: ok, total: fileIndex, folder, stopReason };
}

/** Merge per-frame collector results; top frame owns title/links/blocked. */
function mergeFrameResults(injections) {
  const frames = (injections || []).filter(i => i && i.result);
  const top = frames.find(i => i.frameId === 0);
  if (!top) return null;
  const page = { ...top.result, items: [], streamUrls: [], embeds: [], streamVideos: 0 };
  for (const { result: r } of [top, ...frames.filter(f => f !== top)]) {
    page.items.push(...(r.items || []));
    page.streamUrls.push(...(r.streamUrls || []));
    page.embeds.push(...(r.embeds || []));
    page.streamVideos += r.streamVideos || 0;
  }
  page.streamUrls = [...new Set(page.streamUrls)];
  page.embeds = [...new Set(page.embeds)];
  return page;
}

/** Queue one yt-dlp job (own popup row) that lands in the grab's folder. */
async function sendStreamToBackend(target, folder, pageTitle, useLogin) {
  const queueId = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await handleQueueUpdate({
    id: queueId, url: target, status: 'pending', source: 'web', progress: 0,
    filename: `▶ ${(pageTitle || new URL(target).hostname).slice(0, 50)}`,
  });
  try {
    await handleBackendDownload({ pageUrl: target, format: 'best', filenameHint: null, subfolder: folder, queueId, useLogin: !!useLogin });
  } catch (err) {
    await handleQueueUpdate({ id: queueId, status: 'error', error: err.message });
    throw err;
  }
}

/** Page identity for crawl de-dup: drop #hash only (query = page number). */
function normalizePageUrl(url) {
  const n = new URL(url);
  n.hash = '';
  return n.href;
}

// Meta sites flag fast/regular navigation hardest — go much slower there.
const STRICT_SITES = /(^|\.)(instagram\.com|facebook\.com|threads\.net|threads\.com)$/i;

/** Jittered gap between paginated pages (a fixed rhythm reads as a bot). */
function pageGapMs(hostname) {
  const base = STRICT_SITES.test(hostname) ? 8000 : GRAB_PAGE_GAP_MS;
  return base + Math.random() * base;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      // Slow pages: collect whatever has rendered so far instead of failing.
      resolve();
    }, timeoutMs);
    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(t => {
      if (t.status === 'complete') onUpdated(tabId, { status: 'complete' });
    }).catch(err => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(err);
    });
  });
}

/**
 * Injected into the page (serialised by chrome.scripting — must be fully
 * self-contained, no outer references). Returns
 * { title, items: [{url, type}], streamVideos }.
 */
async function collectPageMedia() {
  const MIN_SIDE = 150; // skip icons, avatars, tracking pixels
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // Scroll down to trigger lazy-loaded media, then back to top.
  for (let i = 0; i < 8; i++) {
    const before = document.documentElement.scrollHeight;
    window.scrollBy(0, window.innerHeight);
    await sleep(400);
    if (window.scrollY + window.innerHeight >= before - 2) break;
  }
  window.scrollTo(0, 0);
  await sleep(1500); // let JS players initialise and request their manifest

  const abs = (v) => {
    if (!v) return null;
    try { return new URL(v, document.baseURI).href; } catch { return null; }
  };
  // Largest candidate from a srcset ("a.jpg 320w, b.jpg 1080w" / "x 2x").
  const bestFromSrcset = (srcset) => {
    if (!srcset) return null;
    let best = null; let bestScore = -1;
    for (const part of srcset.split(',')) {
      const [url, desc] = part.trim().split(/\s+/);
      if (!url) continue;
      const n = parseFloat(desc) || 1;
      const score = desc && desc.endsWith('w') ? n : n * 1000;
      if (score > bestScore) { best = url; bestScore = score; }
    }
    return abs(best);
  };
  const isMediaFile = (url, exts) => {
    try {
      return new RegExp(`\\.(${exts})$`, 'i').test(new URL(url).pathname);
    } catch { return false; }
  };
  const IMG_EXT = 'jpe?g|png|gif|webp|avif|bmp|heic';
  const VID_EXT = 'mp4|webm|mov|m4v|mkv|ogv';
  const STREAM_EXT = 'm3u8|mpd';
  const streamUrls = []; // HLS/DASH manifests → handed to yt-dlp, not chrome.downloads

  const items = [];
  const push = (url, type) => {
    if (url && /^https?:/i.test(url) && !/\.svg(\?|$)/i.test(url)) items.push({ url, type });
  };

  // Open Graph / Twitter card media (usually the page's main photo/video).
  for (const m of document.querySelectorAll('meta[property], meta[name]')) {
    const key = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
    const val = abs(m.getAttribute('content'));
    if (['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream'].includes(key)) {
      if (isMediaFile(val, VID_EXT)) push(val, 'video');
      else if (isMediaFile(val, STREAM_EXT)) streamUrls.push(val);
    } else if (['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image'].includes(key)) {
      push(val, 'image');
    }
  }

  for (const img of document.images) {
    const loaded = img.complete && img.naturalWidth > 0;
    if (loaded && Math.min(img.naturalWidth, img.naturalHeight) < MIN_SIDE) continue;
    if (!loaded) {
      // Not yet loaded (lazy, background tab): judge by declared size if any.
      const w = parseInt(img.getAttribute('width'), 10);
      const h = parseInt(img.getAttribute('height'), 10);
      if ((w && w < MIN_SIDE) || (h && h < MIN_SIDE)) continue;
    }
    const lazy = img.dataset.srcset || img.dataset.src || img.dataset.original || img.dataset.lazySrc;
    const pic = img.closest('picture');
    const picSrcset = pic ? [...pic.querySelectorAll('source')].map(s => s.srcset).find(Boolean) : null;
    const url = bestFromSrcset(img.srcset) || bestFromSrcset(picSrcset) ||
      bestFromSrcset(img.dataset.srcset) || abs(lazy) || abs(img.currentSrc || img.src);
    push(url, 'image');
  }

  let streamVideos = 0;
  // <video> elements, including ones inside (open) shadow roots — custom
  // player components often hide the real element there.
  const allVideos = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'VIDEO') allVideos.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  for (const v of allVideos) {
    const cands = [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(s => s.src)]
      .map(abs).filter(u => u && /^https?:/i.test(u));
    const manifest = cands.find(u => isMediaFile(u, STREAM_EXT));
    if (manifest) {
      streamUrls.push(manifest);
    } else if (cands.length) {
      push(cands[0], 'video');
    } else if (v.currentSrc || v.src || v.querySelector('source')) {
      streamVideos++; // blob:/MSE stream (HLS/DASH) — no direct file to grab
    }
  }

  // Direct links to media files (galleries often link thumbnails → full size).
  for (const a of document.querySelectorAll('a[href]')) {
    const href = abs(a.getAttribute('href'));
    if (isMediaFile(href, IMG_EXT)) push(href, 'image');
    else if (isMediaFile(href, VID_EXT)) push(href, 'video');
    else if (isMediaFile(href, STREAM_EXT)) streamUrls.push(href);
  }

  // Videos the page actually FETCHED (JS players load media via fetch/XHR
  // and play it through a blob: URL, so the DOM shows nothing useful).
  // Manifests → yt-dlp; whole files → direct download. Segment files
  // (.ts/.m4s) are ignored — their manifest is what matters.
  for (const e of performance.getEntriesByType('resource')) {
    const n = e.name;
    if (isMediaFile(n, STREAM_EXT)) streamUrls.push(n);
    else if (isMediaFile(n, VID_EXT) && !/[?&](range|bytes)=/i.test(n)) push(n, 'video');
  }

  // Player configs: JSON-LD VideoObject + media URLs written into inline
  // <script> JSON (very common for news / CMS players).
  for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const stack = [JSON.parse(sc.textContent)];
      while (stack.length) {
        const o = stack.pop();
        if (!o || typeof o !== 'object') continue;
        if (Array.isArray(o)) { stack.push(...o); continue; }
        const t = [].concat(o['@type'] || []).join(' ');
        if (/VideoObject/i.test(t)) {
          const cu = abs(o.contentUrl);
          if (cu && isMediaFile(cu, STREAM_EXT)) streamUrls.push(cu);
          else if (cu && isMediaFile(cu, VID_EXT)) push(cu, 'video');
          const eu = abs(o.embedUrl);
          if (eu && /^https?:/i.test(eu)) streamUrls.push(eu); // yt-dlp resolves player pages
        }
        stack.push(...Object.values(o));
      }
    } catch { /* malformed JSON-LD */ }
  }
  const SCRIPT_URL = /https?:\\?\/\\?\/[^"'\s<>\\]+?\.(m3u8|mpd|mp4|webm|mov|m4v)(\?[^"'\s<>\\]*)?(?=["'\s<>\\])/gi;
  for (const sc of document.querySelectorAll('script:not([src])')) {
    const text = sc.textContent || '';
    if (text.length > 2000000) continue;
    for (const m of text.matchAll(SCRIPT_URL)) {
      const url = abs(m[0].replace(/\\\//g, '/'));
      if (!url) continue;
      if (isMediaFile(url, STREAM_EXT)) streamUrls.push(url);
      else push(url, 'video');
    }
  }

  // Embedded players (YouTube, Vimeo, …) → each embed URL goes to yt-dlp.
  const EMBED = /(youtube(-nocookie)?\.com\/(embed|shorts)\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|facebook\.com\/plugins\/video|streamable\.com\/[eo]\/|twitch\.tv|player\.bilibili\.com|tiktok\.com\/embed|instagram\.com\/(p|reel)\/[^/]+\/embed|jwplayer|brightcove|wistia|kaltura)/i;
  const embeds = [];
  for (const f of document.querySelectorAll('iframe[src], iframe[data-src]')) {
    const src = abs(f.getAttribute('src') || f.getAttribute('data-src'));
    if (src && /^https?:/i.test(src) && EMBED.test(src)) embeds.push(src);
  }

  // Blocked / challenge page? (HTTP status via Navigation Timing, Chrome 109+)
  let blocked = '';
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav && nav.responseStatus;
  if (status === 403 || status === 429 || status === 503) blocked = `HTTP ${status}`;
  else if (/captcha|just a moment|attention required|access denied|are you a robot|驗證/i.test(document.title)) {
    blocked = `challenge page "${document.title.slice(0, 40)}"`;
  }

  // Pagination: rel=next, plus numbered / "next" links inside a pager.
  const nextLinks = [];
  const addLink = (href) => {
    const h = abs(href);
    if (!h || !/^https?:/i.test(h)) return;
    const here = new URL(location.href); here.hash = '';
    const there = new URL(h); there.hash = '';
    if (there.href !== here.href) nextLinks.push(there.href);
  };
  for (const el of document.querySelectorAll('link[rel~="next"], a[rel~="next"]')) addLink(el.getAttribute('href'));
  const NEXT_TEXT = /^(next|next page|more|older|下一頁|下一页|下頁|次へ|次のページ|다음|›|»|>|→|>>)$/i;
  const PAGER = /pag(e|in|ing)|pager|nav-links|page-numbers|wp-pagenavi/i;
  for (const a of document.querySelectorAll('a[href]')) {
    const text = (a.textContent || a.getAttribute('aria-label') || '').trim();
    const aria = (a.getAttribute('aria-label') || '').trim();
    const inPager = !!a.closest('nav, [class*="pag" i], [id*="pag" i], [aria-label*="pag" i], [role="navigation"]') ||
      PAGER.test(a.className || '');
    const isNumber = /^\d{1,4}$/.test(text);
    const isNext = NEXT_TEXT.test(text) || /^(next|下一頁)/i.test(aria);
    if ((isNumber && inPager) || (isNext && (inPager || text.length > 1))) addLink(a.getAttribute('href'));
  }

  return {
    title: document.title || '', items, streamVideos, blocked,
    nextLinks: [...new Set(nextLinks)],
    streamUrls: [...new Set(streamUrls)],
    embeds: [...new Set(embeds)],
  };
}

// ─── Download history (deduplication) ─────────────────────────

const HISTORY_KEY = 'downloadHistory';
const HISTORY_MAX_ENTRIES = 50000;

async function recordDownloadHistory(mediaKeys) {
  const keys = Array.isArray(mediaKeys) ? mediaKeys : [mediaKeys];
  const valid = keys.filter(Boolean);
  if (valid.length === 0) return;

  const data = await chrome.storage.local.get(HISTORY_KEY);
  const history = data[HISTORY_KEY] || {};
  const now = Date.now();

  for (const key of valid) {
    history[key] = now;
  }

  const entries = Object.entries(history);
  if (entries.length > HISTORY_MAX_ENTRIES) {
    entries.sort((a, b) => a[1] - b[1]);
    const toRemove = entries.length - HISTORY_MAX_ENTRIES;
    for (let i = 0; i < toRemove; i++) {
      delete history[entries[i][0]];
    }
  }

  await chrome.storage.local.set({ [HISTORY_KEY]: history });
}

// ─── Existing file detection (Chrome download history) ────────

/**
 * Search Chrome download history for completed files under a subfolder.
 * Returns base filenames (stripped of uniquify suffixes like " (1)").
 */
async function findExistingDownloads(subfolder) {
  const searchTerm = `${DOWNLOAD_BASE_DIR}/${subfolder}`;
  const results = await chrome.downloads.search({
    query: [searchTerm],
    state: 'complete',
  });
  // Extract base filenames, strip Chrome's uniquify suffix " (N)"
  return results.map(item => {
    const fullName = item.filename.split('/').pop();
    return fullName.replace(/ \(\d+\)(?=\.[^.]+$)/, '');
  });
}
