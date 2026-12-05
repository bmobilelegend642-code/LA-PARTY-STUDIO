#!/bin/bash
set -e
echo "=== LA'PARTY SERVER-MODE build ==="
npm install
mkdir -p public data/files
if [ -f "../frontend/index.html" ]; then cp ../frontend/index.html public/index.html; echo "Copy frontend -> public"; fi
if ! command -v yt-dlp >/dev/null 2>&1; then curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod +x /usr/local/bin/yt-dlp || true; fi
apt-get update && apt-get install -y ffmpeg || true
which ffmpeg; ffmpeg -version | head -n 1 || true
yt-dlp --version || true
ls -lh public/
