const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const crypto = require('crypto');

const LOCAL_BIN = path.join(__dirname, 'bin');
if (fs.existsSync(LOCAL_BIN)) {
  process.env.PATH = `${LOCAL_BIN}${path.delimiter}${process.env.PATH || ''}`;
}

const app = express();
app.set('trust proxy', 1);

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_AUDIO_SECONDS = parseInt(process.env.MAX_AUDIO_SECONDS || '3600', 10);
const MAX_ACTIVE_JOBS = parseInt(process.env.MAX_ACTIVE_JOBS || '8', 10);
const ROBLOX_MAX_BYTES = 19.2 * 1024 * 1024;
const FILE_TTL_MS = 60 * 60 * 1000;

// Konfigurasi Discord OAuth2 + Auto-Join Guild + Hak Pemilik Web
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '').trim();
const DISCORD_CLIENT_SECRET = (process.env.DISCORD_CLIENT_SECRET || '').trim();
const DISCORD_BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
const DISCORD_GUILD_ID = (process.env.DISCORD_GUILD_ID || '').trim();
const DISCORD_INVITE_URL = (process.env.DISCORD_INVITE_URL || '').trim();
const OWNER_DISCORD_ID = (process.env.OWNER_DISCORD_ID || '').trim();
const OWNER_DISCORD_USERNAME = (process.env.OWNER_DISCORD_USERNAME || 'ousama_6').trim().toLowerCase();
const SESSION_SECRET = process.env.SESSION_SECRET || DISCORD_CLIENT_SECRET || 'laparty-studio-secret-2026';

function isDiscordOAuthEnabled() {
  return Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET && DISCORD_BOT_TOKEN && DISCORD_GUILD_ID);
}

function resolveDataDir() {
  const preferred = process.env.DATA_DIR || '/data';
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch (_) {
    const fallback = path.join(__dirname, 'data');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const DATA_DIR = resolveDataDir();
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUT_DIR = path.join(DATA_DIR, 'outputs');
const BRANDING_DIR = path.join(DATA_DIR, 'branding');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.mkdirSync(BRANDING_DIR, { recursive: true });

if (process.env.YTDLP_AUTO_UPDATE !== '0') {
  try {
    execSync('yt-dlp -U', { stdio: 'ignore', timeout: 15000 });
  } catch (_) {}
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use('/branding', express.static(BRANDING_DIR));

const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'frontend');

app.use(express.static(PUBLIC_DIR));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 200 * 1024 * 1024 }
});

const logoUpload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/gif'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Format logo harus PNG, JPG, WEBP, SVG, atau GIF.'));
  }
});

/* =========================================================================
   SESSION, DISCORD OAUTH2, & OWNER AUTHORIZATION
========================================================================= */
function parseCookies(req) {
  const list = {};
  const rc = req.headers?.cookie;
  if (!rc) return list;
  rc.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const key = parts.shift()?.trim();
    if (key) list[key] = decodeURIComponent(parts.join('='));
  });
  return list;
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function getSessionFromReq(req) {
  const cookies = parseCookies(req);
  const rawToken = req.headers['x-session-token'] || cookies.lp_session || '';
  return verifySession(rawToken);
}

function isWebOwner(session) {
  if (!isDiscordOAuthEnabled()) {
    return (serverSettings.discordUser || '').trim().toLowerCase() === OWNER_DISCORD_USERNAME;
  }
  if (!session) return false;
  if (OWNER_DISCORD_ID) {
    return String(session.id) === OWNER_DISCORD_ID;
  }
  return String(session.username || '').trim().toLowerCase() === OWNER_DISCORD_USERNAME;
}

