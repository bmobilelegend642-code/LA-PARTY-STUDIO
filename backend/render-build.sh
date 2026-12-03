#!/bin/bash
set -e
echo "=== LA'PARTY build ==="
npm install
mkdir -p public
# Frontend ada di ../frontend (struktur split) -> copy ke public yang diserve server.js
if [ -f "../frontend/index.html" ]; then
  echo "Copy ../frontend/index.html -> public/index.html"
  cp ../frontend/index.html public/index.html
elif [ -f "public/index.html" ]; then
  echo "public/index.html sudah ada, pakai itu"
else
  echo "WARNING: frontend/index.html tidak ditemukan!"
fi
# Install yt-dlp
if ! command -v yt-dlp >/dev/null 2>&1; then
  echo "Install yt-dlp..."
  curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp || curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o ./yt-dlp
  chmod +x /usr/local/bin/yt-dlp 2>/dev/null || chmod +x ./yt-dlp
fi
# ffmpeg (best effort di Render)
apt-get update && apt-get install -y ffmpeg || true
echo "Build selesai. Cek: ls -lh public/"
ls -lh public/
