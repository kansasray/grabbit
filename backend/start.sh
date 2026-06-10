#!/bin/zsh
# Grabbit backend startup script (used by launchd)

# launchd uses a minimal PATH; explicitly include Homebrew so yt-dlp finds ffmpeg
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

export GRABBIT_COOKIES_FILE="/tmp/grabbit_cookies.txt"

# API key MUST be provided by the caller / launchd environment, or via the
# user-owned key file below. NO /tmp fallback: /tmp is world-writable, so any
# local process could pre-plant a key it knows before launchd starts us.
if [ -z "${GRABBIT_API_KEY:-}" ]; then
  kf="$HOME/.config/grabbit/api_key"
  if [ -f "$kf" ]; then
    export GRABBIT_API_KEY="$(cat "$kf")"
  fi
fi
if [ -z "${GRABBIT_API_KEY:-}" ]; then
  echo "FATAL: GRABBIT_API_KEY is not set." >&2
  echo "Set it in the environment, or write it to ~/.config/grabbit/api_key (chmod 600)" >&2
  exit 1
fi

for f in "$HOME/.config/grabbit/obs_password" /tmp/grabbit_obs_password.txt; do
  if [ -f "$f" ]; then
    export GRABBIT_OBS_WS_PASSWORD="$(cat "$f")"
    break
  fi
done

cd /Users/kansasray/claude/grabbit/backend

exec /usr/local/bin/python3.13 -m uvicorn app.main:app --host 127.0.0.1 --port 8001