function getRedirectUri(req) {
  if (process.env.DISCORD_REDIRECT_URI) return process.env.DISCORD_REDIRECT_URI.trim();
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}/auth/discord/callback`;
}

async function checkGuildMembership(userId) {
  try {
    const res = await axios.get(
      `https://discord.com/api/v10/guilds/${DISCORD_GUILD_ID}/members/${userId}`,
      { headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` }, timeout: 10000 }
    );
    return res.status === 200;
  } catch (_) {
    return false;
  }
}

function requireDiscordAuth(req, res, next) {
  if (!isDiscordOAuthEnabled()) return next();
  const session = getSessionFromReq(req);
  if (!session || !session.inGuild) {
    return res.status(401).json({
      ok: false,
      requireDiscordJoin: true,
      error: 'Akses ditolak. Kamu wajib login & join server Discord terlebih dahulu.'
    });
  }
  req.discordUser = session;
  next();
}

function requireWebOwner(req, res, next) {
  const session = getSessionFromReq(req);
  if (isDiscordOAuthEnabled() && (!session || !session.inGuild)) {
    return res.status(401).json({ ok: false, error: 'Wajib login Discord terlebih dahulu.' });
  }
  if (!isWebOwner(session)) {
    return res.status(403).json({
      ok: false,
      error: 'Akses ditolak: Pengaturan logo hanya dapat diubah oleh pemilik web.'
    });
  }
  req.discordUser = session;
  next();
}

/* =========================================================================
   PENYIMPANAN PERMANEN API KEY ROBLOX & BRANDING LOGO
========================================================================= */
const DEFAULT_MAIN_LOGO = 'https://ui-avatars.com/api/?name=LP&background=6366f1&color=fff&bold=true';
const DEFAULT_GATE_LOGO = 'https://ui-avatars.com/api/?name=LP&background=5865F2&color=fff&bold=true';

let serverSettings = {
  apiKey: process.env.ROBLOX_API_KEY || '',
  targetId: process.env.ROBLOX_TARGET_ID || '',
  robloxUser: 'maulaiss5',
  discordUser: 'ousama_6',
  mainLogoUrl: DEFAULT_MAIN_LOGO,
  gateLogoUrl: DEFAULT_GATE_LOGO
};

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    serverSettings = { ...serverSettings, ...saved };
  } catch (_) {}
}

function saveSettings(partial) {
  serverSettings = { ...serverSettings, ...partial };
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(serverSettings, null, 2));
  } catch (_) {}
}

loadSettings();

function persistLogoFile(uploadedFile, prefix) {
  const extMap = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/gif': '.gif'
  };
  const ext = extMap[uploadedFile.mimetype] || path.extname(uploadedFile.originalname) || '.png';
  const fileName = `${prefix}_${Date.now()}${ext}`;
  const destPath = path.join(BRANDING_DIR, fileName);

  // Hapus file lama dengan prefix sama agar disk tetap bersih
  try {
    for (const f of fs.readdirSync(BRANDING_DIR)) {
      if (f.startsWith(prefix + '_')) {
        fs.unlinkSync(path.join(BRANDING_DIR, f));
      }
    }
  } catch (_) {}

  fs.copyFileSync(uploadedFile.path, destPath);
  try { fs.unlinkSync(uploadedFile.path); } catch (_) {}
  return `/branding/${fileName}`;
}

const jobs = new Map();

function loadPersistedJobs() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        jobs.set(item.id, {
          ...item,
          apiKey: item.apiKey || serverSettings.apiKey || ''
        });
      }
    }
  } catch (_) {}
}

function savePersistedJobs() {
  try {
    fs.writeFileSync(JOBS_FILE, JSON.stringify(Array.from(jobs.values()), null, 2));
  } catch (_) {}
}

function sanitizeJob(job) {
  const { apiKey, ...safe } = job;
  return {
    ...safe,
    hasApiKey: Boolean(apiKey || serverSettings.apiKey)
  };
}

loadPersistedJobs();

/* =========================================================================
   BRANDING / LOGO ROUTES (PUBLIC GET, OWNER-ONLY POST)
========================================================================= */
app.get('/api/branding', (req, res) => {
  res.json({
    ok: true,
    mainLogoUrl: serverSettings.mainLogoUrl || DEFAULT_MAIN_LOGO,
    gateLogoUrl: serverSettings.gateLogoUrl || serverSettings.mainLogoUrl || DEFAULT_GATE_LOGO
  });
});

app.post(
  '/api/branding',
  requireWebOwner,
  logoUpload.fields([
    { name: 'mainLogoFile', maxCount: 1 },
    { name: 'gateLogoFile', maxCount: 1 }
  ]),
  (req, res) => {
    const updates = {};
    const mainFile = req.files?.mainLogoFile?.[0];
    const gateFile = req.files?.gateLogoFile?.[0];

    if (mainFile) {
      updates.mainLogoUrl = persistLogoFile(mainFile, 'main_logo');
    } else if (typeof req.body?.mainLogoUrl === 'string' && req.body.mainLogoUrl.trim()) {
      updates.mainLogoUrl = req.body.mainLogoUrl.trim();
    }

    if (gateFile) {
      updates.gateLogoUrl = persistLogoFile(gateFile, 'gate_logo');
    } else if (req.body?.syncGateLogo === '1' && (updates.mainLogoUrl || serverSettings.mainLogoUrl)) {
      updates.gateLogoUrl = updates.mainLogoUrl || serverSettings.mainLogoUrl;
    } else if (typeof req.body?.gateLogoUrl === 'string' && req.body.gateLogoUrl.trim()) {
      updates.gateLogoUrl = req.body.gateLogoUrl.trim();
    }

    saveSettings(updates);
    res.json({
      ok: true,
      mainLogoUrl: serverSettings.mainLogoUrl,
      gateLogoUrl: serverSettings.gateLogoUrl
    });
  }
);

app.post('/api/branding/reset', requireWebOwner, (req, res) => {
  try {
    for (const f of fs.readdirSync(BRANDING_DIR)) {
      fs.unlinkSync(path.join(BRANDING_DIR, f));
    }
  } catch (_) {}

  saveSettings({
    mainLogoUrl: DEFAULT_MAIN_LOGO,
    gateLogoUrl: DEFAULT_GATE_LOGO
  });

  res.json({
    ok: true,
    mainLogoUrl: serverSettings.mainLogoUrl,
    gateLogoUrl: serverSettings.gateLogoUrl
  });
});

/* =========================================================================
   DISCORD AUTH ROUTES
========================================================================= */
app.get('/auth/discord', (req, res) => {
  if (!isDiscordOAuthEnabled()) {
    return res.redirect('/?auth_error=not_configured');
  }
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = getRedirectUri(req);
  res.cookie('lp_oauth_state', state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    maxAge: 10 * 60 * 1000
  });

  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'identify guilds guilds.join',
    state,
    prompt: 'consent'
  });

  res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/auth/discord/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error || !code) {
    return res.redirect('/?auth_error=cancelled');
  }

  const cookies = parseCookies(req);
  if (cookies.lp_oauth_state && state !== cookies.lp_oauth_state) {
    return res.redirect('/?auth_error=invalid_state');
  }
  res.clearCookie('lp_oauth_state');

  try {
    const redirectUri = getRedirectUri(req);
    const tokenBody = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      client_secret: DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: redirectUri
    });

    const tokenRes = await axios.post('https://discord.com/api/v10/oauth2/token', tokenBody.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000
    });

    const accessToken = tokenRes.data.access_token;

    const userRes = await axios.get('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 15000
    });
    const u = userRes.data;

    try {
      await axios.put(
        `https://discord.com/api/v10/guilds/${DISCORD_GUILD_ID}/members/${u.id}`,
        { access_token: accessToken },
        {
          headers: {
            Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          timeout: 15000
        }
      );
    } catch (joinErr) {
      console.warn('guilds.join warning:', joinErr.response?.data || joinErr.message);
    }

    const inGuild = await checkGuildMembership(u.id);
    if (!inGuild) {
      return res.redirect('/?auth_error=not_in_guild');
    }

    const avatarUrl = u.avatar
      ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=128`
      : `https://ui-avatars.com/api/?name=${encodeURIComponent(u.username)}&background=5865F2&color=fff`;

    const sessionPayload = {
      id: u.id,
      username: u.username,
      globalName: u.global_name || u.username,
      avatarUrl,
      inGuild: true,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000
    };

    const signed = signSession(sessionPayload);
    res.cookie('lp_session', signed, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
      maxAge: 30 * 24 * 60 * 60 * 1000
    });

    res.redirect(`/?session_token=${encodeURIComponent(signed)}`);
  } catch (err) {
    console.error('Discord OAuth Error:', err.response?.data || err.message);
    res.redirect('/?auth_error=oauth_failed');
  }
});

