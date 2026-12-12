'use strict';
/**
 * LA'PARTY STUDIO - Roblox Audio Uploader Pro v2 (backend)
 *  - Serve frontend (folder ./public) + encoder MP3 (/vendor/lame.min.js)
 *  - Download audio YouTube / SoundCloud via yt-dlp (job + polling, tanpa shell)
 *  - Proxy upload ke Roblox Open Cloud (Assets API) + cek status operation
 */
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ───────────────────────── Konfigurasi ─────────────────────────
const PORT = process.env.PORT || 3000;
const ROBLOX_BASE = (process.env.ROBLOX_BASE || 'https://apis.roblox.com').replace(/\/+$/, '');
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';
const MAX_AUDIO_SECONDS = Number(process.env.MAX_AUDIO_SECONDS || 3600); // batas durasi download (detik)
const MAX_ROBLOX_BYTES = 20 * 1024 * 1024; // batas Roblox: 20 MB per audio
const MAX_PARALLEL_DOWNLOADS = Number(process.env.MAX_PARALLEL_DOWNLOADS || 2);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 10 * 60 * 1000);
const JOB_TTL_MS = 20 * 60 * 1000;
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS ||
  'youtube.com,youtu.be,youtube-nocookie.com,soundcloud.com,snd.sc')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const TMP_DIR = path.join(process.env.TMPDIR || os.tmpdir(), 'laparty-audio');
fs.mkdirSync(TMP_DIR, { recursive: true });

const app = express();
app.set('trust proxy', 1); // Render / Railway ada di belakang proxy
app.use(cors({ exposedHeaders: ['X-Audio-Title', 'X-Audio-Duration'] }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Encoder OGG Vorbis (wasm-media-encoders) disajikan dari node_modules supaya tidak tergantung CDN
try {
  const encRoot = path.join(path.dirname(require.resolve('wasm-media-encoders')), '..');
  app.use('/vendor/wmenc', express.static(encRoot, { index: false, dotfiles: 'deny', maxAge: '7d' }));
} catch (e) {
  console.warn('[warn] wasm-media-encoders tidak ditemukan, frontend akan pakai CDN:', e.message);
}

// ───────────────────────── Util ─────────────────────────
const stripAnsi = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const safeUnlink = p => { try { if (p) fs.unlinkSync(p); } catch (_) {} };
const clip = (s, n) => Array.from(String(s || '')).slice(0, n).join('');

function findCookiesFile() {
  const cands = [process.env.COOKIES_FILE, '/etc/secrets/cookies.txt', path.join(__dirname, 'cookies.txt')].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
  return null;
}

// rate limit sederhana (per IP)
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip + '|' + req.path;
    const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) {
      return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi beberapa menit lagi.' });
    }
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k); }, 10 * 60 * 1000).unref();

// ───────────────────────── yt-dlp ─────────────────────────
let ytdlpInfo = null; // { ok, version, jsRuntimes }
function probeYtdlp() {
  if (ytdlpInfo) return Promise.resolve(ytdlpInfo);
  return new Promise(resolve => {
    execFile(YTDLP_BIN, ['--version'], { timeout: 20000 }, (err, stdout) => {
      if (err) return resolve((ytdlpInfo = { ok: false, error: err.code === 'ENOENT' ? 'yt-dlp tidak terpasang di server' : err.message }));
      const version = String(stdout).trim();
      execFile(YTDLP_BIN, ['--help'], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (e2, out2) => {
        resolve((ytdlpInfo = { ok: true, version, jsRuntimes: !e2 && String(out2).includes('--js-runtimes') }));
      });
    });
  });
}

// update yt-dlp saat boot (best effort) supaya selalu ikut perubahan YouTube
let updatePromise = Promise.resolve();
if (process.env.YTDLP_AUTO_UPDATE !== '0') {
  updatePromise = new Promise(resolve => {
    execFile(YTDLP_BIN, ['-U'], { timeout: 90000 }, (err, stdout) => {
      if (!err) console.log('[yt-dlp]', stripAnsi(stdout).trim().split('\n').pop());
      ytdlpInfo = null; // probe ulang setelah update
      resolve();
    });
  });
}

function validateMediaUrl(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch (_) { return { error: 'URL tidak valid.' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: 'URL harus diawali http:// atau https://' };
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.some(a => host === a || host.endsWith('.' + a))) {
    return { error: 'Hanya link YouTube / SoundCloud yang didukung.' };
  }
  return { url: u.toString() };
}

function explainYtdlpError(stderr) {
  const text = stripAnsi(stderr);
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const errLine = [...lines].reverse().find(l => l.startsWith('ERROR:')) || lines[lines.length - 1] || 'yt-dlp gagal';
  if (/confirm your age|age-restricted|age restricted/i.test(text)) {
    return { code: 'AGE', status: 403, error: 'Video dibatasi umur, butuh cookies.txt akun yang sudah login.' };
  }
  if (/Sign in to confirm|not a bot|confirm you.re not/i.test(text)) {
    return { code: 'YT_BOT', status: 403, error: 'YouTube memblokir server (anti-bot). Pasang cookies.txt di server atau pakai Upload File / SoundCloud.' };
  }
  if (/Private video|Video unavailable|has been removed|This video is not available/i.test(text)) {
    return { code: 'UNAVAILABLE', status: 404, error: 'Video tidak tersedia / private / dihapus.' };
  }
  if (/ffmpeg|ffprobe/i.test(text) && /not found|not installed/i.test(text)) {
    return { code: 'FFMPEG', status: 500, error: 'ffmpeg belum terpasang di server.' };
  }
  return { code: 'YTDLP', status: 500, error: clip(errLine.replace(/^ERROR:\s*/, ''), 300) };
}

