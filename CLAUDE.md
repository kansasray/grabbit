# Grabbit

## What
Personal Chrome MV3 extension + FastAPI backend for downloading Instagram and YouTube media. Adds a download button to IG posts/reels/profiles and YT watch/Shorts pages; backend wraps yt-dlp; downloads go to `~/Downloads/grabbit/{ig,yt}/`.

## 目前狀態 (2026-05-22)
- 後端 + 擴充功能皆運作中；後端經 launchd / `backend/start.sh` 綁 `127.0.0.1:8001`。
- 資安健檢已完成 (`security/findings/findings-grabbit.md`)：P0×0、P1×2、P2×5、bug×3。
- 分支 `harden/token-burst-2026-05-22` 已修完全部 P1/P2 + 列出的 correctness bug，
  並補上 pytest 測試 (71 項) 與 GitHub Actions CI。

## Stack
- Languages: JavaScript (extension), Python 3.13 (backend)
- Key deps: FastAPI, uvicorn, yt-dlp + yt-dlp-ejs, pydantic, aiofiles
- Entry: `extension/manifest.json`, `backend/app/main.py`
- 相依版本已鎖定 (`backend/requirements.txt`)；測試相依見 `backend/requirements-dev.txt`

## Run
```bash
# Backend
cd backend
/usr/local/bin/python3.13 -m pip install -r requirements.txt
/usr/local/bin/python3.13 -m pip install "yt-dlp[default]" yt-dlp-ejs

# Export browser cookies for YouTube
/usr/local/bin/python3.13 -m yt_dlp --cookies-from-browser chrome \
  --cookies /tmp/grabbit_cookies.txt --skip-download "https://www.youtube.com"

# API key is now REQUIRED — backend refuses to start without it.
GRABBIT_API_KEY=your-unique-secret-key \
  GRABBIT_COOKIES_FILE=/tmp/grabbit_cookies.txt \
  /usr/local/bin/python3.13 -m uvicorn app.main:app --reload --port 8001

# Extension: chrome://extensions → Developer mode → Load unpacked → extension/
# Then set API URL=http://localhost:8001 and API Key in extension settings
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

## 最近變更
- 2026-05-22 (`harden/token-burst-2026-05-22`)：
  - P1：移除後端預設 API key、改為必填並驗證；`start.sh` 未設 key 即 `exit 1`。
  - P1：網域白名單改用 `is_allowed_domain` 精確 / 子網域比對，修掉 SSRF 尾綴繞過。
  - P2：`/files` 只收 `X-API-Key` header；擴充改用 header fetch + data URL 下載。
  - P2：CORS 收斂為實際頁面 origin；OBS / yt-dlp 錯誤改回通用訊息 (`app/errors.py`)。
  - P2：`requirements.txt` 鎖版、yt-dlp 提到 2026.3.17。
  - Bug：`TaskManager` 改用 `threading.Lock` + 快照迭代修競態；`outtmpl` 加 `restrictfilenames`；
    semaphore 改讀 `max_concurrent_downloads`；移除死設定 `obs_record_output_path`。
  - 擴充 popup / IG profile injector 的 `innerHTML` 注入加 HTML 轉義 (DOM XSS)。
  - 新增 `backend/tests/` (71 項 pytest) 與 `.github/workflows/ci.yml`、`.pre-commit-config.yaml`。