app.get('/api/auth/me', async (req, res) => {
  const oauthEnabled = isDiscordOAuthEnabled();
  if (!oauthEnabled) {
    return res.json({
      ok: true,
      oauthEnabled: false,
      authenticated: true,
      inGuild: true,
      isOwner: isWebOwner(null),
      inviteUrl: DISCORD_INVITE_URL,
      user: {
        username: serverSettings.discordUser || 'ousama_6',
        globalName: serverSettings.discordUser || 'ousama_6',
        avatarUrl: ''
      }
    });
  }

  const session = getSessionFromReq(req);
  if (!session) {
    return res.json({
      ok: true,
      oauthEnabled: true,
      authenticated: false,
      inGuild: false,
      isOwner: false,
      inviteUrl: DISCORD_INVITE_URL
    });
  }

  const stillMember = await checkGuildMembership(session.id);
  if (!stillMember) {
    res.clearCookie('lp_session');
    return res.json({
      ok: true,
      oauthEnabled: true,
      authenticated: false,
      inGuild: false,
      isOwner: false,
      inviteUrl: DISCORD_INVITE_URL,
      reason: 'not_in_guild'
    });
  }

  res.json({
    ok: true,
    oauthEnabled: true,
    authenticated: true,
    inGuild: true,
    isOwner: isWebOwner(session),
    inviteUrl: DISCORD_INVITE_URL,
    user: session
  });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('lp_session');
  res.json({ ok: true });
});