const jobs = new Map();
let running = 0;

function moveFile(src, dest) {
  try { fs.renameSync(src, dest); }
  catch (_) { fs.copyFileSync(src, dest); safeUnlink(src); }
}

// Unduh audio dengan yt-dlp → { file, title, duration }. Error dilempar dengan pesan yang sudah ramah.
async function downloadMedia(url, id) {
  running++;
  let timer = null, cookieCopy = null;
  try {
    await updatePromise;
    const info = await probeYtdlp();
    if (!info.ok) throw Object.assign(new Error(info.error), { code: 'NO_YTDLP' });

    const args = [
      '--no-playlist', '--no-warnings', '--no-progress', '--no-simulate',
      '--socket-timeout', '30', '--retries', '3',
      '--match-filters', `!is_live & duration<=?${MAX_AUDIO_SECONDS}`,
      '-f', 'bestaudio[ext=m4a]/bestaudio/best',
      '--print', 'after_move:%(filepath)s<<|>>%(duration)s<<|>>%(title)s',
      '-o', path.join(TMP_DIR, `${id}.%(ext)s`)
    ];
    if (info.jsRuntimes) args.push('--js-runtimes', 'node');

    const cookies = findCookiesFile();
    if (cookies) {
      // salin dulu: yt-dlp menulis ulang file cookies, sedangkan /etc/secrets itu read-only
      cookieCopy = path.join(TMP_DIR, `${id}.cookies.txt`);
      fs.copyFileSync(cookies, cookieCopy);
      args.push('--cookies', cookieCopy);
    }
    args.push('--', url);

    let stdout = '', stderr = '';
    await new Promise((resolve, reject) => {
      const child = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} reject(Object.assign(new Error('Download terlalu lama (timeout).'), { code: 'TIMEOUT' })); }, DOWNLOAD_TIMEOUT_MS);
      child.stdout.on('data', d => { stdout += d; if (stdout.length > 200000) stdout = stdout.slice(-100000); });
      child.stderr.on('data', d => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(Object.assign(new Error('yt-dlp exit ' + code), { stderr })));
    });

    const printed = stdout.split('\n').map(l => l.trim()).filter(l => l.includes('<<|>>')).pop() || '';
    const [, dur, ...titleParts] = printed.split('<<|>>');
    const files = fs.readdirSync(TMP_DIR).filter(f => f.startsWith(id + '.') && !/\.(part|ytdl|temp|cookies\.txt)$/i.test(f));
    if (!files.length) {
      throw Object.assign(new Error('File audio tidak dihasilkan'), { tooLong: true, stderr });
    }
    return {
      file: path.join(TMP_DIR, files[0]),
      title: (titleParts.join('<<|>>') || '').trim(),
      duration: dur && dur !== 'NA' ? Number(dur) : null
    };
  } catch (err) {
    for (const f of fs.readdirSync(TMP_DIR)) if (f.startsWith(id + '.')) safeUnlink(path.join(TMP_DIR, f));
    if (err.code === 'TIMEOUT' || err.code === 'NO_YTDLP') throw err;
    if (err.tooLong) {
      throw Object.assign(new Error(`Video tidak bisa diambil (live stream atau durasi > ${Math.round(MAX_AUDIO_SECONDS / 60)} menit).`), { code: 'TOO_LONG' });
    }
    const x = explainYtdlpError(err.stderr || err.message);
    throw Object.assign(new Error(x.error), { code: x.code });
  } finally {
    clearTimeout(timer);
    safeUnlink(cookieCopy);
    running--;
  }
}

function startDownloadJob(url, ip) {
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, ip, status: 'running', createdAt: Date.now(), title: '', duration: null, file: null, error: null, code: null };
  jobs.set(id, job);
  downloadMedia(url, id).then(r => {
    job.file = r.file; job.title = r.title; job.duration = r.duration; job.status = 'done';
  }, err => {
    job.status = 'error'; job.error = err.message; job.code = err.code || 'YTDLP';
    console.error('[download]', job.code, job.error);
  });
  return job;
}

// bersihkan job & file lama
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      safeUnlink(job.file);
      jobs.delete(id);
    }
  }
}, 60 * 1000).unref();

// ───────────────────────── Routes: health ─────────────────────────
app.get('/api/health', async (req, res) => {
  const y = await probeYtdlp();
  res.json({
    ok: true,
    status: 'online',
    message: "Backend LA'PARTY STUDIO aktif!",
    ytdlp: y.ok ? y.version : false,
    cookies: !!findCookiesFile(),
    background: true,
    jobs: bgJobs.size
  });
});

// ───────────────────────── Routes: download audio ─────────────────────────
app.post('/api/download', rateLimit(30, 10 * 60 * 1000), (req, res) => {
  const v = validateMediaUrl(req.body && req.body.url);
  if (v.error) return res.status(400).json({ error: v.error });
  if (running >= MAX_PARALLEL_DOWNLOADS) {
    return res.status(429).json({ error: 'Server lagi memproses download lain. Coba lagi sebentar.' });
  }
  const job = startDownloadJob(v.url, req.ip);
  res.status(202).json({ jobId: job.id });
});

