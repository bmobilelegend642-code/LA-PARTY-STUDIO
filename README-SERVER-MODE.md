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

## Login dan akses Discord
Login Discord nonaktif secara default; aplikasi tetap bisa dipakai tanpa login.
Untuk mengaktifkannya nanti, isi `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, `DISCORD_GUILD_ID`, dan `DISCORD_SESSION_SECRET`, lalu set `DISCORD_AUTH_ENABLED=true`.
Saat `DISCORD_AUTH_ENABLED=true`, semua endpoint `/api` kecuali `/api/health` dan `/api/auth/*` memerlukan sesi Discord.
Login hanya mengizinkan akun yang menjadi anggota guild pada `DISCORD_GUILD_ID`.
Selama Discord nonaktif, API dapat diakses publik. Jangan gunakan mode ini untuk data atau job yang perlu dibatasi.
Tidak perlu menambahkan bot ke server; OAuth memakai scope `identify` dan `guilds`.

1. Buat aplikasi di Discord Developer Portal, buka OAuth2, lalu tambahkan redirect URL persis:
   `https://la-party-studio.onrender.com/auth/discord/callback`
2. Tambahkan environment variables ini di Render:
   - `DISCORD_CLIENT_ID` dan `DISCORD_CLIENT_SECRET` dari aplikasi Discord
   - `DISCORD_REDIRECT_URI=https://la-party-studio.onrender.com/auth/discord/callback`
   - `DISCORD_GUILD_ID` berupa ID server Discord yang diizinkan
   - `DISCORD_SESSION_SECRET` berupa secret acak minimal 32 karakter
   Jangan set `DISCORD_AUTH_ENABLED=true` sampai login Discord siap digunakan.
3. Generate session secret secara lokal dengan:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   Simpan secret di Render Environment saja; jangan kirim lewat chat atau commit ke repo.
4. Saat ingin mengaktifkan login, set `DISCORD_AUTH_ENABLED=true` di Render, deploy ulang, lalu pilih **Lanjutkan dengan Discord**.

Setiap anggota guild yang diizinkan dapat melihat/mengelola semua job dan dapat memakai
`ROBLOX_API_KEY` server jika key itu dikonfigurasi. Batasi anggota guild dengan tepat.
Login Discord hanya mengatur akses ke aplikasi; upload ke Roblox tetap memerlukan
Roblox API key dan owner ID yang valid.

Frontend disajikan dari backend dengan origin yang sama. Jika frontend dipisah ke domain
lain, tambahkan origin frontend ke `FRONTEND_ORIGINS` (pisahkan beberapa origin dengan koma);
request dari origin lain yang tidak terdaftar akan ditolak.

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
1. Tempel tautan YouTube/SoundCloud atau pilih file audio/video. Judul diisi otomatis bila metadata tersedia.
2. Atur opsi di bagian Studio Audio yang dapat dibuka/tutup. Default Speed 2.30x dan Amplify -4 dB; Normalize nonaktif agar Amplify diterapkan.
3. Klik "Konversi"
4. Tutup tab / home. Server kerjakan di background.
5. Buka lagi web kapan saja -> panel "Riwayat Konversi" akan polling /api/jobs
   dan nunjukin progress, Asset ID, moderasi APPROVED/REJECTED, tombol download OGG.

## Upload audio/video milik sendiri atau yang berizin
Tab **File** menerima file audio dan video umum (MP4, MOV, WebM, MKV).
Untuk video, server mengekstrak audionya lalu menjalankan konversi yang sama.
Jika sumbernya video YouTube milikmu, unduh melalui YouTube Studio terlebih dahulu,
lalu unggah file tersebut ke web. Web tidak mengambil audio dari URL YouTube yang
terhalang format, login, atau perlindungan platform.

File sumber, hasil konversi, dan salinan cookie sementara dihapus 90 menit setelah
job selesai atau gagal. Riwayat job, URL/nama sumber, status, dan Asset ID tetap ada
sampai job dihapus dari web. Job file yang medianya sudah kedaluwarsa perlu diunggah
ulang untuk diproses kembali. Pada Render Free, filesystem tetap dapat hilang saat
restart/deploy; gunakan Render Disk jika riwayat perlu bertahan.

## API baru
POST /api/jobs (multipart file ATAU json url + setting)
GET  /api/jobs
GET  /api/jobs/:id
GET  /api/jobs/:id/download?part=1
POST /api/jobs/:id/retry
DELETE /api/jobs/:id
GET  /api/media-title?url=... (judul YouTube/SoundCloud tanpa mengunduh media)
GET  /api/health (mode: server, ffmpeg, yt-dlp, serverHasKey)
GET  /api/auth/me
POST /api/auth/logout
GET  /auth/discord (mulai OAuth)
Legacy /api/download, /api/upload, /api/operation/:id, /api/asset/:id tetap ada.
