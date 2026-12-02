// Intimora Local Admin v2 — live job tracking (upload + re-process)
// Runs on your PC only. Uploads videos to Telegram via MTProto.

const express = require('express');
const { TelegramClient, Api } = require('teleproto');
const { StringSession } = require('teleproto/sessions');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { execSync, spawn } = require('child_process');

// ================= Config =================
const CONFIG_FILE = path.join(__dirname, 'config.json');
if (!fs.existsSync(CONFIG_FILE)) {
  console.error('❌ config.json not found. Copy config.example.json to config.json and fill it.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));

const WORK_DIR = path.join(__dirname, 'work'); // temp files live here (visible, auto-cleaned)
fs.mkdirSync(WORK_DIR, { recursive: true });
for (const f of fs.readdirSync(WORK_DIR)) { try { fs.unlinkSync(path.join(WORK_DIR, f)); } catch {} }

const META_FILE = path.join(__dirname, 'metadata.json');
let localMetadata = [];
if (fs.existsSync(META_FILE)) localMetadata = JSON.parse(fs.readFileSync(META_FILE, 'utf-8'));
// Old sync wrongly marked every synced video as fast-start. Reset to "unknown".
for (const v of localMetadata) {
  if (String(v.id).startsWith('tg-') && v.is_fast_start === true) v.is_fast_start = null;
}
function saveMetadata() {
  const tmp = META_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(localMetadata, null, 2));
  fs.renameSync(tmp, META_FILE);
}
saveMetadata();

// ================= Helpers =================
const fmtBytes = (b) => {
  if (!b || b < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return (b / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + u[i];
};
const fmtTime = (s) => {
  s = Math.max(0, Math.round(s));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
};
const rm = (p) => { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch {} };
const refToBase64 = (ref) => (ref ? Buffer.from(ref).toString('base64') : '');

// ================= FFmpeg =================
let ffmpegPath = null;
let ffmpegAvailable = false;
(function checkFFmpeg() {
  try { execSync('ffmpeg -version', { stdio: 'pipe' }); ffmpegPath = 'ffmpeg'; ffmpegAvailable = true; console.log('✅ ffmpeg found in PATH'); return; } catch {}
  try {
    const p = require('ffmpeg-static');
    if (p) { execSync(`"${p}" -version`, { stdio: 'pipe' }); ffmpegPath = p; ffmpegAvailable = true; console.log('✅ ffmpeg-static in use'); return; }
  } catch {}
  console.log('❌ ffmpeg not found. Run "npm install" (gets ffmpeg-static) or install ffmpeg and add it to PATH.');
})();

// Read the top-level MP4 atoms straight from disk (no big buffers).
function analyzeMp4(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const hdr = Buffer.alloc(16);
    const atoms = [];
    let pos = 0;
    while (pos + 8 <= fileSize && atoms.length < 500) {
      fs.readSync(fd, hdr, 0, 16, pos);
      let size = hdr.readUInt32BE(0);
      const type = hdr.toString('latin1', 4, 8);
      if (!/^[\x20-\x7e]{4}$/.test(type)) break;
      if (size === 1) size = Number(hdr.readBigUInt64BE(8));
      else if (size === 0) size = fileSize - pos;
      if (size < 8) break;
      atoms.push(type);
      pos += size;
    }
    const mp4Like = atoms.length > 0 && ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(atoms[0]);
    const moov = atoms.indexOf('moov');
    const mdat = atoms.indexOf('mdat');
    const fastStart = mp4Like && moov !== -1 && (mdat === -1 || moov < mdat);
    return { mp4Like, fastStart, atoms };
  } finally { fs.closeSync(fd); }
}

function probeDuration(file) {
  return new Promise((resolve) => {
    if (!ffmpegAvailable) return resolve(0);
    const c = spawn(ffmpegPath, ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', () => resolve(0));
    c.on('close', () => {
      const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve(m ? Math.round(+m[1] * 3600 + +m[2] * 60 + +m[3]) : 0);
    });
  });
}

// ffmpeg -c copy -movflags +faststart, with live progress (bytes written)
function remuxFastStart(input, output, onBytes) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-hide_banner', '-nostats', '-progress', 'pipe:1', '-i', input,
      '-map', '0:v:0', '-map', '0:a?', '-sn', '-dn', '-c', 'copy', '-movflags', '+faststart', output];
    const c = spawn(ffmpegPath, args, { windowsHide: true });
    let errTail = '', buf = '';
    c.stderr.on('data', (d) => { errTail = (errTail + d).slice(-3000); });
    c.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = line.match(/^total_size=(\d+)/);
        if (m) onBytes(Number(m[1]));
      }
    });
    c.on('error', (e) => reject(new Error('Cannot start ffmpeg: ' + e.message)));
    c.on('close', (code) => code === 0
      ? resolve()
      : reject(new Error(`ffmpeg failed (exit ${code}): ` + errTail.split('\n').filter(Boolean).slice(-3).join(' | '))));
  });
}

// ================= Job system (live tracking) =================
const STEPS = {
  reprocess: [['download', 'Download'], ['check', 'Check moov'], ['convert', 'Move moov to start'], ['connect', 'Connect'], ['video', 'Upload video'], ['meta', 'Metadata'], ['cleanup', 'Delete old']],
  trailer: [['check', 'Check trailer link'], ['bestfile', 'Save BestFile link'], ['meta', 'Update metadata']],
};
// Upload steps are built per-job from the selected targets.
// Metadata always goes to Telegram, so 'connect' + 'meta' are always present.
//
// Trailer steps are added only when the user actually attached a trailer file:
// no trailer means the bar is just the video + metadata, exactly as before.
function buildUploadSteps(targets, hasTrailer = false) {
  const steps = [['check', 'Check moov'], ['convert', 'Move moov to start']];
  if (hasTrailer) steps.push(['tcheck', 'Trailer: moov check'], ['tconvert', 'Trailer: move moov']);
  steps.push(['connect', 'Connect to Telegram']);
  for (const t of targets) {
    if (t === 'telegram') {
      steps.push(['video', 'Upload to Telegram']);
      if (hasTrailer) steps.push(['ttg', 'Trailer to Telegram']);
      steps.push(['thumb', 'Thumbnail']);
    }
    if (t === 'bestfile') {
      steps.push(['bestfile', 'Upload to BestFile']);
      if (hasTrailer) steps.push(['tbf', 'Trailer to BestFile']);
    }
  }
  steps.push(['meta', 'Metadata']);
  return steps;
}
const jobs = new Map();
let queue = Promise.resolve();

function createJob(kind, title, videoId = null, targets = [], hasTrailer = false) {
  const job = {
    id: crypto.randomBytes(4).toString('hex'), kind, title, videoId,
    targets: (targets || []).slice(),
    status: 'queued', stage: 'Waiting in queue…', percent: 0,
    detail: '', speed: '', eta: '', log: [], error: null, result: null,
    createdAt: Date.now(), startedAt: null, finishedAt: null, temp: [],
    steps: (kind === 'upload' ? buildUploadSteps(targets, hasTrailer) : STEPS[kind])
      .map(([key, label]) => ({ key, label, state: 'pending' })),
  };
  jobs.set(job.id, job);
  if (jobs.size > 40) {
    for (const [id, j] of jobs) { if (j.status === 'done' || j.status === 'error') { jobs.delete(id); if (jobs.size <= 30) break; } }
  }
  return job;
}
function jlog(job, msg) {
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (job.log.length > 300) job.log.shift();
  console.log(`[${job.kind} ${job.id}] ${msg}`);
}
// state: pending | running | done | skipped | error
function step(job, key, state) {
  const st = job.steps.find((x) => x.key === key);
  if (st) st.state = state;
}
function publicJob(j) {
  const { temp, ...rest } = j;
  return { ...rest, elapsed: ((j.finishedAt || Date.now()) - (j.startedAt || j.createdAt)) / 1000 };
}
function runJob(job, fn) {
  queue = queue.then(async () => {
    job.status = 'running';
    job.startedAt = Date.now();
    try {
      await fn(job);
      job.status = 'done'; job.percent = 100; job.stage = 'Done'; job.speed = ''; job.eta = '';
      jlog(job, '✅ Finished');
    } catch (e) {
      job.steps.forEach((x) => { if (x.state === 'running') x.state = 'error'; });
      job.status = 'error'; job.error = e.message || String(e); job.speed = ''; job.eta = '';
      jlog(job, '❌ FAILED: ' + job.error);
    } finally {
      job.finishedAt = Date.now();
      job.temp.forEach(rm);
    }
  });
}
// Maps a byte-progress of one stage onto the job's overall 0-100 bar, with speed + ETA.
function stage(job, label, from, to, totalBytes) {
  const t0 = Date.now();
  let last = 0;
  job.stage = label; job.percent = from; job.detail = ''; job.speed = ''; job.eta = '';
  jlog(job, label);
  return (done, total) => {
    const tot = total || totalBytes;
    const frac = tot ? Math.min(1, done / tot) : 0;
    const now = Date.now();
    if (now - last < 200 && frac < 1) return;
    last = now;
    job.percent = from + (to - from) * frac;
    const el = (now - t0) / 1000;
    const sp = el > 0.5 ? done / el : 0;
    job.speed = sp ? fmtBytes(sp) + '/s' : '';
    job.eta = sp && tot ? fmtTime((tot - done) / sp) : '';
    job.detail = tot ? `${fmtBytes(done)} / ${fmtBytes(tot)}` : fmtBytes(done);
  };
}