/* =========================================================================
   FFMPEG, YT-DLP, & ROBLOX PIPELINE
========================================================================= */
function findCookiesPath() {
  const candidates = [
    path.join(DATA_DIR, 'cookies.txt'),
    path.join(__dirname, 'cookies.txt'),
    '/etc/secrets/cookies.txt'
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

function runCmd(cmd, args, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timeout menjalankan ${cmd}`));
    }, timeoutMs);

    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });

    proc.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });

    proc.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim().slice(-400) || `${cmd} keluar dengan kode ${code}`));
    });
  });
}

async function getAudioDuration(filePath) {
  try {
    const { stdout } = await runCmd('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ], 30000);
    const dur = parseFloat(stdout.trim());
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  } catch (_) {
    return 0;
  }
}

function buildAudioFilter(speed = 1.0, amplifyDb = 0) {
  const filters = [];
  let s = Math.max(0.5, Math.min(3.0, Number(speed) || 1.0));
  if (Math.abs(s - 1.0) > 0.001) {
    while (s > 2.0) {
      filters.push('atempo=2.0');
      s /= 2.0;
    }
    while (s < 0.5) {
      filters.push('atempo=0.5');
      s /= 0.5;
    }
    filters.push(`atempo=${s.toFixed(4)}`);
  }

  const db = Math.max(-24, Math.min(24, Number(amplifyDb) || 0));
  if (db !== 0) {
    filters.push(`volume=${db}dB`);
  }

  return filters.length ? filters.join(',') : 'anull';
}

async function downloadFromUrl(url, jobDir) {
  let targetUrl = url.trim();
  if (targetUrl.includes('open.spotify.com')) {
    try {
      const resp = await axios.get(targetUrl, { timeout: 10000 });
      const titleMatch = resp.data.match(/<title>(.*?)<\/title>/i);
      const cleanTitle = titleMatch ? titleMatch[1].replace(/\| Spotify/i, '').trim() : targetUrl;
      targetUrl = `ytsearch1:${cleanTitle} audio`;
    } catch (_) {
      targetUrl = `ytsearch1:${targetUrl}`;
    }
  }

  const outTemplate = path.join(jobDir, 'raw_%(title).60s.%(ext)s');
  const args = [
    '--no-playlist',
    '-f', 'bestaudio/best',
    '-x',
    '--audio-format', 'vorbis',
    '--audio-quality', '0',
    '--print', 'after_move:filepath',
    '-o', outTemplate
  ];

  const cookiesFile = findCookiesPath();
  if (cookiesFile) {
    args.push('--cookies', cookiesFile);
  }

  args.push(targetUrl);
  const { stdout } = await runCmd('yt-dlp', args, 300000);
  const downloadedPath = stdout.trim().split('\n').pop()?.trim();

  if (downloadedPath && fs.existsSync(downloadedPath)) {
    return downloadedPath;
  }

  const files = fs.readdirSync(jobDir).filter(f => f.startsWith('raw_'));
  if (!files.length) throw new Error('Gagal mengunduh audio dari URL tersebut.');
  return path.join(jobDir, files[0]);
}

async function convertAndSplitToOgg(inputPath, jobDir, baseTitle, opts) {
  const rawDur = await getAudioDuration(inputPath);
  if (rawDur > MAX_AUDIO_SECONDS) {
    throw new Error(`Durasi audio (${Math.round(rawDur)}s) melebihi batas server (${MAX_AUDIO_SECONDS}s).`);
  }

  const speed = Number(opts.speed) || 1.0;
  const amplify = Number(opts.amplify) || 0;
  const maxPartSec = Math.max(30, Math.min(420, Number(opts.maxDuration) || 420));
  const autoSplit = opts.autoSplit !== false;
  const filterStr = buildAudioFilter(speed, amplify);

  const effectiveDur = rawDur > 0 ? rawDur / speed : maxPartSec;
  const totalParts = autoSplit && effectiveDur > maxPartSec
    ? Math.ceil(effectiveDur / maxPartSec)
    : 1;

  const safeBase = baseTitle.replace(/[^a-zA-Z0-9_\-\s]/g, '').trim() || 'LA_PARTY_AUDIO';
  const parts = [];

  for (let i = 0; i < totalParts; i++) {
    const partLabel = totalParts > 1 ? `${safeBase} (Part ${i + 1})` : safeBase;
    const outFile = path.join(jobDir, `part_${i + 1}.ogg`);

    const sourceStartSec = i * maxPartSec * speed;
    const sourceChunkSec = maxPartSec * speed;

    let quality = 4;
    while (quality >= 0) {
      const ffArgs = ['-y'];
      if (totalParts > 1) {
        ffArgs.push('-ss', String(sourceStartSec), '-t', String(sourceChunkSec));
      } else if (!autoSplit && effectiveDur > maxPartSec) {
        ffArgs.push('-t', String(maxPartSec * speed));
      }

      ffArgs.push(
        '-i', inputPath,
        '-vn',
        '-af', filterStr,
        '-c:a', 'libvorbis',
        '-q:a', String(quality),
        '-ar', '44100',
        outFile
      );

      await runCmd('ffmpeg', ffArgs, 300000);
      const stat = fs.statSync(outFile);
      if (stat.size <= ROBLOX_MAX_BYTES || quality === 0) {
        parts.push({
          index: i,
          partNumber: i + 1,
          title: partLabel,
          filePath: outFile,
          sizeBytes: stat.size,
          assetId: '',
          operationId: '',
          moderation: 'OGG Ready'
        });
        break;
      }
      quality -= 1;
    }
  }

  return parts;
}

function parseRobloxCreator(targetId) {
  const clean = String(targetId || serverSettings.targetId || '').trim();
  if (!clean) return null;
  if (clean.startsWith('group:')) {
    return { groupId: clean.replace('group:', '').trim() };
  }
  if (clean.startsWith('user:')) {
    return { userId: clean.replace('user:', '').trim() };
  }
  if (/^\d+$/.test(clean)) {
    return { userId: clean };
  }
  return null;
}

async function uploadPartToRoblox(part, apiKey, targetId) {
  const activeKey = apiKey || serverSettings.apiKey;
  if (!activeKey) {
    throw new Error('API Key Roblox belum disimpan.');
  }

  const creator = parseRobloxCreator(targetId);
  if (!creator) {
    throw new Error('Target Upload (user:ID atau group:ID) belum diisi di menu Kelola Akun.');
  }

  const form = new FormData();
  const requestMeta = {
    assetType: 'Audio',
    displayName: part.title.slice(0, 50),
    description: "Uploaded via LA'PARTY STUDIO",
    creationContext: { creator }
  };

  form.append('request', JSON.stringify(requestMeta));
  form.append('fileContent', fs.createReadStream(part.filePath), {
    filename: `part_${part.partNumber}.ogg`,
    contentType: 'audio/ogg'
  });

  const res = await axios.post('https://apis.roblox.com/assets/v1/assets', form, {
    headers: {
      'x-api-key': activeKey,
      ...form.getHeaders()
    },
    maxBodyLength: Infinity,
    timeout: 60000
  });

  const opPath = res.data?.path || '';
  const opId = opPath.split('/').pop() || res.data?.operationId || '';
  part.operationId = opId;
  part.assetId = res.data?.response?.assetId || '';
  part.moderation = part.assetId ? 'Disetujui' : 'Reviewing';
}

async function pollOperationStatus(part, apiKey) {
  const activeKey = apiKey || serverSettings.apiKey;
  if (!part.operationId || !activeKey) return;
  try {
    const res = await axios.get(`https://apis.roblox.com/assets/v1/operations/${part.operationId}`, {
      headers: { 'x-api-key': activeKey },
      timeout: 15000
    });
    const data = res.data;
    if (data?.done) {
      if (data.error) {
        part.moderation = 'Ditolak';
      } else if (data.response) {
        part.assetId = data.response.assetId || part.assetId;
        const modState = data.response.moderationResult?.moderationState || '';
        if (modState.includes('REJECTED')) part.moderation = 'Ditolak';
        else part.moderation = 'Disetujui';
      }
    }
  } catch (_) {}
}