app.get('/api/download/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan / sudah kedaluwarsa.' });
  res.json({
    status: job.status,
    title: job.title,
    duration: job.duration,
    error: job.error,
    code: job.code
  });
});

const MIME = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.webm': 'audio/webm', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac' };

app.get('/api/download/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.file || !fs.existsSync(job.file)) {
    return res.status(404).json({ error: 'File tidak tersedia.' });
  }
  const ext = path.extname(job.file).toLowerCase();
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('X-Audio-Title', encodeURIComponent(job.title || ''));
  res.setHeader('X-Audio-Duration', String(job.duration == null ? '' : job.duration));
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(job.file, { dotfiles: 'allow' }, err => {
    // file dibiarkan sampai TTL: bisa dipakai ulang oleh job latar belakang (sourceDownloadId)
    if (err && !res.headersSent) res.status(500).json({ error: 'Gagal mengirim file.' });
  });
});

// ───────────────────────── Routes: Roblox ─────────────────────────
const upload = multer({ dest: TMP_DIR, limits: { fileSize: 30 * 1024 * 1024, files: 1 } });

function explainRobloxError(status, data) {
  const raw = data && (data.message || data.error || (Array.isArray(data.errors) && data.errors[0] && data.errors[0].message));
  const msg = typeof raw === 'string' ? raw : (raw ? JSON.stringify(raw) : '');
  if (status === 401 || status === 403) {
    return `Ditolak Roblox (${status}). Cek API key: izin Assets (Read + Write), IP 0.0.0.0/0, dan pemilik key harus sama dengan User/Komunitas ID yang dipilih.${msg ? ' Detail: ' + clip(msg, 200) : ''}`;
  }
  if (status === 429) return 'Kena rate limit Roblox. Tunggu sebentar lalu coba lagi.';
  return clip(msg || ('Roblox menolak upload (HTTP ' + status + ')'), 400);
}

const contentTypeFor = name => ({ '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac' }[path.extname(name || '').toLowerCase()] || 'audio/mpeg');

const robloxErr = (status, data) => Object.assign(new Error(explainRobloxError(status, data)), {
  userMessage: true, httpStatus: status === 429 ? 429 : (status >= 500 ? 502 : status)
});

// Buat asset audio di Roblox → { operationId, assetId|null, moderation|null }
async function robloxCreate({ filePath, filename, name, description, ownerType, ownerId, apiKey }) {
  const size = fs.statSync(filePath).size;
  if (size > MAX_ROBLOX_BYTES) {
    throw Object.assign(new Error(`Ukuran file ${(size / 1048576).toFixed(1)} MB, melebihi batas Roblox 20 MB.`), { userMessage: true, httpStatus: 413 });
  }
  const displayName = clip(String(name || '').trim(), 50) || 'Untitled';
  const form = new FormData();
  form.append('request', JSON.stringify({
    assetType: 'Audio',
    displayName,
    description: clip(String(description || '').trim(), 1000),
    creationContext: { creator: ownerType === 'group' ? { groupId: String(ownerId) } : { userId: String(ownerId) } }
  }), { contentType: 'application/json' });
  form.append('fileContent', fs.createReadStream(filePath), { filename, contentType: contentTypeFor(filename), knownLength: size });

  const r = await axios.post(`${ROBLOX_BASE}/assets/v1/assets`, form, {
    headers: { 'x-api-key': apiKey, ...form.getHeaders() },
    maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 120000, validateStatus: () => true
  });
  if (r.status >= 400) { console.error('[roblox] create', r.status, JSON.stringify(r.data).slice(0, 300)); throw robloxErr(r.status, r.data); }
  const d = r.data || {};
  const resp = d.done && d.response ? d.response : null;
  return {
    // PENTING: operationId BUKAN asset ID. Asset ID baru ada setelah operation selesai.
    operationId: d.operationId || String(d.path || '').split('/').pop() || null,
    assetId: resp && resp.assetId ? String(resp.assetId) : null,
    moderation: resp && resp.moderationResult && resp.moderationResult.moderationState
      ? String(resp.moderationResult.moderationState).replace(/^MODERATION_STATE_/, '') : null
  };
}

async function robloxOperation(opId, apiKey) {
  const r = await axios.get(`${ROBLOX_BASE}/assets/v1/operations/${encodeURIComponent(opId)}`, {
    headers: { 'x-api-key': apiKey }, timeout: 30000, validateStatus: () => true
  });
  if (r.status >= 400) throw robloxErr(r.status, r.data);
  const d = r.data || {}, resp = d.response || null;
  return {
    done: !!d.done,
    assetId: resp && resp.assetId ? String(resp.assetId) : null,
    moderation: resp && resp.moderationResult && resp.moderationResult.moderationState
      ? String(resp.moderationResult.moderationState).replace(/^MODERATION_STATE_/, '') : null,
    error: d.error ? clip(d.error.message || JSON.stringify(d.error), 400) : null
  };
}

// Status moderasi asset (Roblox Get Asset) → string | null
async function robloxAsset(assetId, apiKey) {
  const url = `${ROBLOX_BASE}/assets/v1/assets/${assetId}`;
  const get = params => axios.get(url, { headers: { 'x-api-key': apiKey }, params, timeout: 30000, validateStatus: () => true });
  let r = await get({ readMask: 'moderationResult' });
  if (r.status >= 400 || !(r.data && r.data.moderationResult)) {
    const r2 = await get(undefined); // coba tanpa readMask
    if (r2.status < 400) r = r2;
  }
  if (r.status >= 400) throw robloxErr(r.status, r.data);
  const m = r.data && r.data.moderationResult && r.data.moderationResult.moderationState;
  return m ? String(m).replace(/^MODERATION_STATE_/, '') : null;
}