// ================= Telegram =================
const tg = new TelegramClient(new StringSession(config.session), config.apiId, config.apiHash, { connectionRetries: 5 });
let tgReady = false;
async function ensureConnected() {
  if (!tg.connected) {
    await Promise.race([
      tg.connect(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Telegram connection timed out (check internet / VPN / session)')), 45000)),
    ]);
  }
  tgReady = true;
}
ensureConnected().then(() => console.log('✅ Telegram connected')).catch((e) => console.log('❌ Telegram connect failed:', e.message));

const history = (peer, extra) => new Api.messages.GetHistory({
  peer, offsetId: 0, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: BigInt(0), ...extra,
});
const docOf = (msg) => {
  const d = msg.document || msg.media?.document;
  return d && d.className === 'Document' ? d : null;
};

// Fetch one message by id. (offsetId is exclusive, so ask for id+1 and take 1.)
async function fetchMessage(channel, id) {
  await ensureConnected();
  const peer = await tg.getInputEntity(channel);
  const r = await tg.invoke(history(peer, { offsetId: Number(id) + 1, limit: 1 }));
  const msg = r.messages && r.messages[0];
  if (!msg || msg.id !== Number(id)) throw new Error(`Telegram message ${id} not found (deleted?)`);
  return msg;
}

// Find the JSON "meta" text message in the metadata channel that points at this video message id.
async function findMetaMessage(videoMsgId) {
  const peer = await tg.getInputEntity(config.metaChannel);
  let offsetId = 0;
  for (let page = 0; page < 40; page++) {
    const r = await tg.invoke(history(peer, { offsetId, limit: 100 }));
    const msgs = r.messages || [];
    if (!msgs.length) break;
    for (const m of msgs) {
      if (!m.message || m.message[0] !== '{') continue;
      try { const j = JSON.parse(m.message); if (Number(j?.video?.tg_msg_id) === Number(videoMsgId)) return m.id; } catch {}
    }
    offsetId = msgs[msgs.length - 1].id; // GetHistory is newest→oldest, so last = oldest
    if (msgs.length < 100) break;
  }
  return null;
}
const tgMetaOf = (m) => { const { is_fast_start, meta_msg_id, ...rest } = m; return { t: 'meta', ...rest }; };

// Upload a file with live progress
async function sendVideo(job, peer, filePath, caption, thumbPath, from, to) {
  const size = fs.statSync(filePath).size;
  const tick = stage(job, 'Uploading video to Telegram', from, to, size);
  const msg = await tg.sendFile(peer, {
    file: filePath, caption, forceDocument: true, workers: 4,
    thumb: thumbPath && fs.existsSync(thumbPath) ? thumbPath : undefined,
    progressCallback: (p) => tick(Number(p) * size, size),
  });
  tick(size, size);
  return { msg, size };
}

// ================= BestFile (email sign-in + chunked-style upload) =================
// Verified flow: login (POST /en/login) -> refresh CSRF (GET /en) -> upload (POST /upload).
const BF_HOST = 'bestfile.io';
// cf_clearance only works with the exact User-Agent of the browser that solved the
// challenge, so the browser-login flow saves it as config.bestfileUserAgent.
let BF_UA = config.bestfileUserAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
let bfCookies = {};      // name -> value (in-memory session, local tool only)
let bfCsrf = '';
let bfLoggedIn = false;
let bfBrowserContext = null;
let bfBrowserPage = null;
function bfHasBrowser() {
  return bfBrowserContext && bfBrowserPage && !bfBrowserPage.isClosed();
}
async function bfBrowserRequest(method, reqPath, { headers = {}, body = null } = {}) {
  if (!bfHasBrowser()) throw new Error('BestFile Chrome window band hai. Browser login dobara kholo.');
  return bfBrowserPage.evaluate(async ({ method, reqPath, headers, body }) => {
    if (location.origin !== 'https://bestfile.io') throw new Error('BestFile browser tab must stay on bestfile.io');
    const response = await fetch(reqPath, { method, headers, body, credentials: 'include', signal: AbortSignal.timeout(30000) });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), url: response.url };
  }, { method, reqPath, headers, body });
}

function bfCookieHeader() {
  return Object.entries(bfCookies).map(([k, v]) => k + '=' + v).join('; ');
}
function bfStoreCookies(setCookie) {
  if (!setCookie) return;
  for (const c of (Array.isArray(setCookie) ? setCookie : [setCookie])) {
    const m = c.match(/^([^=]+)=([^;]*)/);
    if (m) bfCookies[m[1].trim()] = m[2];
  }
}