async function processJob(job, uploadedFiles) {
  const jobDir = path.join(OUTPUT_DIR, job.id);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    job.status = 'Memproses';
    savePersistedJobs();

    let sourceFilePath = '';
    let baseTitle = job.customName || '';

    if (job.sourceMode === 'url') {
      job.step = 'Mengunduh audio dari URL...';
      sourceFilePath = await downloadFromUrl(job.url, jobDir);
      if (!baseTitle) {
        baseTitle = path.basename(sourceFilePath, path.extname(sourceFilePath)).replace(/^raw_/, '');
      }
    } else if (uploadedFiles && uploadedFiles.length) {
      sourceFilePath = uploadedFiles[0].path;
      if (!baseTitle) {
        baseTitle = path.basename(uploadedFiles[0].originalname, path.extname(uploadedFiles[0].originalname));
      }
    } else {
      throw new Error('Tidak ada sumber audio yang diberikan.');
    }

    job.title = baseTitle;
    job.step = 'Mengonversi ke OGG Vorbis...';
    job.parts = await convertAndSplitToOgg(sourceFilePath, jobDir, baseTitle, job);

    const activeKey = job.apiKey || serverSettings.apiKey;
    const activeTarget = job.targetId || serverSettings.targetId;

    if (activeKey) {
      job.step = 'Mengunggah ke Roblox Creator Hub...';
      for (const part of job.parts) {
        try {
          await uploadPartToRoblox(part, activeKey, activeTarget);
        } catch (err) {
          part.moderation = `Gagal Upload: ${err.response?.data?.message || err.message}`;
        }
      }
    }

    job.status = 'Selesai';
    job.step = 'Selesai';
    job.completedAt = Date.now();
    job.expiresAt = Date.now() + FILE_TTL_MS;
    savePersistedJobs();
  } catch (err) {
    job.status = 'Gagal';
    job.error = err.message;
    savePersistedJobs();
  } finally {
    if (uploadedFiles) {
      for (const f of uploadedFiles) {
        try { fs.unlinkSync(f.path); } catch (_) {}
      }
    }
  }
}

