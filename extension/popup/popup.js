// Grabbit popup — download queue display

/**
 * Escape a string for safe interpolation into innerHTML.
 * Queue items carry a filename derived from the (uploader-controlled) video
 * title and an error message — neither may be trusted as markup.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STATUS_LABELS = {
  pending: 'Pending',
  downloading: 'Downloading',
  done: 'Done',
  error: 'Failed',
};

const STATUS_ICONS = {
  pending: '\u23F3',   // hourglass
  downloading: '\u2B07', // down arrow
  done: '\u2705',      // check
  error: '\u274C',     // cross
};

function renderQueue(items) {
  const container = document.getElementById('queue-container');
  const clearBtn = document.getElementById('clear-btn');
  const clearAllBtn = document.getElementById('clear-all-btn');

  if (!items || items.length === 0) {
    container.innerHTML = '<p class="empty-state">No recent downloads</p>';
    clearBtn.style.display = 'none';
    clearAllBtn.style.display = 'none';
    return;
  }
  clearAllBtn.style.display = 'block';

  const hasFinished = items.some(i => i.status === 'done' || i.status === 'error');
  clearBtn.style.display = hasFinished ? 'block' : 'none';

  container.innerHTML = items.slice().reverse().map(item => {
    // icon/label/source come from fixed maps (with an untrusted status
    // fallback); name and error are uploader-controlled. Escape every value
    // interpolated into innerHTML — see escapeHtml above.
    const icon = STATUS_ICONS[item.status] || '';
    const label = escapeHtml(STATUS_LABELS[item.status] || item.status);
    const name = escapeHtml(item.filename || item.url?.substring(0, 40) || 'Unknown');
    const sourceMap = { yt: 'YT', fb: 'FB', ig: 'IG', web: 'WEB' };
    const source = sourceMap[item.source] || 'IG';
    const statusClass = escapeHtml(item.status || '');
    const sourceClass = escapeHtml(item.source || 'ig');

    let progressBar = '';
    if (item.status === 'downloading' && item.progress != null) {
      // Clamp to a numeric 0-100 so it can't break out of the style attribute.
      const pct = Math.max(0, Math.min(100, Number(item.progress) || 0));
      progressBar = `<div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>`;
    }

    let errorMsg = '';
    if (item.status === 'error' && item.error) {
      errorMsg = `<div class="queue-error">${escapeHtml(item.error)}</div>`;
    }

    return `
      <div class="queue-item queue-${statusClass}">
        <div class="queue-row">
          <span class="queue-icon">${icon}</span>
          <span class="queue-filename" title="${name}">${name}</span>
          <span class="queue-source source-${sourceClass}">${source}</span>
        </div>
        ${progressBar}
        ${errorMsg}
      </div>
    `;
  }).join('');
}

async function refreshQueue() {
  try {
    const data = await chrome.storage.session.get('downloadQueue');
    renderQueue(data.downloadQueue || []);
  } catch (e) {
    // Extension context might be invalid
  }
}

// Poll every 2 seconds
refreshQueue();
const pollInterval = setInterval(refreshQueue, 2000);
window.addEventListener('unload', () => clearInterval(pollInterval));

// Clear button
document.getElementById('clear-btn').addEventListener('click', async () => {
  const data = await chrome.storage.session.get('downloadQueue');
  const queue = (data.downloadQueue || []).filter(q => q.status === 'downloading' || q.status === 'pending');
  await chrome.storage.session.set({ downloadQueue: queue });
  refreshQueue();
});

// Clear all: also rows stuck mid-way (e.g. the service worker was restarted
// and lost its polling state). The SW stops running grabs and polls too.
document.getElementById('clear-all-btn').addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ action: 'clearAllJobs' });
  } catch { /* SW unavailable — clear the list ourselves below */ }
  await chrome.storage.session.set({ downloadQueue: [] });
  refreshQueue();
});

// ─── URL paste download ──────────────────────────────────────

const SUPPORTED_DOMAINS = {
  fb: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.watch'],
  yt: ['youtube.com', 'www.youtube.com', 'youtu.be', 'm.youtube.com'],
};

function detectSource(url) {
  try {
    const host = new URL(url).hostname;
    for (const [src, domains] of Object.entries(SUPPORTED_DOMAINS)) {
      if (domains.some(d => host === d || host.endsWith('.' + d))) return src;
    }
  } catch { /* invalid URL */ }
  return null;
}

document.getElementById('dl-btn').addEventListener('click', () => startDownload());
document.getElementById('url-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startDownload();
});
document.getElementById('filename-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startDownload();
});

async function startDownload() {
  const input = document.getElementById('url-input');
  const filenameField = document.getElementById('filename-input');
  const errorEl = document.getElementById('form-error');
  const dlBtn = document.getElementById('dl-btn');
  const rawUrl = input.value.trim();

  errorEl.style.display = 'none';

  if (!rawUrl) return;

  const source = detectSource(rawUrl);
  if (!source) {
    return startPageGrab(rawUrl);
  }

  const format = document.getElementById('format-select').value;
  const filenameHint = filenameField.value.trim() || null;
  const queueId = `popup-${Date.now()}`;
  const subfolder = source === 'fb' ? 'fb' : 'yt';

  await chrome.runtime.sendMessage({
    action: 'queueUpdate',
    item: { id: queueId, url: rawUrl, filename: filenameHint, status: 'pending', source, progress: 0 },
  });

  dlBtn.disabled = true;
  dlBtn.textContent = 'Sending…';

  try {
    const resp = await chrome.runtime.sendMessage({
      action: 'downloadViaBackend',
      pageUrl: rawUrl,
      format,
      filenameHint,
      subfolder,
      queueId,
      useLogin: document.getElementById('use-login').checked,
    });

    if (resp && !resp.success) {
      errorEl.textContent = resp.error || 'Download failed';
      errorEl.style.display = 'block';
    } else {
      input.value = '';
      filenameField.value = '';
    }
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.style.display = 'block';
  } finally {
    dlBtn.disabled = false;
    dlBtn.textContent = 'Download';
    refreshQueue();
  }
}