const sendErr = (res, e, fallback = 502) => res.status(e.httpStatus || fallback).json({ error: e.message || 'Gagal menghubungi Roblox' });

app.post('/api/upload', upload.single('file'), async (req, res) => {
  const file = req.file;
  try {
    const apiKey = String(req.headers['x-api-key'] || (req.body && req.body.apiKey) || '').trim();
    const ownerType = String((req.body && req.body.ownerType) || 'user');
    const ownerId = String((req.body && req.body.ownerId) || '').trim();

    if (!file) return res.status(400).json({ error: 'File audio tidak ada.' });
    if (!apiKey) return res.status(400).json({ error: 'API key kosong.' });
    if (!['user', 'group'].includes(ownerType)) return res.status(400).json({ error: 'Tipe pemilik harus user atau group.' });
    if (!/^\d{1,20}$/.test(ownerId)) return res.status(400).json({ error: ownerType === 'group' ? 'ID Komunitas/Group harus angka.' : 'User ID harus angka.' });

    const filename = clip((file.originalname || 'audio.mp3').replace(/[^\w.\- ()\[\]]+/g, '_'), 80) || 'audio.mp3';
    const r = await robloxCreate({
      filePath: file.path, filename, name: req.body && req.body.name, description: req.body && req.body.description,
      ownerType, ownerId, apiKey
    });
    res.json({ success: true, operationId: r.operationId, assetId: r.assetId });
  } catch (err) {
    console.error('[upload]', err.message);
    sendErr(res, err, 500);
  } finally {
    if (file) safeUnlink(file.path);
  }
});

app.get('/api/operation/:id', async (req, res) => {
  const apiKey = String(req.headers['x-api-key'] || '').trim();
  if (!apiKey) return res.status(400).json({ error: 'API key kosong.' });
  if (!/^[\w-]{4,100}$/.test(req.params.id)) return res.status(400).json({ error: 'Operation ID tidak valid.' });
  try { res.json(await robloxOperation(req.params.id, apiKey)); } catch (err) { sendErr(res, err); }
});

// Cek ulang status moderasi asset (Roblox Get Asset)
app.get('/api/asset/:id', async (req, res) => {
  const apiKey = String(req.headers['x-api-key'] || '').trim();
  if (!apiKey) return res.status(400).json({ error: 'API key kosong.' });
  if (!/^\d{1,20}$/.test(req.params.id)) return res.status(400).json({ error: 'Asset ID tidak valid.' });
  try {
    const m = await robloxAsset(req.params.id, apiKey);
    res.json({ assetId: req.params.id, moderation: m, note: m ? null : 'Roblox belum mengirim status moderasi untuk asset ini.' });
  } catch (err) { sendErr(res, err); }
});

// ═════════════════════════ Job latar belakang ═════════════════════════
// Konversi (ffmpeg → OGG, dipotong per part) + upload ke Roblox + pantau moderasi,
// semuanya dikerjakan SERVER, jadi HP boleh ditinggal / pindah tab / Home.
const DATA_DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'laparty-data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
fs.mkdirSync(JOBS_DIR, { recursive: true });
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_BIN || 'ffprobe';
const SR = 44100;
const OGG_Q = { 128: 4, 160: 5, 192: 6, 256: 8, 320: 9 }; // skala kualitas Vorbis (±kbps)
const MAX_ACTIVE_JOBS = Number(process.env.MAX_ACTIVE_JOBS || 8);
const MAX_SOURCE_BYTES = 200 * 1024 * 1024;
const MOD_TRACK_MAX_MS = 72 * 3600e3;   // berhenti memantau moderasi setelah 72 jam
const JOB_KEEP_MS = 48 * 3600e3;        // simpan file & status 48 jam setelah selesai
const JOB_STUCK_MS = 7 * 24 * 3600e3;   // job yang menggantung dibuang setelah 7 hari
const DEFAULT_DESC = "Uploaded via LA'PARTY STUDIO Pro v2";

const bgJobs = new Map();
const children = new Map(); // jobId -> proses ffmpeg yang sedang jalan
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jobDir = id => path.join(JOBS_DIR, id);
const isFinalMod = m => /^(approved|rejected)$/i.test(String(m || '').replace(/^MODERATION_STATE_/i, ''));
const rmDir = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} };