// Copy the signed-in Chrome session (cookies + User-Agent) into the Node session,
// so the plain HTTPS upload can reuse the Cloudflare clearance as well. Without
// this the Node request has no cookies while the window is open, and every upload
// is pushed through the page instead.
async function bfSyncBrowserSession() {
  if (!bfHasBrowser()) return false;
  try {
    const cookies = await bfBrowserContext.cookies(`https://${BF_HOST}`);
    if (!cookies.length) return false;
    bfCookies = {};
    for (const c of cookies) bfCookies[c.name] = c.value;
    const ua = await bfBrowserPage.evaluate(() => navigator.userAgent).catch(() => '');
    if (ua && ua !== BF_UA) {
      BF_UA = ua;
      config.bestfileUserAgent = ua;
      try { saveConfig(); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}
// Low-level request. body: string (urlencoded) or null.
function bfRequest(method, reqPath, { headers = {}, body = null } = {}) {
  if (bfHasBrowser()) {
    const browserHeaders = { ...headers };
    delete browserHeaders.Referer;
    return bfBrowserRequest(method, reqPath, { headers: browserHeaders, body });
  }
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: BF_HOST, path: reqPath, method,
      headers: { 'User-Agent': BF_UA, Cookie: bfCookieHeader(), ...headers },
    }, (res) => {
      bfStoreCookies(res.headers['set-cookie']);
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf-8'),
      }));
    });
    req.on('error', reject);
    if (body) { req.setHeader('Content-Length', Buffer.byteLength(body)); req.end(body); }
    else req.end();
  });
}
const bfCsrfFrom = (html) => { const m = html.match(/csrf-token" content="([^"]+)"/); return m ? m[1] : ''; };

async function bfRefreshCsrf() {
  const r = await bfRequest('GET', '/en');
  if (bfIsChallenge(r)) throw new Error(BF_CF_HINT);
  bfCsrf = bfCsrfFrom(r.body);
  if (r.status !== 200 || !bfCsrf || /href=["'][^"']*\/en\/login/i.test(r.body)) {
    bfLoggedIn = false;
    throw new Error('BestFile session expired. Chrome window mein BestFile login complete karo.');
  }
  return bfCsrf;
}
// bestfile.io sits behind Cloudflare, which answers non-browser clients with a
// "Just a moment..." challenge (HTTP 403) instead of the login form. Detect it
// so the panel can say what to do instead of blaming the password.
const bfIsChallenge = (r) =>
  !!r && r.status === 403 && /Just a moment|__cf_chl|cf-browser-verification|cf_chl_opt/i.test(r.body || '');

const BF_CF_HINT =
  'BestFile Cloudflare challenge de raha hai (HTTP 403 "Just a moment..."). ' +
  '"🌐 Browser mein login (Cloudflare)" dabao, khuli Chrome window mein challenge solve karo, aur woh window khuli rakho — login aur upload usi window ke browser session se honge.';

// Cookies pasted into config.json (needed when Cloudflare blocks the plain login).
function bfSeedCookies() {
  const raw = String(config.bestfileCookies || '').trim();
  if (!raw) return false;
  for (const part of raw.split(';')) {
    const m = part.match(/^\s*([^=]+)=([\s\S]*)$/);
    if (m) bfCookies[m[1].trim()] = m[2].trim();
  }
  return Object.keys(bfCookies).length > 0;
}

async function bfLogin() {
  if (bfHasBrowser()) {
    await bfRefreshCsrf();
    bfLoggedIn = true;
    return;
  }
  // With pasted cookies the session may already be signed in.
  if (String(config.bestfileCookies || '').trim()) {
    bfCookies = {};
    bfCsrf = '';
    bfSeedCookies();
    const r0 = await bfRequest('GET', '/en');
    if (bfIsChallenge(r0)) throw new Error(BF_CF_HINT);
    const csrf0 = bfCsrfFrom(r0.body);
    if (csrf0 && !/href="[^"]*\/en\/login"/i.test(r0.body)) {
      bfCsrf = csrf0;
      bfLoggedIn = true;
      return;
    }
  }

  // Clean app session (/en/login redirects to /user when already signed in, which
  // yields an empty CSRF token and a 419), but keep the Cloudflare clearance
  // cookies captured from the browser so the password login passes Cloudflare.
  bfCookies = {};
  bfCsrf = '';
  if (bfSeedCookies()) {
    for (const k of Object.keys(bfCookies)) if (!/^(cf_clearance|__cf_bm|_cfuvid)$/.test(k)) delete bfCookies[k];
  }
  const r1 = await bfRequest('GET', '/en/login');
  if (bfIsChallenge(r1)) throw new Error(BF_CF_HINT);
  const csrf = bfCsrfFrom(r1.body);
  const form = new URLSearchParams({
    _token: csrf, email: config.bestfileEmail, password: config.bestfilePassword,
  }).toString();
  const r2 = await bfRequest('POST', '/en/login', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': `https://${BF_HOST}/en/login` },
    body: form,
  });
  if (bfIsChallenge(r2)) throw new Error(BF_CF_HINT);
  if (r2.status !== 302) throw new Error(`BestFile login failed (HTTP ${r2.status}). Check bestfileEmail/bestfilePassword in config.json.`);
  bfLoggedIn = true;
  await bfRefreshCsrf();
}
async function bfEnsureLogin() {
  if (!bfLoggedIn) await bfLogin();
  else await bfRefreshCsrf();
}

// Startup connection check, like Telegram's: try the BestFile login right away
// so the panel shows connected / Cloudflare-blocked before any upload starts.
// state: not_configured | checking | connected | blocked | error
let bfStatus = { state: 'checking', message: 'Checking BestFile login…', checkedAt: null };
async function bfCheck() {
  if (!(config.bestfileEmail && config.bestfilePassword) && !String(config.bestfileCookies || '').trim()) {
    bfStatus = { state: 'not_configured', message: 'bestfileEmail/bestfilePassword not set in config.json', checkedAt: Date.now() };
    return bfStatus;
  }
  bfStatus = { state: 'checking', message: 'Checking BestFile login…', checkedAt: bfStatus.checkedAt };
  bfLoggedIn = false;
  try {
    await Promise.race([
      bfLogin(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('BestFile login timed out (30s)')), 30000)),
    ]);
    bfStatus = { state: 'connected', message: 'BestFile logged in', checkedAt: Date.now() };
  } catch (e) {
    bfLoggedIn = false;
    const blocked = e.message === BF_CF_HINT;
    bfStatus = { state: blocked ? 'blocked' : 'error', message: e.message, checkedAt: Date.now() };
  }
  return bfStatus;
}
bfCheck().then((s) => console.log(s.state === 'connected' ? '✅ BestFile connected' : `❌ BestFile ${s.state}: ${s.message}`));