/* =========================================================================
   PROTECTED API ROUTES (WAJIB LOGIN & JOIN DISCORD)
========================================================================= */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    oauthEnabled: isDiscordOAuthEnabled(),
    hasSavedApiKey: Boolean(serverSettings.apiKey),
    activeJobs: Array.from(jobs.values()).filter(j => j.status === 'Memproses').length
  });
});

app.get('/api/settings', requireDiscordAuth, (req, res) => {
  const k = serverSettings.apiKey || '';
  res.json({
    ok: true,
    hasApiKey: Boolean(k),
    maskedKey: k ? `${k.slice(0, 6)}••••••${k.slice(-4)}` : '',
    targetId: serverSettings.targetId,
    robloxUser: serverSettings.robloxUser,
    discordUser: req.discordUser?.username || serverSettings.discordUser
  });
});

app.post('/api/settings', requireDiscordAuth, (req, res) => {
  const { apiKey, targetId, robloxUser, discordUser } = req.body || {};
  const updates = {};
  if (typeof apiKey === 'string' && apiKey.trim() && !apiKey.includes('••••')) {
    updates.apiKey = apiKey.trim();
  }
  if (typeof targetId === 'string') updates.targetId = targetId.trim();
  if (typeof robloxUser === 'string' && robloxUser.trim()) updates.robloxUser = robloxUser.trim();
  if (typeof discordUser === 'string' && discordUser.trim()) updates.discordUser = discordUser.trim();

  saveSettings(updates);
  res.json({
    ok: true,
    hasApiKey: Boolean(serverSettings.apiKey),
    targetId: serverSettings.targetId,
    robloxUser: serverSettings.robloxUser,
    discordUser: serverSettings.discordUser
  });
});

