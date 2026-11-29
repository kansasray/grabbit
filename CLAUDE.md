# Grabbit

## What
Personal Chrome MV3 extension + FastAPI backend for downloading Instagram and YouTube media. Adds a download button to IG posts/reels/profiles and YT watch/Shorts pages; backend wraps yt-dlp; downloads go to `~/Downloads/grabbit/{ig,yt,web}/`. Popup 也可貼任意網址:自動抓整頁(含分頁)照片/影片,串流影片交給 yt-dlp。

## 目前狀態 (2026-11-30)
- 後端 launchd `com.grabbit.backend` → `backend/start.sh` 綁 `127.0.0.1:8002`;API key 在 `~/.config/grabbit/api_key`(600)。
- 擴充功能以「載入未封裝項目」裝在 Chrome 設定檔 Coltrane(Profile 1);改完要在 chrome://extensions 按重新載入。
- 分支 `harden/token-burst-2026-05-22`(資安加固 + 本輪新功能)尚未 merge 回 main。
- 測試:pytest 105 項 + `node --test extension/tests/*.test.js` 10 項全綠。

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
- Port 是 **8002**(8001 被 Analogue design-tool API 占用,2026-11-29 改)
- Popup 貼非 FB/YT 網址 → 擴充功能自己開背景分頁抓 `<img>/<video>/og:*`(`collectPageMedia`),不經後端;每個網域第一次要授權(optional_host_permissions)。blob/HLS 串流影片抓不到,只計數。helper 測試:`node --test extension/tests/web-media.test.js`

## 最近變更
- 2026-11-30:貼任意網址抓整頁照片/影片(含分頁爬取、被擋即停)、串流/內嵌影片交 yt-dlp(後端改收任意公開網域 + 內網 IP 阻擋)、下載完成自動清 staging、修 `/files` HEAD 405(6/10 起所有後端下載都壞)、IG 批次改人類節奏且 429 即停、port 8001→8002。
- 2026-06-10:xhigh code review 15 項 findings 全修(CI、串流下載、設定解析、安全)。
- 2026-05-22:資安 P1/P2 全修 + 71 項 pytest + CI。完整內容見 `HISTORY.md`。