// Any other http(s) URL → open it in a background tab, collect every
// photo/video on the page and download them (service worker: grabPage).
async function startPageGrab(rawUrl) {
  const input = document.getElementById('url-input');
  const errorEl = document.getElementById('form-error');
  const dlBtn = document.getElementById('dl-btn');
  const showError = (msg) => { errorEl.textContent = msg; errorEl.style.display = 'block'; };

  let u;
  try { u = new URL(rawUrl); } catch { return showError('Invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return showError('Only http(s) URLs are supported');

  // Must be the first await: permissions.request needs the click's user gesture.
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: [`${u.origin}/*`] });
  } catch (err) {
    return showError(err.message);
  }
  if (!granted) return showError(`Access to ${u.hostname} was not allowed`);

  const queueId = `page-${Date.now()}`;
  await chrome.runtime.sendMessage({
    action: 'queueUpdate',
    item: { id: queueId, url: rawUrl, filename: u.hostname, status: 'pending', source: 'web', progress: 0 },
  });
  input.value = '';
  dlBtn.disabled = true;
  dlBtn.textContent = 'Grabbing…';
  try {
    const maxPages = parseInt(document.getElementById('pages-select').value, 10) || 1;
    const useLogin = document.getElementById('use-login').checked;
    const videosOnly = document.getElementById('videos-only').checked;
    const resp = await chrome.runtime.sendMessage({ action: 'grabPage', pageUrl: rawUrl, queueId, maxPages, useLogin, videosOnly });
    if (resp && !resp.success) showError(resp.error || 'Grab failed');
  } catch (err) {
    showError(err.message);
  } finally {
    dlBtn.disabled = false;
    dlBtn.textContent = 'Download';
    refreshQueue();
  }
}

// ─── Audio Capture (OBS) ─────────────────────────────────────

const recBtn = document.getElementById('record-btn');
const recDot = document.getElementById('record-status-dot');
const recLabel = document.getElementById('record-status-label');
const recTimer = document.getElementById('record-timer');
const recError = document.getElementById('record-error');
const recLast = document.getElementById('record-last');

let recTimerInterval = null;
let recStartedAt = null;

function formatElapsed(secondsFloat) {
  const s = Math.floor(secondsFloat);
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function setRecUi(active) {
  if (active) {
    recDot.className = 'record-dot record-dot-active';
    recLabel.textContent = 'Recording';
    recBtn.textContent = '■ Stop';
    recBtn.classList.add('recording');
  } else {
    recDot.className = 'record-dot record-dot-idle';
    recLabel.textContent = 'Idle';
    recTimer.textContent = '';
    recBtn.textContent = '● REC';
    recBtn.classList.remove('recording');
  }
}

function startTimer() {
  if (recTimerInterval) clearInterval(recTimerInterval);
  recTimerInterval = setInterval(() => {
    if (!recStartedAt) return;
    const elapsed = (Date.now() / 1000) - recStartedAt;
    recTimer.textContent = formatElapsed(elapsed);
  }, 500);
}

function stopTimer() {
  if (recTimerInterval) {
    clearInterval(recTimerInterval);
    recTimerInterval = null;
  }
  recStartedAt = null;
}

async function refreshRecStatus() {
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'recordStatus' });
    if (resp?.success && resp.active) {
      recStartedAt = resp.started_at;
      setRecUi(true);
      startTimer();
    } else {
      setRecUi(false);
      stopTimer();
    }
  } catch {
    setRecUi(false);
    stopTimer();
  }
}

recBtn.addEventListener('click', async () => {
  recError.style.display = 'none';
  recLast.style.display = 'none';
  recBtn.disabled = true;

  const isRecording = recBtn.classList.contains('recording');
  const action = isRecording ? 'recordStop' : 'recordStart';

  try {
    const resp = await chrome.runtime.sendMessage({ action });
    if (!resp?.success) {
      throw new Error(resp?.error || `${action} failed`);
    }
    if (action === 'recordStart') {
      recStartedAt = resp.started_at;
      setRecUi(true);
      startTimer();
    } else {
      setRecUi(false);
      stopTimer();
      if (resp.filename) {
        recLast.textContent = `✓ Saved: ${resp.filename} (${(resp.size_bytes / 1024).toFixed(1)} KB, ${resp.duration_s?.toFixed(1)}s)`;
        recLast.style.display = 'block';
      }
    }
  } catch (err) {
    recError.textContent = err.message;
    recError.style.display = 'block';
  } finally {
    recBtn.disabled = false;
  }
});

refreshRecStatus();
window.addEventListener('unload', () => stopTimer());

// Options link
document.getElementById('options-link').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