app.post('/api/convert', requireDiscordAuth, upload.array('files', 10), (req, res) => {
  const activeCount = Array.from(jobs.values()).filter(j => j.status === 'Memproses').length;
  if (activeCount >= MAX_ACTIVE_JOBS) {
    return res.status(429).json({ ok: false, error: 'Antrean server sedang penuh, coba beberapa saat lagi.' });
  }

  let meta = {};
  try {
    meta = JSON.parse(req.body.meta || '{}');
  } catch (_) {
    meta = req.body || {};
  }

  if (meta.apiKey && !String(meta.apiKey).includes('••••')) {
    saveSettings({
      apiKey: String(meta.apiKey).trim(),
      targetId: meta.targetId ? String(meta.targetId).trim() : serverSettings.targetId
    });
  }

  const effectiveApiKey = (meta.apiKey && !String(meta.apiKey).includes('••••'))
    ? String(meta.apiKey).trim()
    : serverSettings.apiKey;
  const effectiveTargetId = meta.targetId ? String(meta.targetId).trim() : serverSettings.targetId;

  const jobId = 'job_' + crypto.randomBytes(5).toString('hex');
  const job = {
    id: jobId,
    title: meta.customName || meta.url || (req.files?.[0]?.originalname || 'Audio Track'),
    customName: meta.customName || '',
    sourceMode: meta.sourceMode || (req.files?.length ? 'file' : 'url'),
    url: meta.url || '',
    speed: Number(meta.speed) || 1.0,
    amplify: Number(meta.amplify) || 0,
    maxDuration: Number(meta.maxDuration) || 420,
    autoSplit: meta.autoSplit !== false,
    apiKey: effectiveApiKey,
    targetId: effectiveTargetId,
    status: 'Antrean',
    step: 'Menunggu worker...',
    parts: [],
    createdAt: Date.now()
  };

  jobs.set(jobId, job);
  savePersistedJobs();

  setImmediate(() => processJob(job, req.files || []));

  res.json({ ok: true, jobId, job: sanitizeJob(job) });
});

app.get('/api/jobs', requireDiscordAuth, (req, res) => {
  const list = Array.from(jobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(sanitizeJob);
  res.json({ ok: true, jobs: list });
});

app.get('/api/jobs/:id', requireDiscordAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ditemukan.' });
  res.json({ ok: true, job: sanitizeJob(job) });
});

app.get('/api/download/:jobId/:partIndex', requireDiscordAuth, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ditemukan atau sudah kedaluwarsa.' });

  const idx = parseInt(req.params.partIndex, 10) || 0;
  const part = job.parts?.[idx];
  if (!part || !part.filePath || !fs.existsSync(part.filePath)) {
    return res.status(410).json({ ok: false, error: 'File sudah dihapus setelah 1 jam. Konversi ulang untuk download.' });
  }

  res.download(part.filePath, `${part.title}.ogg`);
});

app.delete('/api/jobs/:id', requireDiscordAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (job) {
    const jobDir = path.join(OUTPUT_DIR, job.id);
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch (_) {}
    jobs.delete(req.params.id);
    savePersistedJobs();
  }
  res.json({ ok: true });
});

app.post('/api/moderation/check', requireDiscordAuth, async (req, res) => {
  const reqKey = req.body?.apiKey && !String(req.body.apiKey).includes('••••') ? req.body.apiKey : '';
  for (const job of jobs.values()) {
    const key = job.apiKey || reqKey || serverSettings.apiKey;
    if (!key || !Array.isArray(job.parts)) continue;
    for (const part of job.parts) {
      if (part.moderation === 'Reviewing' && part.operationId) {
        await pollOperationStatus(part, key);
      }
    }
  }
  savePersistedJobs();
  res.json({ ok: true, jobs: Array.from(jobs.values()).map(sanitizeJob) });
});

app.post('/api/publish/:jobId', requireDiscordAuth, async (req, res) => {
  const job = jobs.get(req.params.jobId);
  const { apiKey, targetId } = req.body || {};
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ditemukan.' });

  const activeKey = (apiKey && !String(apiKey).includes('••••')) ? apiKey : (job.apiKey || serverSettings.apiKey);
  if (!activeKey) return res.status(400).json({ ok: false, error: 'API Key wajib diisi sekali di Kelola Akun.' });

  job.apiKey = activeKey;
  job.targetId = targetId || job.targetId || serverSettings.targetId;

  for (const part of job.parts) {
    if (part.filePath && fs.existsSync(part.filePath) && !part.assetId) {
      await uploadPartToRoblox(part, activeKey, job.targetId);
    }
  }
  savePersistedJobs();
  res.json({ ok: true, job: sanitizeJob(job) });
});