function saveJob(job) {
  job.updatedAt = Date.now();
  try {
    const f = path.join(jobDir(job.id), 'job.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(job), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
  } catch (e) { console.error('[job] gagal simpan:', e.message); }
}

function publicJob(job) {
  return {
    id: job.id, createdAt: job.createdAt, updatedAt: job.updatedAt,
    title: job.settings.title, autoUpload: !!job.autoUpload,
    sourceReady: !!job.sourceReady, fetching: !!job.fetching, planned: !!job.planned,
    error: job.error || '', cancelled: !!job.cancelled, dead: !!job.dead, finished: !!job.finishedAt,
    owner: job.owner || null,
    parts: job.parts.map(p => ({
      index: p.index, name: p.name, duration: p.duration, size: p.size || 0, status: p.status,
      assetId: p.assetId || '', moderation: p.moderation || '', error: p.error || '',
      ownerType: p.ownerType || '', ownerId: p.ownerId || '',
      hasFile: !!(p.file && fs.existsSync(p.file)), wantUpload: !!p.wantUpload
    }))
  };
}

function parseSettings(x) {
  x = x && typeof x === 'object' ? x : {};
  const num = (v, d, a, b) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
  return {
    speed: num(x.speed, 1, 0.5, 3),
    amplify: num(x.amplify, 0, -24, 24),
    normalize: !!x.normalize, fadeIn: !!x.fadeIn, fadeOut: !!x.fadeOut, mono: !!x.mono,
    trimStart: num(x.trimStart, 0, 0, 36000),
    partLen: num(x.partLen, 420, 60, 420),
    bitrate: OGG_Q[Number(x.bitrate)] ? Number(x.bitrate) : 192,
    title: clip(String(x.title || '').trim(), 120) || 'Untitled',
    desc: clip(String(x.desc || '').trim(), 1000) || DEFAULT_DESC
  };
}

function parseOwner(type, id) {
  type = String(type || 'user'); id = String(id || '').trim();
  if (!['user', 'group'].includes(type)) return { error: 'Tipe pemilik harus user atau group.' };
  if (!/^\d{1,20}$/.test(id)) return { error: type === 'group' ? 'ID Komunitas/Group harus angka.' : 'User ID harus angka.' };
  return { type, id };
}

function partName(title, i, n) {
  if (n === 1) return clip(title, 50);
  const suffix = ` (${i + 1}/${n})`;
  return clip(title, 50 - suffix.length) + suffix;
}

// ───── ffmpeg / ffprobe
function runFfmpeg(jobId, args, timeoutMs = 20 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (jobId) children.set(jobId, child);
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeoutMs);
    child.stderr.on('data', d => { err += d; if (err.length > 400000) err = err.slice(-200000); });
    child.on('error', e => {
      clearTimeout(timer); if (jobId) children.delete(jobId);
      reject(e.code === 'ENOENT' ? new Error('ffmpeg belum terpasang di server.') : e);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      if (jobId && children.get(jobId) === child) children.delete(jobId);
      if (code === 0) return resolve(err);
      reject(new Error(sig ? 'ffmpeg dihentikan.' : 'ffmpeg gagal: ' + clip(stripAnsi(err).trim().split('\n').slice(-3).join(' | '), 300)));
    });
  });
}

function ffprobeInfo(file) {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE_BIN, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels:format=duration', '-of', 'json', file],
      { timeout: 60000 }, (err, stdout) => {
        if (err) return reject(new Error('File audio tidak bisa dibaca (format tidak didukung atau rusak).'));
        try {
          const j = JSON.parse(stdout), st = (j.streams || [])[0], dur = Number(j.format && j.format.duration);
          if (!st || !Number.isFinite(dur) || dur <= 0) return reject(new Error('File tidak berisi audio yang valid.'));
          resolve({ duration: dur, channels: Number(st.channels) || 2 });
        } catch (_) { reject(new Error('Gagal membaca info audio.')); }
      });
  });
}

// ───── tahap-tahap job
async function prepareSource(job) {
  if (job.source.type === 'url') {
    job.fetching = true; saveJob(job);
    const r = await downloadMedia(job.source.url, 'bg' + job.id);
    const dest = path.join(jobDir(job.id), 'source' + (path.extname(r.file) || '.bin'));
    moveFile(r.file, dest);
    job.source.path = dest;
    job.fetching = false;
  }
  job.sourceReady = true; saveJob(job);
}

async function planJob(job) {
  const info = await ffprobeInfo(job.source.path);
  const s = job.settings;
  job.duration = info.duration; job.channels = info.channels;
  if (s.trimStart >= info.duration - 0.5) throw new Error('"Mulai trim" melebihi durasi audio.');
  const cap = Math.max(30, s.partLen - 3);                  // sisa aman ±3 detik dari batas 7 menit
  const outDur = Math.max(0.5, info.duration - s.trimStart) / s.speed;
  const n = Math.max(1, Math.ceil(outDur / cap - 1e-9));
  if (n > 60) throw new Error('Audio terlalu panjang (lebih dari 60 part).');
  const totalFrames = Math.max(1, Math.round(outDur * SR)), base = Math.floor(totalFrames / n);
  job.parts = Array.from({ length: n }, (_, i) => {
    const f0 = i * base, frames = i === n - 1 ? totalFrames - f0 : base, T = frames / SR;
    return {
      index: i + 1, name: partName(s.title, i, n), duration: T,
      srcOffset: s.trimStart + (f0 / SR) * s.speed, srcLen: T * s.speed,
      status: 'queued', size: 0, file: '', wantUpload: !!job.autoUpload, error: '',
      assetId: '', operationId: '', moderation: '', ownerType: '', ownerId: ''
    };
  });
  job.planned = true; saveJob(job);
}

