#!/usr/bin/env bash
set -e

# Pastikan working directory selalu di folder backend/ tempat script berada
cd "$(dirname "$0")"

echo "=== LA'PARTY STUDIO Build ==="
npm install

mkdir -p public bin

# 1. Sinkronisasi seluruh isi ../frontend/ ke public/ (index.html + file logo/aset)
if [ -d "../frontend" ] && [ -n "$(ls -A ../frontend 2>/dev/null)" ]; then
  echo "Sync ../frontend/ -> public/"
  cp -rf ../frontend/* public/
elif [ -f "public/index.html" ]; then
  echo "Folder ../frontend kosong/tidak ada, memakai public/index.html yang ada."
else
  echo "WARNING: frontend/index.html tidak ditemukan!"
fi

# 2. Install atau update yt-dlp
if command -v yt-dlp >/dev/null 2>&1; then
  echo "yt-dlp sudah terpasang, mengecek pembaruan..."
  yt-dlp -U || true
else
  echo "Install yt-dlp..."
  curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o bin/yt-dlp
  chmod +x bin/yt-dlp
  ln -sf bin/yt-dlp ./yt-dlp
fi

# 3. Pastikan ffmpeg tersedia (Docker root maupun Render Native non-root)
if ! command -v ffmpeg >/dev/null 2>&1 && [ ! -x "bin/ffmpeg" ]; then
  echo "Install ffmpeg..."
  if [ "$(id -u)" -eq 0 ] && command -v apt-get >/dev/null 2>&1; then
    apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
  else
    echo "Bukan root, mengunduh static ffmpeg binary ke bin/..."
    curl -fsSL https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz -o /tmp/ffmpeg.tar.xz
    tar -xJf /tmp/ffmpeg.tar.xz -C /tmp
    cp /tmp/ffmpeg-*-amd64-static/ffmpeg bin/ffmpeg
    cp /tmp/ffmpeg-*-amd64-static/ffprobe bin/ffprobe
    chmod +x bin/ffmpeg bin/ffprobe
    rm -rf /tmp/ffmpeg.tar.xz /tmp/ffmpeg-*-amd64-static
  fi
fi

echo "=== Build selesai. Isi public/: ==="
ls -lh public/