// Browser login: opens a real Edge/Chrome window on bestfile.io. You click the
// Cloudflare check there (email/password are auto-filled when the form shows),
// then the cookies + that browser's User-Agent are saved to config.json and the
// panel re-checks the connection. Nothing tries to bypass Cloudflare itself.
const BF_PROFILE_DIR = path.join(__dirname, 'bf-browser-profile');
const BF_CDP_PORT = 9333; // local Chrome's debugging port, so the same window is reused
let bfBrowserBusy = false;
let bfCdpBrowser = null;
function saveConfig() {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}
function bfChromePath() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  for (const p of candidates) { try { if (p && fs.existsSync(p)) return p; } catch {} }
  return '';
}
// Is our dedicated Chrome already running with its debugging port open?
function bfCdpUp() {
  return new Promise((resolve) => {
    const req = require('http').get({ host: '127.0.0.1', port: BF_CDP_PORT, path: '/json/version', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
// Right half of the primary screen, so the challenge sits beside the panel.
function bfWindowPlacement() {
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output ($b.Width.ToString() + \'x\' + $b.Height.ToString())"',
      { stdio: 'pipe', timeout: 8000 }
    ).toString().trim();
    const [w, h] = out.split('x').map(Number);
    if (w > 400 && h > 400) {
      const x = Math.round(w * 0.52);
      return { x, y: 30, width: Math.max(480, w - x - 20), height: Math.max(600, h - 80) };
    }
  } catch {}
  return { x: 700, y: 40, width: 820, height: 760 };
}
// Opens the dedicated Chrome window once (app mode: no tabs, no address bar) and
// keeps it for later use. Next clicks attach to the same window over CDP instead
// of opening yet another browser window.
async function bfOpenBrowser() {
  const { chromium } = require('playwright-core');
  if (!(bfCdpBrowser && bfCdpBrowser.isConnected()) && !(await bfCdpUp())) {
    const exe = bfChromePath();
    if (!exe) throw new Error('Google Chrome nahi mila. Chrome install karo, ya BestFile untick karke "🔗 BestFile link" use karo.');
    const { x, y, width, height } = bfWindowPlacement();
    const child = spawn(exe, [
      `--user-data-dir=${BF_PROFILE_DIR}`,
      `--remote-debugging-port=${BF_CDP_PORT}`,
      '--no-first-run', '--no-default-browser-check',
      `--window-position=${x},${y}`, `--window-size=${width},${height}`,
      `--app=https://${BF_HOST}/en/login`,
    ], { detached: true, stdio: 'ignore' });
    let launchError;
    child.once('error', (error) => { launchError = error; });
    child.unref();
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !(await bfCdpUp())) await new Promise((r) => setTimeout(r, 400));
    if (launchError) throw new Error('Chrome start nahi hua: ' + launchError.message);
    if (!(await bfCdpUp())) {
      throw new Error('Chrome window khuli lekin panel connect nahi kar paya. Purani "BestFile" Chrome window band karke dobara try karo.');
    }
  }
  if (!bfCdpBrowser || !bfCdpBrowser.isConnected()) {
    bfCdpBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${BF_CDP_PORT}`);
  }
  const ctx = bfCdpBrowser.contexts()[0];
  if (!ctx) throw new Error('Chrome window ka context nahi mila. Window band karke dobara try karo.');
  const pages = ctx.pages();
  let page = pages.find((p) => p.url().includes(BF_HOST)) || pages[0];
  if (!page) page = await ctx.newPage();
  return { ctx, page };
}
async function bfBrowserLogin() {
  if (bfHasBrowser()) {
    await bfBrowserPage.bringToFront().catch(() => {});
    if (!bfBrowserPage.url().includes(BF_HOST)) {
      await bfBrowserPage.goto(`https://${BF_HOST}/en/login`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
    const status = await bfCheck();
    if (status.state === 'connected') return status;
  }
  const { ctx, page } = await bfOpenBrowser();
  bfStatus = { state: 'checking', message: 'BestFile window (panel ke side) mein Cloudflare check par click karo…', checkedAt: Date.now() };
  let closed = false;
  bfBrowserContext = ctx;
  bfBrowserPage = page;
  const onGone = () => {
    closed = true;
    if (bfBrowserContext !== ctx) return;
    bfBrowserContext = null;
    bfBrowserPage = null;
    bfLoggedIn = false;
    bfStatus = { state: 'error', message: 'BestFile window band ho gayi. "🌐 Browser mein login" dobara dabao.', checkedAt: Date.now() };
  };
  ctx.on('close', onGone);
  page.on('close', onGone);
  if (bfCdpBrowser) bfCdpBrowser.on('disconnected', onGone);
  try {
    await page.bringToFront();
    if (new URL(page.url()).origin !== `https://${BF_HOST}`) {
      await page.goto(`https://${BF_HOST}/en/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    let filled = false;
    let triedKey = '';
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && !closed) {
      await new Promise((r) => setTimeout(r, 1500));
      if (closed) break;
      if (new URL(page.url()).origin !== `https://${BF_HOST}`) continue;
      const title = await page.title().catch(() => '');
      if (/just a moment|attention required/i.test(title)) continue; // waiting for your click

      // Cloudflare passed: capture its cookies right away and let the panel make
      // its own requests with them (cookies + the same browser User-Agent).
      const cookies = await ctx.cookies(`https://${BF_HOST}`);
      const signedIn = !/\/login/.test(page.url());
      const key = cookies.map((c) => c.name + '=' + c.value).sort().join('; ') + '|' + signedIn;
      if (cookies.length && key !== triedKey) {
        triedKey = key;
        config.bestfileCookies = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        config.bestfileUserAgent = await page.evaluate(() => navigator.userAgent).catch(() => BF_UA);
        BF_UA = config.bestfileUserAgent;
        saveConfig();
        console.log(`BestFile: captured ${cookies.length} cookies (cf_clearance: ${cookies.some((c) => c.name === 'cf_clearance') ? 'yes' : 'no'}), retrying with them`);
        const s = await bfCheck();
        if (s.state === 'connected') return s;
        // Keep this Chrome window open if another challenge needs your click.
        bfStatus = { state: 'checking', message: 'Cloudflare cookie mil gayi; ab browser window mein BestFile login complete karo…', checkedAt: Date.now() };
      }

      // Fallback: HTTP login didn't work, so sign in inside the browser (auto-filled once).
      if (!filled && config.bestfileEmail && config.bestfilePassword && /\/login/.test(page.url())) {
        const email = page.locator('input[name="email"]');
        if (await email.count().catch(() => 0)) {
          filled = true;
          await email.fill(config.bestfileEmail).catch(() => {});
          await page.locator('input[name="password"]').fill(config.bestfilePassword).catch(() => {});
          await page.locator('form:has(input[name="password"]) [type="submit"]').first().click().catch(() => {});
          continue;
        }
      }
    }
    bfStatus = { state: 'error', message: closed ? 'BestFile window band ho gayi, login complete nahi hua.' : 'Browser login 5 minute mein complete nahi hua.', checkedAt: Date.now() };
    return bfStatus;
  } catch (e) {
    // The window stays open: it still holds the Cloudflare session, so retrying is one click.
    bfStatus = { state: 'error', message: e.message, checkedAt: Date.now() };
    return bfStatus;
  }
}
const app_bfBrowserLogin = async () => {
  if (bfBrowserBusy) return { started: false, message: 'Browser login pehle se chal raha hai' };
  bfBrowserBusy = true;
  bfStatus = { state: 'checking', message: 'BestFile window panel ke side khul rahi hai — Cloudflare check wahan complete karo.', checkedAt: Date.now() };
  bfBrowserLogin()
    .catch((e) => { bfStatus = { state: 'error', message: e.message, checkedAt: Date.now() }; })
    .finally(() => { bfBrowserBusy = false; console.log(`BestFile browser login: ${bfStatus.state} — ${bfStatus.message}`); });
  return { started: true };
};

// Upload one file to BestFile with live progress. Returns { download_id, download_link }.
async function bfUpload(job, filePath, from, to) {
  const size = fs.statSync(filePath).size;
  const tick = stage(job, '⬆️ Uploading to BestFile…', from, to, size);
  const boundary = '----bf' + Date.now().toString(16) + Math.random().toString(16).slice(2);
  const fileName = path.basename(filePath);
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const tail = `\r\n--${boundary}\r\nContent-Disposition: form-data; name="upload_auto_delete"\r\n\r\n0\r\n--${boundary}\r\nContent-Disposition: form-data; name="size"\r\n\r\n${size}\r\n--${boundary}--\r\n`;

  const attempt = (csrf) => new Promise((resolve, reject) => {
    // Fresh stream per attempt: a stream opened before the login round-trip is
    // already drained (the progress listener puts it in flowing mode), so the
    // request body would never end and the upload would hang.
    const fileStream = fs.createReadStream(filePath);
    let uploaded = 0;
    const req = https.request({
      hostname: BF_HOST, path: '/upload', method: 'POST',
      headers: {
        'User-Agent': BF_UA, Cookie: bfCookieHeader(),
        'X-CSRF-TOKEN': csrf, 'Referer': `https://${BF_HOST}/en`,
        // The site's own page sends these two; /upload answers 419/403 without them.
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': Buffer.byteLength(head) + size + Buffer.byteLength(tail),
      },
    }, (res) => {
      bfStoreCookies(res.headers['set-cookie']);
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        try {
          const j = JSON.parse(body);
          if (j.type === 'success') { tick(size, size); resolve(j); }
          else reject(new Error('BestFile upload error: ' + (j.msg || j.error || body.slice(0, 200))));
        } catch { reject(new Error('BestFile upload bad response: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.write(head);
    fileStream.on('data', (d) => { uploaded += d.length; tick(uploaded, size); });
    fileStream.pipe(req, { end: false });
    fileStream.on('end', () => { req.write(tail); req.end(); });
    fileStream.on('error', reject);
  });

  await bfEnsureLogin();
  // Plain HTTPS upload first, even while the Chrome window is open: it reuses that
  // window's cookies (Cloudflare clearance included) once they are copied over, and
  // it cannot hang waiting for a page element the way the in-page upload can.
  await bfSyncBrowserSession();
  try {
    return await attempt(bfCsrf);
  } catch (e) {
    // Session may have expired (CSRF 419 / redirect) -> fresh login once and retry.
    let retryError = e;
    try {
      bfLoggedIn = false;
      await bfLogin();
      await bfSyncBrowserSession();
      return await attempt(bfCsrf);
    } catch (e2) {
      retryError = e2;
    }
    if (!bfHasBrowser()) throw retryError;
    // Cloudflare may only accept a request that comes from the page itself.
    jlog(job, 'BestFile: HTTPS upload failed → ' + retryError.message + '. Trying the Chrome window…');
    return await bfBrowserUpload(filePath, tick, size);
  }
}

// Put the video on the page's own file input through CDP. Playwright's
// setInputFiles waits for the element to be actionable, and after any in-page
// re-render or navigation that wait ends in
// "elementHandle.setInputFiles: Timeout 30000ms exceeded" while the upload never
// starts. DOM.setFileInputFiles needs only a node id, so it either attaches the
// file or fails at once with a real reason.
async function bfAttachFileToPage(page, filePath) {
  const created = await page.evaluate(() => {
    document.getElementById('__bf-upload')?.remove();
    const input = document.createElement('input');
    input.id = '__bf-upload';
    input.type = 'file';
    input.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0';
    (document.body || document.documentElement).appendChild(input);
    return Boolean(document.getElementById('__bf-upload'));
  });
  if (!created) throw new Error('BestFile page par file input nahi bana (page abhi load ho raha hai). Upload dobara dabao.');
  const client = await page.context().newCDPSession(page);
  try {
    const { root } = await client.send('DOM.getDocument', { depth: 1, pierce: true });
    let nodeId = 0;
    for (let i = 0; i < 25 && !nodeId; i++) {
      ({ nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#__bf-upload' }));
      if (!nodeId) await new Promise((r) => setTimeout(r, 100));
    }
    if (!nodeId) throw new Error('BestFile page ka file input DOM me nahi mila (tab reload ho gaya?). Upload dobara dabao.');
    await client.send('DOM.setFileInputFiles', { files: [filePath], nodeId });
  } finally {
    await client.detach().catch(() => {});
  }
  const count = await page.evaluate(() => document.getElementById('__bf-upload')?.files?.length || 0);
  if (count !== 1) throw new Error('BestFile file input par video attach nahi hui. Chrome window kholo aur upload dobara dabao.');
}

// Upload through the signed-in Chrome page using a disk-backed file input.
// Chrome handles the multipart transfer without buffering the video in JS.
async function bfBrowserUpload(filePath, tick, size) {
  const page = bfBrowserPage;
  const fileName = path.basename(filePath);
  if (!page.url().includes(BF_HOST)) {
    await page.goto(`https://${BF_HOST}/en`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  const challenged = await page
    .evaluate(() => /just a moment|__cf_chl|challenge-platform/i.test(document.title + ' ' + (document.body ? document.body.innerText.slice(0, 200) : '')))
    .catch(() => false);
  if (challenged) {
    throw new Error('BestFile Chrome window Cloudflare check par hai. Window kholo, check complete karo, phir upload dobara dabao.');
  }
  let res;
  let progressTimer;
  try {
    // Two tries: a tab that navigated (or a page that re-rendered the body) is
    // reloaded once, which is enough for the injected input to stick.
    let attachError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await bfAttachFileToPage(page, filePath);
        attachError = null;
        break;
      } catch (e) {
        attachError = e;
        if (attempt === 0) {
          await page.goto(`https://${BF_HOST}/en`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
      }
    }
    if (attachError) throw attachError;
    await page.evaluate(() => { window.__bfUploadProgress = 0; });
    progressTimer = setInterval(() => {
      page.evaluate(() => window.__bfUploadProgress || 0)
        .then((loaded) => tick(Math.min(loaded, Math.max(0, size - 1)), size)).catch(() => {});
    }, 1000);
    res = await page.evaluate(({ fileName, size, csrf }) => new Promise((resolve, reject) => {
      if (location.origin !== 'https://bestfile.io') return reject(new Error('BestFile tab changed; login dobara karo.'));
      const input = document.getElementById('__bf-upload');
      if (!input || !input.files || !input.files[0]) return reject(new Error('BestFile file input missing'));
      const form = new FormData();
      form.append('file', input.files[0], fileName);
      form.append('upload_auto_delete', '0');
      form.append('size', String(size));
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/upload');
      xhr.timeout = 60 * 60 * 1000;
      xhr.setRequestHeader('X-CSRF-TOKEN', csrf);
      xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
      xhr.upload.onprogress = (event) => { window.__bfUploadProgress = event.loaded; };
      xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
      xhr.onerror = () => reject(new Error('BestFile browser upload network error'));
      xhr.ontimeout = () => reject(new Error('BestFile browser upload timed out'));
      xhr.onabort = () => reject(new Error('BestFile browser upload aborted'));
      xhr.send(form);
    }), { fileName, size, csrf: bfCsrf });
  } finally {
    clearInterval(progressTimer);
    await page.evaluate(() => document.getElementById('__bf-upload')?.remove()).catch(() => {});
  }
  let json;
  try { json = JSON.parse(res.body); } catch { json = null; }
  if (json && json.type === 'success') { tick(size, size); return json; }
  if (json) throw new Error('BestFile upload error: ' + (json.msg || json.error || JSON.stringify(json).slice(0, 200)));
  throw new Error(`BestFile upload bad response (HTTP ${res.status}): ` + String(res.body).replace(/\s+/g, ' ').slice(0, 200));
}

// ================= Job: upload =================
async function doUpload(job, p) {
  job.temp.push(p.videoPath, p.thumbPath);
  if (p.trailerPath) job.temp.push(p.trailerPath);
  let finalPath = p.videoPath;
  let trailerTg = null, trailerBf = null;
  const targets = job.targets.filter((t) => t === 'telegram' || t === 'bestfile');
  const hasTg = targets.includes('telegram');
  const hasBf = targets.includes('bestfile');

  // ---- Common: check moov + convert to fast-start (runs ONCE) ----
  job.stage = 'Checking where moov atom is…'; job.percent = 2; step(job, 'check', 'running');
  const info = analyzeMp4(p.videoPath);
  const ext = path.extname(p.origName).toLowerCase();
  jlog(job, `Atoms: ${info.atoms.slice(0, 6).join(', ')} → ${info.fastStart ? 'moov at START (fast-start OK)' : 'NOT fast-start'}`);
  let duration = p.duration || (await probeDuration(p.videoPath));
  step(job, 'check', 'done');

  let upFrom = 4;
  if (!info.fastStart || ext !== '.mp4') {
    step(job, 'convert', 'running');
    if (!ffmpegAvailable) throw new Error('ffmpeg not found — cannot make video fast-start. Run "npm install" or install ffmpeg.');
    finalPath = path.join(WORK_DIR, `fs-${job.id}.mp4`);
    job.temp.push(finalPath);
    const inSize = fs.statSync(p.videoPath).size;
    const tick = stage(job, 'Converting: moving moov to start (no re-encode)', 4, 30, inSize);
    await remuxFastStart(p.videoPath, finalPath, (b) => tick(b, inSize));
    if (!analyzeMp4(finalPath).fastStart) throw new Error('Converted file still is not fast-start');
    rm(p.videoPath);
    jlog(job, `Converted OK — moov is now at the START (${fmtBytes(fs.statSync(finalPath).size)})`);
    step(job, 'convert', 'done');
    upFrom = 30;
  } else {
    step(job, 'convert', 'skipped');
    job.stage = 'moov already at start ✅ — conversion not needed'; job.percent = 4;
    jlog(job, 'moov already at start → conversion skipped');
  }

  // ---- Trailer: the same fast-start treatment as the video ----
  // The trailer is streamed by the same byte route, so its moov atom has to sit
  // before mdat too; otherwise the player has to hunt through the file before
  // it can show the first frame.
  let trailerPath = p.trailerPath || null;
  if (trailerPath) {
    job.stage = 'Trailer: checking where moov atom is…'; job.percent = 2; step(job, 'tcheck', 'running');
    const tinfo = analyzeMp4(trailerPath);
    jlog(job, `Trailer atoms: ${tinfo.atoms.slice(0, 6).join(', ')} → ${tinfo.fastStart ? 'moov at START (fast-start OK)' : 'NOT fast-start'}`);
    const tExt = path.extname(p.trailerName || '').toLowerCase();
    if (!tinfo.fastStart || tExt !== '.mp4') {
      if (!ffmpegAvailable) throw new Error('ffmpeg not found — cannot make the trailer fast-start. Run "npm install" or install ffmpeg.');
      const tOut = path.join(WORK_DIR, `fst-${job.id}.mp4`);
      job.temp.push(tOut);
      job.stage = 'Trailer: moving moov to start (no re-encode)…'; step(job, 'tconvert', 'running');
      jlog(job, 'Trailer: converting to fast-start');
      await remuxFastStart(trailerPath, tOut, () => {});
      if (!analyzeMp4(tOut).fastStart) throw new Error('Converted trailer still is not fast-start');
      rm(trailerPath);
      trailerPath = tOut;
      jlog(job, `Trailer converted OK — moov is now at the START (${fmtBytes(fs.statSync(tOut).size)})`);
      step(job, 'tconvert', 'done');
    } else {
      jlog(job, 'Trailer: moov already at start → conversion skipped');
      step(job, 'tconvert', 'skipped');
    }
    step(job, 'tcheck', 'done');
  }

  // ---- Allocate percent ranges across selected targets ----
  // Every upload gets its own slice of the bar, trailer included, so a trailer
  // in flight shows its own percent instead of hiding inside the video's range.
  // Metadata keeps the last 5 points and lands the job on 100.
  const uploadEnd = 95;
  const cursor = upFrom;
  const weights = [];
  if (hasTg) {
    weights.push(['video', 1]);
    if (trailerPath) weights.push(['ttg', 0.3]);
    weights.push(['thumb', 0.02]);
  }
  if (hasBf) {
    weights.push(['bestfile', 1]);
    if (trailerPath) weights.push(['tbf', 0.3]);
  }
  const totalWeight = weights.reduce((sum, [, w]) => sum + w, 0) || 1;
  const range = {};
  let pct = cursor;
  for (const [key, w] of weights) {
    const next = pct + (uploadEnd - cursor) * (w / totalWeight);
    range[key] = [pct, next];
    pct = next;
  }
  const tgRange = range.video || [cursor, uploadEnd];
  const tgTrailerRange = range.ttg || [cursor, uploadEnd];
  const thumbRange = range.thumb || [cursor, uploadEnd];
  const bfRange = range.bestfile || [cursor, uploadEnd];
  const bfTrailerRange = range.tbf || [cursor, uploadEnd];

  let tgInfo = null;

  // ---- Always connect to Telegram (metadata always goes to Telegram) ----
  step(job, 'connect', 'running');
  job.stage = 'Connecting to Telegram…';
  await ensureConnected();
  const inputMeta = await tg.getInputEntity(config.metaChannel);
  let inputVideo = null, inputThumb = null;
  if (hasTg) {
    inputVideo = await tg.getInputEntity(config.videoChannel);
    inputThumb = await tg.getInputEntity(config.thumbChannel);
  }
  step(job, 'connect', 'done');

  // ---- Telegram target: video file + thumbnail (only if Telegram selected) ----
  if (hasTg) {
    step(job, 'video', 'running');
    job.stage = '⬆️ Uploading video to Telegram…';
    const { msg: videoMsg, size } = await sendVideo(job, inputVideo, finalPath, p.title, p.thumbPath, tgRange[0], tgRange[1]);
    step(job, 'video', 'done');

    // The trailer lives in the same Telegram video channel, so the player
    // streams it from there and the metadata message carries its ids.
    if (trailerPath) {
      step(job, 'ttg', 'running');
      job.stage = '⬆️ Uploading trailer to Telegram…';
      const tmsg = await sendVideo(job, inputVideo, trailerPath, `${p.title} (trailer)`, null, tgTrailerRange[0], tgTrailerRange[1]);
      const tdoc = tmsg.msg.document || tmsg.msg.media?.document;
      trailerTg = {
        tg_doc_id: tdoc?.id ? String(tdoc.id) : '', tg_access_hash: tdoc?.accessHash ? String(tdoc.accessHash) : '',
        tg_file_ref: refToBase64(tdoc?.fileReference), tg_size: tdoc?.size ? Number(tdoc.size) : tmsg.size,
        tg_mime: tdoc?.mimeType || 'video/mp4', tg_channel: config.videoChannel, tg_msg_id: tmsg.msg.id,
        tg_filename: (p.trailerName || 'trailer.mp4').replace(/\.[^.]+$/, '') + '.mp4',
      };
      jlog(job, `Trailer uploaded to Telegram (msg ${tmsg.msg.id})`);
      step(job, 'ttg', 'done');
    }

    step(job, 'thumb', 'running');
    job.stage = '⬆️ Uploading thumbnail to Telegram…'; job.percent = Math.min(94, thumbRange[1]);
    jlog(job, 'Uploading thumbnail');
    const thumbMsg = await tg.sendFile(inputThumb, { file: p.thumbPath, forceDocument: false, workers: 2 });
    step(job, 'thumb', 'done');

    const doc = videoMsg.document || videoMsg.media?.document;
    const photo = thumbMsg.photo || thumbMsg.media?.photo;
    // Telegram's own label for a card-sized version of this photo. Saved with the
    // metadata so the backend can read the poster in one call instead of asking
    // the channel for the message and then searching its sizes.
    const thumbType = (() => {
      const sizes = (photo?.sizes || []).filter((s) => s && typeof s.w === 'number' && s.w > 0
        && s.className !== 'PhotoStrippedSize' && s.className !== 'PhotoCachedSize');
      if (!sizes.length) return '';
      const small = sizes.filter((s) => s.w <= 480).sort((a, b) => b.w - a.w);
      const pick = small[0] || sizes.slice().sort((a, b) => a.w - b.w)[0];
      return pick.type || '';
    })();
    tgInfo = {
      video: {
        tg_doc_id: doc?.id ? String(doc.id) : '', tg_access_hash: doc?.accessHash ? String(doc.accessHash) : '',
        tg_file_ref: refToBase64(doc?.fileReference), tg_size: doc?.size ? Number(doc.size) : size,
        tg_mime: doc?.mimeType || 'video/mp4', tg_channel: config.videoChannel, tg_msg_id: videoMsg.id,
        tg_filename: p.origName.replace(/\.[^.]+$/, '') + '.mp4',
      },
      thumbnail: {
        thumb_doc_id: photo?.id ? String(photo.id) : '', thumb_access_hash: photo?.accessHash ? String(photo.accessHash) : '',
        thumb_file_ref: refToBase64(photo?.fileReference), thumb_size: p.thumbSize, thumb_msg_id: thumbMsg.id,
        thumb_stype: thumbType,
      },
      meta_msg_id: null,
    };
  }

  // ---- BestFile target: video file only ----
  // A BestFile failure must not throw away the Telegram upload that already
  // succeeded: report it, finish the job, and let the link be added by hand.
  let bfInfo = null;
  if (hasBf) {
    step(job, 'bestfile', 'running');
    job.stage = '⬆️ Uploading video to BestFile…';
    try {
      bfInfo = await bfUpload(job, finalPath, bfRange[0], bfRange[1]);
      step(job, 'bestfile', 'done');
      jlog(job, `BestFile upload done → ${bfInfo.download_link}`);
    } catch (e) {
      bfInfo = null;
      job.bestfileError = e.message;
      bfStatus = { state: e.message === BF_CF_HINT ? 'blocked' : 'error', message: e.message, checkedAt: Date.now() };
      step(job, 'bestfile', 'error');
      jlog(job, '⚠️ BestFile skipped: ' + e.message);
      jlog(job, 'Telegram upload continues; add the BestFile link later with the "BestFile link" button.');
    }
  }

  // The trailer is stored on both sides as well: Telegram above, BestFile here.
  if (hasBf && trailerPath) {
    step(job, 'tbf', 'running');
    job.stage = '⬆️ Uploading trailer to BestFile…';
    try {
      trailerBf = await bfUpload(job, trailerPath, bfTrailerRange[0], bfTrailerRange[1]);
      jlog(job, `Trailer on BestFile → ${trailerBf.download_link}`);
      step(job, 'tbf', 'done');
    } catch (e) {
      job.trailerError = e.message;
      step(job, 'tbf', 'error');
      jlog(job, '⚠️ Trailer BestFile upload skipped: ' + e.message);
      jlog(job, 'Trailer Telegram par save hai; BestFile link "🎬 Trailer link" button se add karo.');
    }
  }

  const bfDone = !!bfInfo;

  // ---- Build metadata (BestFile link lives inside the metadata) ----
  const metadata = {
    t: 'meta', id: `local-${Date.now()}`, title: p.title, description: p.description || '',
    exclusive: !!p.exclusive,
    premium: !!p.premium,
    targets: bfDone ? targets : targets.filter((t) => t !== 'bestfile'),
    views: 0, likes: 0, shares: 0, likedBy: [], duration,
    createdAt: Math.floor(Date.now() / 1000),
  };
  if (hasTg) {
    metadata.video = tgInfo.video;
    metadata.thumbnail = tgInfo.thumbnail;
  }
  if (trailerTg || trailerBf) {
    metadata.trailer = {
      ...(trailerTg || {}),
      ...(trailerBf
        ? { bestfile: { download_id: trailerBf.download_id, download_link: trailerBf.download_link, size: fs.statSync(trailerPath).size } }
        : {}),
    };
  }
  if (bfDone) {
    metadata.bestfile = {
      download_id: bfInfo.download_id, download_link: bfInfo.download_link,
      size: fs.statSync(finalPath).size,
    };
  }

  // ---- Metadata ALWAYS sent to Telegram (holds the BestFile link too) ----
  step(job, 'meta', 'running');
  job.stage = '⬆️ Saving metadata to Telegram…'; job.percent = 97; jlog(job, 'Sending metadata to Telegram');
  const metaMsg = await tg.sendMessage(inputMeta, { message: JSON.stringify(metadata) });
  metadata.meta_msg_id = metaMsg.id;
  if (tgInfo) tgInfo.meta_msg_id = metaMsg.id;
  step(job, 'meta', 'done');

  localMetadata.unshift({ ...metadata, is_fast_start: true });
  saveMetadata();
  job.result = {
    id: metadata.id, targets, telegram: hasTg, bestfile: bfDone, trailer: !!trailerTg || !!trailerBf,
    ...(job.bestfileError ? { bestfileError: job.bestfileError } : {}),
    ...(job.trailerError ? { trailerError: job.trailerError } : {}),
  };
}

// ================= Job: attach an existing trailer link =================
// The trailer file is often already on BestFile while the panel's own upload of
// it failed (Cloudflare). This fills only the BestFile half of the trailer and
// leaves the Telegram ids from the original upload untouched.
async function doAttachTrailer(job, v, link) {
  step(job, 'check', 'running');
  job.stage = 'Trailer link check kar raha hoon…'; job.percent = 5;
  const idMatch = link.match(/bestfile\.io\/(?:en\/)?([A-Za-z0-9]+)/i);
  jlog(job, idMatch ? `BestFile trailer id: ${idMatch[1]}` : 'BestFile id link se nahi mila — link as-is save hoga');

  // Pehle check: trailer Telegram par already hai ya nahi. Hone par sirf BestFile
  // link jodta hai; na hone par trailer sirf BestFile se chalega.
  const hasTgTrailer = !!(v.trailer && v.trailer.tg_doc_id);
  jlog(job, hasTgTrailer
    ? 'Trailer pehle se Telegram par hai — sirf BestFile link add hoga'
    : 'Telegram trailer nahi hai — player sirf BestFile trailer use karega');
  step(job, 'check', 'done');

  step(job, 'bestfile', 'running');
  job.stage = 'Trailer ka BestFile link save kar raha hoon…'; job.percent = 40;
  v.trailer = {
    ...(v.trailer || {}),
    bestfile: {
      download_id: idMatch ? idMatch[1] : (v.trailer?.bestfile?.download_id || ''),
      download_link: link,
      size: v.trailer?.bestfile?.size || Number(v.trailer?.tg_size) || 0,
    },
  };
  saveMetadata();
  step(job, 'bestfile', 'done');
  job.percent = 55;

  step(job, 'meta', 'running');
  job.stage = 'Metadata Telegram par update kar raha hoon…'; job.percent = 70;
  if (!v.meta_msg_id) throw new Error('Is video ka metadata message id nahi hai — pehle Telegram se sync karo');
  await ensureConnected();
  const inputMeta = await tg.getInputEntity(config.metaChannel);
  await tg.editMessage(inputMeta, { message: v.meta_msg_id, text: JSON.stringify(tgMetaOf(v)) });
  step(job, 'meta', 'done');
  jlog(job, `Trailer BestFile link saved → ${link}`);

  job.result = { id: v.id, trailer: link, telegramTrailer: hasTgTrailer ? 'kept' : 'none' };
}

// ================= Job: re-process =================
async function doReprocess(job, videoId) {
  const v = localMetadata.find((x) => x.id === videoId);
  if (!v) throw new Error('Video not found in local metadata');
  const oldMsgId = Number(v.video.tg_msg_id);
  const size = Number(v.video.tg_size) || 0;
  if (!ffmpegAvailable) throw new Error('ffmpeg not found — run "npm install" or install ffmpeg.');

  const dl = path.join(WORK_DIR, `dl-${job.id}.mp4`);
  const fixed = path.join(WORK_DIR, `fix-${job.id}.mp4`);
  const thumb = path.join(WORK_DIR, `th-${job.id}.jpg`);
  job.temp.push(dl, fixed, thumb);

  // 1. download
  step(job, 'download', 'running');
  const tickD = stage(job, 'Downloading from Telegram', 0, 30, size);
  const msg = await fetchMessage(config.videoChannel, oldMsgId);
  await tg.downloadMedia(msg, { outputFile: dl, progressCallback: (d, t) => tickD(Number(d), Number(t) || size) });
  const dlSize = fs.statSync(dl).size;
  tickD(dlSize, dlSize);
  step(job, 'download', 'done');

  // 2. check
  job.stage = 'Checking where moov atom is…'; job.percent = 31; step(job, 'check', 'running');
  const info = analyzeMp4(dl);
  jlog(job, `Atoms: ${info.atoms.slice(0, 6).join(', ')}`);
  step(job, 'check', 'done');
  if (info.fastStart) {
    ['convert', 'connect', 'video', 'meta', 'cleanup'].forEach((k) => step(job, k, 'skipped'));
    job.stage = 'moov already at start ✅ — nothing to do';
    v.is_fast_start = true; saveMetadata();
    job.result = { skipped: true };
    jlog(job, '✅ Already fast-start — nothing to re-upload');
    return;
  }

  // 3. convert
  step(job, 'convert', 'running');
  const tickC = stage(job, 'Converting: moving moov to start (no re-encode)', 32, 50, dlSize);
  await remuxFastStart(dl, fixed, (b) => tickC(b, dlSize));
  if (!analyzeMp4(fixed).fastStart) throw new Error('Converted file still is not fast-start');
  rm(dl);
  step(job, 'convert', 'done');
  jlog(job, 'moov is now at the START');

  // 4. old thumbnail (optional)
  if (v.thumbnail?.thumb_msg_id) {
    try {
      const tm = await fetchMessage(config.thumbChannel, v.thumbnail.thumb_msg_id);
      await tg.downloadMedia(tm, { outputFile: thumb });
    } catch (e) { jlog(job, '⚠️ Thumbnail not re-attached: ' + e.message); }
  }

  const targets = (v.targets || ['telegram']).filter((t) => t === 'telegram' || t === 'bestfile');
  const hasTg = targets.includes('telegram');
  const hasBf = targets.includes('bestfile');

  // 5. upload new (to each selected target)
  let newMsg = null, newSize = 0, doc = null;
  if (hasTg) {
    job.stage = '⬆️ Uploading to Telegram…'; job.detail = ''; job.speed = ''; job.eta = ''; step(job, 'connect', 'running');
    await ensureConnected();
    const inputVideo = await tg.getInputEntity(config.videoChannel);
    step(job, 'connect', 'done');
    step(job, 'video', 'running');
    job.stage = '⬆️ Uploading to Telegram…';
    const r = await sendVideo(job, inputVideo, fixed, v.title, thumb, 51, 85);
    newMsg = r.msg; newSize = r.size;
    step(job, 'video', 'done');
    doc = newMsg.document || newMsg.media?.document;
  }

  let bfInfo = null;
  if (hasBf) {
    job.stage = '⬆️ Uploading to BestFile…';
    try {
      bfInfo = await bfUpload(job, fixed, hasTg ? 85 : 51, 95);
      jlog(job, `BestFile re-upload done → ${bfInfo.download_link}`);
    } catch (e) {
      bfInfo = null;
      job.bestfileError = e.message;
      jlog(job, '⚠️ BestFile skipped: ' + e.message);
    }
  }
  const bfDone = !!bfInfo;

  // 6. update local + Telegram metadata
  step(job, 'meta', 'running');
  job.stage = 'Updating metadata'; job.percent = 92; jlog(job, 'Updating metadata');
  const updated = { ...v, is_fast_start: true };
  if (hasTg) {
    updated.video = {
      ...v.video, tg_doc_id: doc?.id ? String(doc.id) : '', tg_access_hash: doc?.accessHash ? String(doc.accessHash) : '',
      tg_file_ref: refToBase64(doc?.fileReference), tg_size: doc?.size ? Number(doc.size) : newSize,
      tg_mime: doc?.mimeType || 'video/mp4', tg_channel: config.videoChannel, tg_msg_id: newMsg.id,
    };
  }
  if (bfDone) {
    updated.bestfile = {
      download_id: bfInfo.download_id, download_link: bfInfo.download_link,
      size: fs.statSync(fixed).size,
    };
  }
  if (!updated.duration) updated.duration = await probeDuration(fixed);

  // The metadata channel still points at the OLD message → edit it (or create one if none exists).
  if (hasTg) {
    const inputMeta = await tg.getInputEntity(config.metaChannel);
    let metaId = v.meta_msg_id || (await findMetaMessage(oldMsgId));
    const text = JSON.stringify(tgMetaOf(updated));
    if (metaId) {
      await tg.editMessage(inputMeta, { message: metaId, text });
      jlog(job, `Metadata message ${metaId} updated in Telegram`);
    } else {
      const m = await tg.sendMessage(inputMeta, { message: text });
      metaId = m.id;
      jlog(job, `No old metadata message found → created new one (${metaId})`);
    }
    updated.meta_msg_id = metaId;
  }
  localMetadata[localMetadata.findIndex((x) => x.id === videoId)] = updated;
  saveMetadata();
  step(job, 'meta', 'done');

  // 7. delete old video message last (everything else already succeeded)
  if (hasTg) {
    step(job, 'cleanup', 'running');
    job.stage = 'Deleting old video message'; job.percent = 97;
    const inputVideo = await tg.getInputEntity(config.videoChannel);
    try { await tg.deleteMessages(inputVideo, [oldMsgId], { revoke: true }); jlog(job, 'Old message deleted'); }
    catch (e) { jlog(job, '⚠️ Could not delete old message: ' + e.message); }
    step(job, 'cleanup', 'done');
  }
  job.result = {
    newMsgId: newMsg?.id, targets, telegram: hasTg, bestfile: bfDone,
    ...(job.bestfileError ? { bestfileError: job.bestfileError } : {}),
  };
}

// ================= Sync =================
async function syncVideosFromTelegram() {
  await ensureConnected();
  const peer = await tg.getInputEntity(config.videoChannel);
  const found = new Map();
  let offsetId = 0, fetched = 0;
  for (let page = 0; page < 100; page++) {
    const r = await tg.invoke(history(peer, { offsetId, limit: 100 }));
    const msgs = r.messages || [];
    if (!msgs.length) break;
    fetched += msgs.length;
    for (const m of msgs) {
      const d = docOf(m);
      if (!d || !String(d.mimeType || '').startsWith('video/')) continue;
      const va = (d.attributes || []).find((a) => a.className === 'DocumentAttributeVideo');
      found.set(m.id, {
        id: `tg-${m.id}`, title: m.message || d.attributes?.find((a) => a.fileName)?.fileName || 'Untitled', description: '',
        exclusive: false, premium: false, duration: va ? Math.round(Number(va.duration)) : 0, views: 0, likes: 0, shares: 0, likedBy: [],
        video: {
          tg_doc_id: String(d.id), tg_access_hash: String(d.accessHash), tg_file_ref: refToBase64(d.fileReference),
          tg_size: Number(d.size), tg_mime: d.mimeType, tg_channel: config.videoChannel, tg_msg_id: m.id,
          tg_filename: d.attributes?.find((a) => a.fileName)?.fileName || 'video.mp4',
        },
        thumbnail: { thumb_doc_id: '', thumb_access_hash: '', thumb_file_ref: '', thumb_size: 0, thumb_msg_id: null, thumb_stype: '' },
        is_fast_start: null, // unknown until re-process checks it
        createdAt: typeof m.date === 'number' ? m.date : Math.floor(Date.now() / 1000),
      });
    }
    offsetId = msgs[msgs.length - 1].id; // oldest message of this page
    if (msgs.length < 100) break;
  }
  const have = new Set(localMetadata.map((v) => Number(v.video?.tg_msg_id)));
  const fresh = [...found.values()].filter((v) => !have.has(v.video.tg_msg_id));
  localMetadata = [...fresh, ...localMetadata];
  saveMetadata();
  return { total: localMetadata.length, added: fresh.length, scanned: fetched };
}

// ================= Express =================
const app = express();
const upload = multer({
  storage: multer.diskStorage({
    destination: WORK_DIR,
    filename: (req, file, cb) => cb(null, `up-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 4 * 1024 * 1024 * 1024 },
});
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/api/health', (req, res) => res.json({ ok: true, data: { status: 'up', ffmpeg: ffmpegAvailable, telegram: tgReady, bestfile: bfStatus.state === 'connected', bestfileStatus: bfStatus } }));
// Re-run the BestFile login check (e.g. after pasting new bestfileCookies and restarting, or a network change).
app.post('/api/bestfile/check', async (req, res) => res.json({ ok: true, data: await bfCheck() }));
// Open a real browser window so you can click the Cloudflare check and sign in.
app.post('/api/bestfile/browser-login', async (req, res) => {
  if (!['http://localhost:3000', 'http://127.0.0.1:3000'].includes(req.get('origin'))) {
    return res.status(403).json({ ok: false, error: 'Open browser login from the local admin panel.' });
  }
  res.json({ ok: true, data: await app_bfBrowserLogin() });
});
app.get('/api/ffmpeg-status', (req, res) => res.json({ ok: true, data: { available: ffmpegAvailable } }));
app.get('/api/videos', (req, res) => res.json({ ok: true, data: { videos: localMetadata, nextCursor: null } }));
app.get('/api/jobs', (req, res) => res.json({ ok: true, data: { jobs: [...jobs.values()].reverse().map(publicJob) } }));
app.get('/api/jobs/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  j ? res.json({ ok: true, data: publicJob(j) }) : res.status(404).json({ ok: false, error: 'Job not found' });
});

// Parse selected upload targets from the form. Default: Telegram.
function parseTargets(raw) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string') arr = raw.split(',').map((s) => s.trim()).filter(Boolean);
  arr = arr.filter((t) => t === 'telegram' || t === 'bestfile');
  return arr.length ? arr : ['telegram'];
}

// Upload: returns immediately with a jobId; everything else runs as a tracked job.
app.post('/api/upload', upload.fields([{ name: 'video', maxCount: 1 }, { name: 'thumb', maxCount: 1 }, { name: 'trailer', maxCount: 1 }]), (req, res) => {
  const v = req.files?.video?.[0], t = req.files?.thumb?.[0], tr = req.files?.trailer?.[0];
  const bad = (msg) => { rm(v?.path); rm(t?.path); rm(tr?.path); res.status(400).json({ ok: false, error: msg }); };
  if (!req.body.title) return bad('Title required');
  if (!v) return bad('Video required');
  const targets = parseTargets(req.body.targets);
  const needsThumb = targets.includes('telegram');
  if (needsThumb && !t) return bad('Thumbnail required (needed for Telegram upload)');
  const hasTrailer = !!tr;
  const job = createJob('upload', req.body.title, null, targets, hasTrailer);
  runJob(job, (j) => doUpload(j, {
    title: req.body.title, description: req.body.description, exclusive: req.body.exclusive === 'true', premium: req.body.premium === 'true',
    duration: parseInt(req.body.duration) || 0, videoPath: v.path, thumbPath: t?.path, thumbSize: t?.size || 0, origName: v.originalname,
    trailerPath: tr?.path, trailerName: tr?.originalname,
  }));
  res.json({ ok: true, data: { jobId: job.id, targets } });
});

app.post('/api/reprocess/:id', (req, res) => {
  const v = localMetadata.find((x) => x.id === req.params.id);
  if (!v) return res.status(404).json({ ok: false, error: 'Video not found' });
  for (const j of jobs.values()) {
    if (j.videoId === v.id && (j.status === 'queued' || j.status === 'running')) {
      return res.status(409).json({ ok: false, error: 'Already being processed', jobId: j.id });
    }
  }
  const targets = (v.targets || ['telegram']).filter((t) => t === 'telegram' || t === 'bestfile');
  const job = createJob('reprocess', v.title || v.video?.tg_filename || 'Untitled', v.id, targets);
  runJob(job, (j) => doReprocess(j, v.id));
  res.json({ ok: true, data: { jobId: job.id, targets } });
});

app.post('/api/delete/:id', (req, res) => {
  localMetadata = localMetadata.filter((v) => v.id !== req.params.id);
  saveMetadata();
  res.json({ ok: true, data: { message: 'Deleted (local list only; Telegram messages untouched)' } });
});

// Add a BestFile link by hand. Needed when Cloudflare blocks the automated
// login: the Telegram side of the upload succeeds and the link is filled in
// afterwards. Updates the local record and edits the Telegram metadata message.
app.post('/api/bestfile/:id/link', async (req, res) => {
  const v = localMetadata.find((x) => x.id === req.params.id);
  if (!v) return res.status(404).json({ ok: false, error: 'Video not found' });

  const link = String((req.body && req.body.download_link) || '').trim();
  if (!/^https?:\/\/\S+$/i.test(link)) {
    return res.status(400).json({ ok: false, error: 'Valid http(s) link required' });
  }

  const idMatch = link.match(/bestfile\.io\/(?:en\/)?([A-Za-z0-9]+)/i);
  v.bestfile = {
    download_id: idMatch ? idMatch[1] : (v.bestfile?.download_id || ''),
    download_link: link,
    size: v.bestfile?.size || v.video?.tg_size || 0,
  };
  if (!Array.isArray(v.targets)) v.targets = ['telegram'];
  if (!v.targets.includes('bestfile')) v.targets.push('bestfile');

  let telegram = 'skipped (no metadata message id)';
  try {
    if (v.meta_msg_id) {
      const inputMeta = await tg.getInputEntity(config.metaChannel);
      await tg.editMessage(inputMeta, { message: v.meta_msg_id, text: JSON.stringify(tgMetaOf(v)) });
      telegram = 'updated';
    }
  } catch (e) {
    telegram = 'failed: ' + e.message;
  }

  saveMetadata();
  res.json({ ok: true, data: { video: v, telegram } });
});

// Add a trailer's BestFile link by hand. The trailer file may already be on
// BestFile while the panel's upload of it failed. Runs as a tracked job so the
// panel shows each step live, then edits the Telegram metadata message.
app.post('/api/trailer/:id/link', async (req, res) => {
  const v = localMetadata.find((x) => x.id === req.params.id);
  if (!v) return res.status(404).json({ ok: false, error: 'Video not found' });

  const link = String((req.body && req.body.download_link) || '').trim();
  if (!/^https?:\/\/\S+$/i.test(link)) {
    return res.status(400).json({ ok: false, error: 'Valid http(s) link required' });
  }

  for (const j of jobs.values()) {
    if (j.videoId === v.id && j.kind === 'trailer' && (j.status === 'queued' || j.status === 'running')) {
      return res.status(409).json({ ok: false, error: 'Trailer already being saved', jobId: j.id });
    }
  }

  const job = createJob('trailer', v.title || v.video?.tg_filename || 'Untitled', v.id, v.targets || []);
  runJob(job, (j) => doAttachTrailer(j, v, link));
  res.json({ ok: true, data: { jobId: job.id, telegramTrailer: !!(v.trailer && v.trailer.tg_doc_id) } });
});

app.post('/api/sync-videos', async (req, res) => {
  try { res.json({ ok: true, data: await syncVideosFromTelegram() }); }
  catch (e) { console.error('Sync error:', e); res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/export', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename=intimora-metadata.json');
  res.json(localMetadata);
});

const PORT = 3000;
// 127.0.0.1 only: this panel holds your Telegram session, so nobody else on your Wi-Fi may reach it.
app.listen(PORT, '127.0.0.1', () => console.log(`\n🎬 Intimora Local Admin\n👉 http://localhost:${PORT}\n`))
  .on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\n❌ Port ${PORT} pehle se use mein hai — panel shayad already chal raha hai.\n   http://localhost:${PORT} kholo, ya purani panel window/node process band karke dobara start karo.\n`);
    } else {
      console.error('❌ Server start nahi hua:', e.message);
    }
    process.exit(1);
  });