async function computeGain(job) {
  const s = job.settings;
  if (s.normalize) {
    const out = await runFfmpeg(job.id, ['-hide_banner', '-nostdin', '-ss', s.trimStart.toFixed(3), '-i', job.source.path, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
    const m = /max_volume:\s*(-?[\d.]+)\s*dB/.exec(out);
    const mx = m ? Number(m[1]) : null;
    job.gain = (mx == null || mx < -60) ? 1 : Math.pow(10, (20 * Math.log10(0.95) - mx) / 20); // puncak → 0.95
  } else job.gain = Math.pow(10, s.amplify / 20);
  job.gainReady = true; saveJob(job);
}

async function convertPart(job, p) {
  p.status = 'converting'; p.error = ''; saveJob(job);
  const s = job.settings;
  const out = path.join(jobDir(job.id), `part-${p.index}.ogg`);
  const f = [`aresample=${SR}`];
  if (s.speed !== 1) f.push(`asetrate=${Math.round(SR * s.speed)}`, `aresample=${SR}`); // speed ala "tape" (pitch ikut berubah)
  f.push(`volume=${job.gain.toFixed(6)}`);
  const fl = Math.min(1, p.duration / 2);
  if (s.fadeIn && p.index === 1) f.push(`afade=t=in:st=0:d=${fl.toFixed(3)}`);
  if (s.fadeOut && p.index === job.parts.length) f.push(`afade=t=out:st=${Math.max(0, p.duration - fl).toFixed(3)}:d=${fl.toFixed(3)}`);
  const ch = (s.mono || job.channels === 1) ? 1 : 2;
  try {
    await runFfmpeg(job.id, ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', p.srcOffset.toFixed(3), '-t', p.srcLen.toFixed(3), '-i', job.source.path, '-vn',
      '-af', f.join(','), '-ac', String(ch), '-ar', String(SR), '-t', p.duration.toFixed(3),
      '-c:a', 'libvorbis', '-q:a', String(OGG_Q[s.bitrate] || 6), out]);
    p.file = out; p.size = fs.statSync(out).size; p.status = 'ready';
  } catch (e) {
    if (job.cancelled) return;
    p.status = 'failed'; p.error = e.message;
  }
  saveJob(job);
}

function markDone(p, assetId, moderation) {
  p.status = 'done'; p.assetId = String(assetId); p.error = '';
  if (moderation) p.moderation = moderation;
  p.doneAt = Date.now(); p.modCheckedAt = Date.now();
}

async function finishOperation(job, p) {
  const t0 = Date.now();
  while (Date.now() - t0 < 10 * 60e3) {
    if (job.cancelled) return;
    await sleep(Date.now() - t0 < 8000 ? 1500 : 2500);
    let r;
    try { r = await robloxOperation(p.operationId, job.apiKey); }
    catch (e) {
      if (e.httpStatus === 429) { await sleep(6000); continue; }
      if (e.httpStatus && e.httpStatus < 500) { p.status = 'failed'; p.error = e.message; saveJob(job); return; }
      continue; // gangguan jaringan sesaat
    }
    if (r.error) { p.status = 'failed'; p.error = r.error; saveJob(job); return; }
    if (r.done && r.assetId) { markDone(p, r.assetId, r.moderation); saveJob(job); return; }
    if (r.done) { p.status = 'failed'; p.error = 'Roblox selesai tanpa Asset ID. Cek di Creator Hub.'; saveJob(job); return; }
  }
  p.status = 'failed'; p.error = 'Timeout menunggu Roblox. Tekan Cek untuk memeriksa lagi.'; saveJob(job);
}

async function uploadPart(job, p) {
  p.status = 'uploading'; p.error = ''; p.ownerType = job.owner.type; p.ownerId = job.owner.id; saveJob(job);
  try {
    const r = await robloxCreate({
      filePath: p.file, filename: `part-${p.index}.ogg`, name: p.name, description: job.settings.desc,
      ownerType: job.owner.type, ownerId: job.owner.id, apiKey: job.apiKey
    });
    p.operationId = r.operationId || '';
    if (r.assetId) markDone(p, r.assetId, r.moderation);
    else if (p.operationId) { p.status = 'processing'; saveJob(job); await finishOperation(job, p); }
    else throw new Error('Roblox tidak mengembalikan operation ID.');
  } catch (e) { p.status = 'failed'; p.error = e.message; }
  saveJob(job);
}

const partTerminal = p => p.status === 'failed' ||
  (p.status === 'done' && (isFinalMod(p.moderation) || Date.now() - (p.doneAt || 0) > MOD_TRACK_MAX_MS));

// hapus API key dari job begitu tidak ada pekerjaan tersisa; tandai job selesai untuk dibersihkan nanti
function settle(job) {
  const dead = !!(job.dead || job.cancelled);
  const busy = !dead && (!job.sourceReady || !job.planned || job.parts.some(p =>
    ['queued', 'converting', 'uploading', 'processing'].includes(p.status) ||
    (p.wantUpload && p.status === 'ready') || (p.status === 'done' && !partTerminal(p))));
  const awaiting = !dead && job.parts.some(p => p.status === 'ready' && !p.wantUpload);
  let changed = false;
  if (!busy && job.apiKey) { job.apiKey = ''; changed = true; }
  if (!busy && !awaiting && !job.finishedAt) { job.finishedAt = Date.now(); changed = true; }
  else if ((busy || awaiting) && job.finishedAt) { job.finishedAt = 0; changed = true; }
  if (changed) saveJob(job);
}

function needsWork(job) {
  if (job.cancelled || job.dead) return false;
  if (!job.sourceReady || !job.planned || !job.gainReady) return true;
  return job.parts.some(p => p.status === 'queued' || p.status === 'processing' || (p.wantUpload && p.status === 'ready' && !!job.apiKey));
}

async function runJob(job) {
  try {
    if (!job.sourceReady) await prepareSource(job);
    if (job.cancelled) return;
    if (!job.planned) await planJob(job);
    if (job.cancelled) return;
    if (!job.gainReady) await computeGain(job);
    for (const p of job.parts) { if (job.cancelled) return; if (p.status === 'queued') await convertPart(job, p); }
    for (const p of job.parts) { if (job.cancelled) return; if (p.wantUpload && p.status === 'ready' && job.apiKey) await uploadPart(job, p); }
    for (const p of job.parts) { if (job.cancelled) return; if (p.status === 'processing') await finishOperation(job, p); }
  } catch (e) {
    if (job.cancelled) return;
    console.error('[job]', job.id, e.message);
    job.error = e.message; job.fetching = false;
    if (!job.sourceReady || !job.planned || !job.gainReady) job.dead = true;
    for (const p of job.parts) if (['converting', 'uploading'].includes(p.status)) { p.status = 'failed'; p.error = e.message; }
  } finally {
    saveJob(job); settle(job);
  }
}

let pumping = false;
function kick() {
  if (pumping) return;
  pumping = true;
  (async () => {
    try {
      let guard = 0;
      for (;;) {
        let job = null;
        for (const j of bgJobs.values()) if (needsWork(j)) { job = j; break; }
        if (!job || guard++ > 5000) break;
        await runJob(job);
      }
    } catch (e) { console.error('[pump]', e); }
    finally {
      pumping = false;
      for (const j of bgJobs.values()) if (needsWork(j)) { setImmediate(kick); break; }
    }
  })();
}

// ───── pantau moderasi di latar belakang (tiap 20 dtk; makin jarang seiring waktu)
async function checkJobModeration(job, maxCalls, force) {
  if (!job.apiKey || job.cancelled || job.dead) return 0;
  const now = Date.now(); let calls = 0;
  for (const p of job.parts) {
    if (p.status !== 'done' || !p.assetId || isFinalMod(p.moderation)) continue;
    const age = now - (p.doneAt || job.createdAt);
    if (age > MOD_TRACK_MAX_MS) continue;
    const gap = force ? 5e3 : age < 10 * 60e3 ? 30e3 : age < 3600e3 ? 120e3 : 600e3;
    if (now - (p.modCheckedAt || 0) < gap) continue;
    if (calls >= maxCalls) break;
    calls++;
    try {
      const m = await robloxAsset(p.assetId, job.apiKey);
      p.modCheckedAt = Date.now();
      if (m && m !== p.moderation) p.moderation = m;
    } catch (e) {
      p.modCheckedAt = Date.now();
      if (e.httpStatus === 401 || e.httpStatus === 403) p.error = e.message;
    }
    saveJob(job);
    await sleep(1200); // batas Roblox: 60 request/menit
  }
  settle(job);
  return calls;
}

let modBusy = false;
setInterval(async () => {
  if (modBusy) return;
  modBusy = true;
  try { let budget = 40; for (const job of bgJobs.values()) { if (budget <= 0) break; budget -= await checkJobModeration(job, budget, false); } }
  catch (e) { console.error('[mod]', e.message); }
  finally { modBusy = false; }
}, 20000).unref();

// ───── bersih-bersih + keep-alive
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of bgJobs) {
    if ((job.finishedAt && now - job.finishedAt > JOB_KEEP_MS) || now - job.createdAt > JOB_STUCK_MS) {
      rmDir(jobDir(id)); bgJobs.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

const SELF_URL = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const hasLiveWork = () => { for (const j of bgJobs.values()) if (!j.finishedAt && !j.dead && !j.cancelled && (j.apiKey || needsWork(j))) return true; return false; };
setInterval(() => { // server gratis (Render) tidur kalau sepi; selama ada job berjalan, ping diri sendiri
  if (SELF_URL && hasLiveWork()) axios.get(SELF_URL + '/api/health', { timeout: 20000, validateStatus: () => true }).catch(() => {});
}, 9 * 60 * 1000).unref();

function loadJobs() {
  let n = 0;
  for (const id of fs.readdirSync(JOBS_DIR)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, id, 'job.json'), 'utf8'));
      if (!j || j.id !== id || !Array.isArray(j.parts)) continue;
      j.fetching = false;
      for (const p of j.parts) {
        if (p.status === 'converting') p.status = 'queued';
        else if (p.status === 'uploading') {
          if (p.operationId) p.status = 'processing';
          else { p.status = 'failed'; p.error = 'Server restart saat upload. Cek dulu di Creator Hub (mungkin sudah terbuat) sebelum upload ulang.'; }
        }
      }
      bgJobs.set(id, j); n++;
    } catch (_) {}
  }
  if (n) { console.log(`[jobs] ${n} job dimuat dari penyimpanan`); kick(); }
}