app.post('/api/permissions', requireDiscordAuth, async (req, res) => {
  const { assetIds = [], universeIds = [], apiKey } = req.body || {};
  const activeKey = (apiKey && !String(apiKey).includes('••••')) ? apiKey : serverSettings.apiKey;
  if (!activeKey || !assetIds.length || !universeIds.length) {
    return res.status(400).json({ ok: false, error: 'API Key, Asset IDs, dan Universe IDs wajib diisi.' });
  }

  const results = [];
  for (const assetId of assetIds) {
    try {
      const requests = universeIds.map(uid => ({
        subjectType: 'Universe',
        subjectId: String(uid).trim(),
        action: 'Use'
      }));
      await axios.patch(
        `https://apis.roblox.com/asset-permissions-api/v1/assets/${String(assetId).trim()}/permissions`,
        { requests },
        { headers: { 'x-api-key': activeKey, 'Content-Type': 'application/json' }, timeout: 15000 }
      );
      results.push({ assetId, ok: true });
    } catch (err) {
      results.push({ assetId, ok: false, error: err.response?.data?.message || err.message });
    }
  }
  res.json({ ok: true, results });
});

app.post('/api/spoof', requireDiscordAuth, async (req, res) => {
  const { sourceAssetId, newName, apiKey, targetId } = req.body || {};
  const activeKey = (apiKey && !String(apiKey).includes('••••')) ? apiKey : serverSettings.apiKey;
  const activeTarget = targetId || serverSettings.targetId;

  if (!sourceAssetId || !activeKey) {
    return res.status(400).json({ ok: false, error: 'Asset ID sumber dan API Key wajib diisi.' });
  }

  const cleanId = String(sourceAssetId).replace(/\D/g, '');
  const jobId = 'spoof_' + crypto.randomBytes(4).toString('hex');
  const jobDir = path.join(OUTPUT_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    const dlMeta = await axios.get(`https://assetdelivery.roblox.com/v2/assetId/${cleanId}`, { timeout: 15000 });
    const location = dlMeta.data?.locations?.[0]?.location;
    if (!location) throw new Error('Aset tidak dapat diakses atau bersifat privat.');

    const rawPath = path.join(jobDir, 'spoof_raw');
    const audioRes = await axios.get(location, { responseType: 'arraybuffer', timeout: 30000 });
    fs.writeFileSync(rawPath, Buffer.from(audioRes.data));

    const title = newName || `Spoofed_${cleanId}`;
    const parts = await convertAndSplitToOgg(rawPath, jobDir, title, { speed: 1.0, amplify: 0, maxDuration: 420 });
    for (const p of parts) {
      await uploadPartToRoblox(p, activeKey, activeTarget);
    }

    const job = {
      id: jobId,
      title,
      sourceMode: 'spoofer',
      url: `https://create.roblox.com/store/asset/${cleanId}`,
      speed: 1.0,
      amplify: 0,
      maxDuration: 420,
      apiKey: activeKey,
      targetId: activeTarget,
      status: 'Selesai',
      parts,
      createdAt: Date.now(),
      expiresAt: Date.now() + FILE_TTL_MS
    };
    jobs.set(jobId, job);
    savePersistedJobs();
    res.json({ ok: true, job: sanitizeJob(job) });
  } catch (err) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

/* =========================================================================
   BACKGROUND WORKERS
========================================================================= */
setInterval(async () => {
  let changed = false;
  for (const job of jobs.values()) {
    const key = job.apiKey || serverSettings.apiKey;
    if (!key || !Array.isArray(job.parts)) continue;
    for (const part of job.parts) {
      if (part.moderation === 'Reviewing' && part.operationId) {
        const prev = part.moderation;
        await pollOperationStatus(part, key);
        if (part.moderation !== prev) changed = true;
      }
    }
  }
  if (changed) savePersistedJobs();
}, 45 * 1000);

setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const job of jobs.values()) {
    if (job.expiresAt && now > job.expiresAt && !job.filesCleaned) {
      const jobDir = path.join(OUTPUT_DIR, job.id);
      try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch (_) {}
      job.filesCleaned = true;
      changed = true;
    }
  }
  if (changed) savePersistedJobs();
}, 5 * 60 * 1000);

const KEEPALIVE_URL = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '';
if (KEEPALIVE_URL) {
  setInterval(() => {
    const hasActive = Array.from(jobs.values()).some(
      j => j.status === 'Memproses' || j.parts?.some(p => p.moderation === 'Reviewing')
    );
    if (hasActive) {
      axios.get(`${KEEPALIVE_URL.replace(/\/$/, '')}/api/health`, { timeout: 8000 }).catch(() => {});
    }
  }, 9 * 60 * 1000);
}

app.listen(PORT, () => {
  console.log(`LA'PARTY STUDIO Server aktif di port ${PORT} | Owner=${OWNER_DISCORD_USERNAME}`);
});
