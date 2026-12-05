# LA'PARTY STUDIO v4 - SERVER MODE (HP BOLEH DITINGGAL)

## Kenapa versi lama berhenti kalau home / pindah tab?
Versi lama: konversi OGG (OfflineAudioContext + WASM), upload, polling moderasi
SEMUA jalan di browser HP. Begitu tab di-background, Android/iOS throttle timer,
matiin AudioContext, dan kalau RAM mepet tab di-kill. Jadi berhenti total.

Versi baru: browser CUMA kirim tugas (URL/file + setting) ke POST /api/jobs.
Server yang: download yt-dlp -> ffprobe -> ffmpeg convert/split -> upload Roblox
-> poll operation -> poll moderasi. Kamu tutup tab / home / matiin HP pun server tetap jalan.

## Deploy
Root Directory: backend
Build: bash render-build.sh
Start: node server.js
Wajib ada ffmpeg (sudah di render-build.sh + Dockerfile).

## Biar server tidak tidur (Render Free tidur setelah 15 menit tanpa request)
1. Buka cron-job.org / UptimeRobot (gratis)
2. Buat monitor ping https://la-party-studio.onrender.com/api/health tiap 5 menit
3. Atau upgrade Render ke Starter (tidak tidur, disk tidak ke-reset)

Catatan: Render Free filesystem ephemeral. Kalau Render restart/deploy, job yang
belum selesai bisa hilang. Untuk produksi, pakai Render Disk atau simpan job di DB.

## Biar upload jalan walau HP ditinggal (API key harus di server)
Opsi A - Env di Render (disarankan):
  ROBLOX_API_KEY=...
  ROBLOX_OWNER_TYPE=user / group
  ROBLOX_OWNER_ID=...
  AUTO_UPLOAD=true (tidak dipakai langsung, job default autoUpload=true)
Opsi B - Kirim key sekali per job dari modal API Config. Server simpan key itu
hanya untuk job tersebut (tidak ditampilkan lagi di GET /api/jobs).

## Alur
1. Buka web, preview lagu di Editor (waveform hanya preview, bukan konversi)
2. Klik "Kirim ke Server & Tinggalkan HP"
3. Tutup tab / home. Server kerjakan di background.
4. Buka lagi web kapan saja -> panel "Job di Server" akan polling /api/jobs
   dan nunjukin progress, Asset ID, moderasi APPROVED/REJECTED, tombol download OGG.

## API baru
POST /api/jobs (multipart file ATAU json url + setting)
GET  /api/jobs
GET  /api/jobs/:id
GET  /api/jobs/:id/download?part=1
POST /api/jobs/:id/retry
DELETE /api/jobs/:id
GET  /api/health (mode: server, ffmpeg, yt-dlp, serverHasKey)
Legacy /api/download, /api/upload, /api/operation/:id, /api/asset/:id tetap ada.