// ───── API job
const jobUpload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_SOURCE_BYTES, files: 1 } });
const activeJobCount = () => { let n = 0; for (const j of bgJobs.values()) if (!j.finishedAt && !j.dead && !j.cancelled) n++; return n; };

app.post('/api/jobs', rateLimit(20, 10 * 60 * 1000), jobUpload.single('file'), async (req, res) => {
  const file = req.file;
  let dir = null;
  const fail = (code, msg) => { if (file) safeUnlink(file.path); if (dir) rmDir(dir); return res.status(code).json({ error: msg }); };
  try {
    if (activeJobCount() >= MAX_ACTIVE_JOBS) return fail(429, 'Server sedang penuh dengan job lain. Coba lagi nanti.');
    const body = req.body || {};
    let settings;
    try { settings = parseSettings(JSON.parse(body.settings || '{}')); } catch (_) { return fail(400, 'Pengaturan tidak valid.'); }
    const autoUpload = body.autoUpload === 'true';
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    let owner = null;
    if (body.ownerType || body.ownerId) { owner = parseOwner(body.ownerType, body.ownerId); if (owner.error) return fail(400, owner.error); }
    if (autoUpload && (!apiKey || !owner)) return fail(400, 'Upload otomatis butuh API key dan ID akun.');

    const id = crypto.randomBytes(8).toString('hex');
    dir = jobDir(id); fs.mkdirSync(dir, { recursive: true });
    const job = {
      id, createdAt: Date.now(), updatedAt: Date.now(), settings, owner, autoUpload,
      apiKey: autoUpload ? apiKey : '', source: {}, sourceReady: false, planned: false, gainReady: false,
      parts: [], error: '', gain: 1
    };

    const dl = body.sourceDownloadId ? jobs.get(String(body.sourceDownloadId)) : null;
    if (file) {
      const ext = (path.extname(file.originalname || '').toLowerCase().replace(/[^.\w]/g, '') || '.bin').slice(0, 8);
      const dest = path.join(dir, 'source' + ext);
      moveFile(file.path, dest);
      job.source = { type: 'file', path: dest, filename: clip(file.originalname || '', 120) };
      job.sourceReady = true;
    } else if (dl && dl.status === 'done' && dl.file && fs.existsSync(dl.file)) {
      const dest = path.join(dir, 'source' + (path.extname(dl.file) || '.bin'));
      fs.copyFileSync(dl.file, dest);
      job.source = { type: 'download', path: dest };
      job.sourceReady = true;
    } else if (body.url) {
      const v = validateMediaUrl(body.url);
      if (v.error) return fail(400, v.error);
      job.source = { type: 'url', url: v.url };
    } else return fail(400, 'Sumber audio kosong (file atau URL).');

    if (job.sourceReady) {
      try { await planJob(job); } catch (e) { return fail(422, e.message); } // cepat: hanya ffprobe
    }
    bgJobs.set(id, job);
    saveJob(job);
    kick();
    res.status(201).json({ jobId: id, job: publicJob(job) });
  } catch (err) {
    console.error('[jobs]', err.message);
    fail(500, err.message || 'Gagal membuat job.');
  }
});

