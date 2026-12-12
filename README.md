# LA'PARTY STUDIO — Roblox Audio Uploader Pro v2

Upload audio ke Roblox Creator Hub (akun pribadi atau Komunitas/Group) dari file, YouTube, atau SoundCloud.
Hasil selalu **OGG Vorbis**, lagu panjang otomatis dipotong jadi beberapa part (< 7 menit & < 20 MB per part).

## Struktur
- `backend/server.js` — server Express: download (yt-dlp), konversi (ffmpeg), upload Roblox, pantau moderasi
- `frontend/index.html` — tampilan web (disajikan server sebagai `/`)
- `Dockerfile` — ffmpeg + yt-dlp + Node 20

## Deploy di Render
1. New → **Web Service** → pilih repo ini → **Runtime: Docker** (Root Directory dikosongkan).
2. Selesai. Setiap push ke GitHub = build ulang otomatis (yt-dlp ikut versi terbaru).

## Mode server (jalan di latar belakang)
Di editor, saklar **"Proses di server"** aktif secara default: file dikirim sekali, lalu konversi, upload ke Roblox, dan pantau moderasi dikerjakan server. HP boleh ditinggal / pindah tab. Riwayat tersimpan di browser dan disinkronkan dengan server saat halaman dibuka.
Matikan saklar untuk konversi di browser (harus ditunggu di layar).

Catatan:
- API key dititipkan di server **hanya selama job berjalan** (sampai upload selesai dan moderasi final / maks 72 jam), lalu dihapus otomatis.
- Server gratis Render tidur kalau sepi. Selama ada job berjalan, server memanggil dirinya sendiri tiap 9 menit supaya tetap bangun (memakai jatah 750 jam/bulan).
- Tanpa Render Disk, job hilang kalau server restart/redeploy (file mentah & hasil konversi ikut hilang). Hasil yang sudah terupload ke Roblox aman. Mau tahan restart: tambahkan Disk dan mount di `/data`.
- Batas kirim file ke server: 200 MB. Batas Roblox: 7 menit & 20 MB per audio.

## YouTube kena "Sign in to confirm you're not a bot"
Server cloud sering diblokir YouTube. Solusi: Render → Environment → **Secret Files** → buat file `cookies.txt` (export dari browser, pakai akun cadangan). **Jangan** commit `cookies.txt` ke GitHub. SoundCloud dan upload file tidak butuh ini.

## Variabel opsional (Environment)
`DATA_DIR` (default `/data`), `MAX_AUDIO_SECONDS` (default 3600), `MAX_ACTIVE_JOBS` (default 8), `KEEPALIVE_URL` (default diambil dari `RENDER_EXTERNAL_URL`), `YTDLP_AUTO_UPDATE=0` untuk mematikan update yt-dlp saat start.

## Cek moderasi
Status Reviewing → Disetujui/Ditolak diperbarui otomatis oleh server (dan tombol **Cek Moderasi** untuk memaksa cek sekarang).
