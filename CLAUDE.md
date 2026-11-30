# Grabbit

## What
Personal Chrome MV3 extension + FastAPI backend for downloading Instagram and YouTube media. Adds a download button to IG posts/reels/profiles and YT watch/Shorts pages; backend wraps yt-dlp; downloads go to `~/Downloads/grabbit/{ig,yt,web}/`. Popup 也可貼任意網址:自動抓整頁(含分頁)照片/影片,串流影片交給 yt-dlp。

## 目前狀態 (2026-11-30)
- 後端 launchd `com.grabbit.backend` → `backend/start.sh` 綁 `127.0.0.1:8002`;API key 在 `~/.config/grabbit/api_key`(600)。
- 擴充功能以「載入未封裝項目」裝在 Chrome 設定檔 Coltrane(Profile 1);改完要在 chrome://extensions 按重新載入。
- 開發在 `main`(`harden/token-burst-2026-05-22` 已於 2026-11-30 併入)。
- 測試:pytest 113 項 + `node --test extension/tests/*.test.js` 16 項全綠。

## Stack
- Languages: JavaScript (extension), Python 3.13 (backend)
- Key deps: FastAPI, uvicorn, yt-dlp + yt-dlp-ejs, pydantic, aiofiles
- Entry: `extension/manifest.json`, `backend/app/main.py`
- 相依版本已鎖定 (`backend/requirements.txt`)；測試相依見 `backend/requirements-dev.txt`

## Run
```bash
# Backend — requirements.txt 已含 yt-dlp[default] + yt-dlp-ejs（鎖版），勿另外安裝
cd backend
/usr/local/bin/python3.13 -m pip install -r requirements.txt

# Export browser cookies for YouTube
/usr/local/bin/python3.13 -m yt_dlp --cookies-from-browser chrome \
  --cookies /tmp/grabbit_cookies.txt --skip-download "https://www.youtube.com"

# API key is now REQUIRED — backend refuses to start without it.
GRABBIT_API_KEY=your-unique-secret-key \
  GRABBIT_COOKIES_FILE=/tmp/grabbit_cookies.txt \
  /usr/local/bin/python3.13 -m uvicorn app.main:app --reload --port 8002

# Extension: chrome://extensions → Developer mode → Load unpacked → extension/
# Then set API URL=http://localhost:8002 and API Key in extension settings
```

## Test
```bash
cd backend
python3.13 -m venv .venv && .venv/bin/pip install -r requirements.txt -r requirements-dev.txt
GRABBIT_API_KEY=test-key-0123456789 .venv/bin/python -m pytest  # gitleaks:allow
```

## Gotchas
- YouTube needs cookies exported via `--cookies-from-browser chrome`; without them signature solving fails
- **`GRABBIT_API_KEY` is mandatory** — backend (`config.py`) rejects unset / placeholder / <16-char keys; `start.sh` can also read it from `~/.config/grabbit/api_key`
- Domain whitelist uses exact / subdomain matching (`config.is_allowed_domain`) — `endswith` was SSRF-bypassable
- `/files/{id}` accepts the API key ONLY via `X-API-Key` header (no `?key=` query param — it leaked into logs)
- CORS is restricted to the extension's page origins (`GRABBIT_CORS_ORIGINS`), never `*`
- Duplicate detection back-fills from Chrome download history on first batch run
- IG carousel posts download all slides at once; download button shows green ✓ when already grabbed but still allows re-download
- yt-dlp must be ≥ 2026.2.21 to handle current YT signature changes (`requirements.txt` pins 2026.3.17)
- Node.js required on backend host for YouTube signature solving
- 後端 staging = `~/Downloads/grabbit/audio/`;擴充功能存好自己那份(chrome.downloads `complete`)後 `DELETE /files/{id}` 清 staging。launchd 後端受 TCC 限制,刪不了別的 app 建的檔(OBS 錄音)→ 409 保留,屬正常
- `/api/download` 預設接受任意公開網域(`allow_public_domains`),SSRF 防線是 `config.is_public_host`(DNS 解析全為 global IP 才放行)
- Popup「用我的登入抓影片」(預設關):`chrome.cookies.getAll({url})` 只取該網址的 cookie 隨 `/api/download` 送出 → 後端寫 0600 暫存 Netscape 檔、跑完即刪;cookie 不入 queue/poll state、不入 log,422 不回顯 input(`main.py` handler)
- IG 私有 API 會無預警 404(2026-11 起 web_profile_info、feed/user 皆是),單篇 `media/info` 仍可用;批次以它為主幹,勿換端點硬試
- **Kansas 不希望 Claude 經手他下載的內容**:不要網址、不讀下載 log/檔案,驗證用自建 fixture
- Port 是 **8002**(8001 被 Analogue design-tool API 占用,2026-11-29 改)
- Popup 貼非 FB/YT 網址 → 擴充功能自己開背景分頁抓 `<img>/<video>/og:*`(`collectPageMedia`),不經後端;每個網域第一次要授權(optional_host_permissions)。串流(blob/HLS/DASH)與內嵌播放器 → 交後端 yt-dlp;DRM 內容無解。helper 測試:`node --test extension/tests/web-media.test.js`

## 最近變更
- 2026-11-30(三):IG「Grabbit All」— web_profile_info / feed API 皆 404 → 改由格狀牆逐篇 media/info(捲動一屏、3–7 s/篇、每 12–20 篇歇 30–60 s、429/403 即停);feed 404 記 24 h(`igFeedDeadAt`)。
- 2026-11-30(二):影片深層偵測(resource timing / JSON-LD / inline script / Shadow DOM / iframe)、「用我的登入抓影片」cookie 轉交(預設關)、「只抓影片」選項、popup「Clear all」(清卡住項目 + 停止進行中的抓取)。
- 2026-11-30:貼任意網址抓整頁照片/影片(含分頁爬取、被擋即停)、串流/內嵌影片交 yt-dlp(後端改收任意公開網域 + 內網 IP 阻擋)、下載完成自動清 staging、修 `/files` HEAD 405(6/10 起所有後端下載都壞)、IG 批次改人類節奏且 429 即停、port 8001→8002。
  完整內容見 `HISTORY.md`。