app.get('/api/jobs/:id', async (req, res) => {
  const job = bgJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan (server mungkin restart).' });
  if (req.query.refresh === '1') await checkJobModeration(job, 10, true);
  res.json(publicJob(job));
});

app.get('/api/jobs/:id/parts/:n/file', (req, res) => {
  const job = bgJobs.get(req.params.id);
  const p = job && job.parts.find(x => x.index === Number(req.params.n));
  if (!p || !p.file || !fs.existsSync(p.file)) return res.status(404).json({ error: 'File tidak tersedia (sudah dibersihkan server).' });
  const fname = encodeURIComponent((p.name || 'audio').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')) + '.ogg';
  res.setHeader('Content-Type', 'audio/ogg');
  res.setHeader('Content-Disposition', `${req.query.dl === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${fname}`);
  res.sendFile(p.file, { dotfiles: 'allow' });
});

app.post('/api/jobs/:id/upload', (req, res) => {
  const job = bgJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan (server mungkin restart).' });
  const apiKey = String(req.headers['x-api-key'] || '').trim();
  const body = req.body || {};
  const owner = body.ownerType || body.ownerId ? parseOwner(body.ownerType, body.ownerId) : job.owner;
  if (!apiKey) return res.status(400).json({ error: 'API key kosong.' });
  if (!owner || owner.error) return res.status(400).json({ error: (owner && owner.error) || 'ID akun kosong.' });
  const want = body.parts === 'all' || !Array.isArray(body.parts) ? job.parts.map(p => p.index) : body.parts.map(Number);
  let n = 0;
  for (const p of job.parts) {
    if (!want.includes(p.index)) continue;
    if (p.status === 'ready') { p.wantUpload = true; p.error = ''; n++; }
    else if (p.status === 'failed' && p.operationId) { p.status = 'processing'; p.error = ''; n++; }          // cek ulang operasi yang sudah ada
    else if (p.status === 'failed' && p.file && fs.existsSync(p.file)) { p.status = 'ready'; p.wantUpload = true; p.error = ''; n++; }
    else if (p.status === 'failed') { p.status = 'queued'; p.wantUpload = true; p.error = ''; n++; }           // konversi ulang
  }
  if (!n) return res.status(409).json({ error: 'Tidak ada part yang bisa diupload sekarang.' });
  job.apiKey = apiKey; job.owner = owner; job.cancelled = false; job.finishedAt = 0;
  saveJob(job); kick();
  res.json(publicJob(job));
});

app.delete('/api/jobs/:id', (req, res) => {
  const job = bgJobs.get(req.params.id);
  if (!job) return res.json({ ok: true });
  job.cancelled = true; job.apiKey = '';
  const c = children.get(job.id); if (c) { try { c.kill('SIGKILL'); } catch (_) {} }
  bgJobs.delete(job.id);
  setTimeout(() => rmDir(jobDir(job.id)), 1500);
  res.json({ ok: true });
});

loadJobs();

// ───────────────────────── Error handler & start ─────────────────────────
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File terlalu besar (maks 30 MB).' });
  console.error('[error]', err && err.message);
  res.status(500).json({ error: (err && err.message) || 'Server error' });
});

process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ LA'PARTY STUDIO backend jalan di port ${PORT}`);
  probeYtdlp().then(y => console.log('[yt-dlp]', y.ok ? 'v' + y.version : y.error));
});
