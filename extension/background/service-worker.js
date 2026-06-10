// Grabbit background service worker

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
  return chromeDownload(fileUrl, downloadPath, headers);
}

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
async function handleBackendDownload({ pageUrl, format, filenameHint, subfolder, queueId }) {
  // Get backend settings
  const settings = await chrome.storage.local.get(['apiBaseUrl', 'apiKey']);
  const apiBase = settings.apiBaseUrl;
  const apiKey = settings.apiKey;

  if (!apiBase) {
    throw new Error('Backend not configured — open Grabbit settings to set API URL');
  }

  const baseUrl = apiBase.replace(/\/$/, '');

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
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Backend error ${resp.status}: ${body}`);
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
