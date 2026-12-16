// BestFile helper for the Vercel/Node backend.
// Resolves a BestFile page link (https://bestfile.io/<id>/file) to the signed
// Backblaze B2 URL that actually serves the bytes.
//
// Flow: GET /en/<id>/file (CSRF token + session cookie) ->
//   POST /<id>/download/create (JSON download_link) -> follow redirects -> B2.
// There is no sign-in step: /en/login is behind a bot challenge and answers 403,
// while the file page itself issues everything the create call needs.

const https = require("https");
const http = require("http");
const tls = require("tls");

const BF_HOST = "bestfile.io";

// Cloudflare challenges requests from cloud hosts (Vercel, Render) with a 403
// "Just a moment..." page, so the scrape never reaches BestFile from there. The
// origin server behind Cloudflare (Namecheap hosting) answers the same page,
// create call and redirect chain directly when it is addressed by IP with the
// bestfile.io name in Host and TLS SNI. BESTFILE_ORIGIN_IP overrides the address
// if it ever moves; when the origin cannot answer, the normal path is tried.
const BF_ORIGIN_IP = String(process.env.BESTFILE_ORIGIN_IP || "66.29.138.109").trim();
const BF_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";

// Every network call is bounded: a serverless request must never hang on BestFile.
const REQ_TIMEOUT_MS = 12000;

// Cloud hosts are the ones that hang on bestfile.io: the page, the create call and
// the redirect chain are the same host, so the connection is reused, and IPv4 is
// forced because a broken IPv6 route on the host looks exactly like a stalled
// request (an 8 s timeout and a silent fall back to the Telegram stream).
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 24, family: 4, timeout: REQ_TIMEOUT_MS });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 24, family: 4, timeout: REQ_TIMEOUT_MS });

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => k + "=" + v).join("; ");
}

function storeCookies(jar, setCookie) {
  if (!setCookie) return jar;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const c of list) {
    const m = c.match(/^([^=]+)=([^;]*)/);
    if (m) jar[m[1].trim()] = m[2];
  }
  return jar;
}

function csrfFrom(html) {
  const m = (html || "").match(/csrf-token" content="([^"]+)"/);
  return m ? m[1] : "";
}

// Cloudflare scores a request by more than its User-Agent: a bare client looks
// like a bot and gets the "Just a moment..." page even for a plain page load, so
// the same header set a real Chrome sends travels with every call.
const BROWSER_HEADERS = {
  "User-Agent": BF_UA,
  "Accept-Language": "en-US,en;q=0.9",
  "sec-ch-ua": '"Chromium";v="120", "Not(A:Brand";v="24", "Google Chrome";v="120"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "Upgrade-Insecure-Requests": "1",
};

// Vercel and Render give every function their own datacenter address, and such an
// address can make bestfile.io answer with a managed challenge. So the scrape
// tries the function's own address FIRST — most hosts can resolve the page and
// answer in a few seconds — and only leaves through a proxy when that direct
// attempt is challenged or blocked: BESTFILE_PROXY_URL (http:// or https://,
// optional user:pass) or BESTFILE_PROXY_LIST. The built-in pool below is the last
// resort, since public proxies come and go. One scrape runs page -> create ->
// redirect through a single egress, and when one egress fails the next is tried
// instead of giving up and streaming from Telegram.
function normalizeProxy(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  return /^https?:\/\//i.test(v) ? v : "http://" + v;
}

function splitProxies(value) {
  return String(value || "")
    .split(/[\s,]+/)
    .map(normalizeProxy)
    .filter(Boolean);
}

// Public CONNECT proxies that answered the whole bestfile.io chain (page, create
// and the B2 redirect) when they were checked. They come and go, which is why a
// failure only parks one: the rest of the pool is tried on the next attempt.
const BF_PROXY_BUILTIN = [
  "http://34.105.252.3:3128",
  "http://45.55.139.13:5533",
  "http://130.110.103.245:3128",
  "http://59.15.44.65:3128",
  "http://203.86.122.227:3128",
  "http://43.128.144.133:18080",
  "http://43.161.205.36:80",
  "http://193.124.33.31:2052",
  "http://90.156.160.234:3128",
  "http://173.212.207.102:1214",
  "http://43.155.62.157:443",
  "http://103.130.61.61:8081",
  "http://103.237.102.191:11111",
];

const PROXY_POOL = [...new Set([
  ...splitProxies(process.env.BESTFILE_PROXY_URL),
  ...splitProxies(process.env.BESTFILE_PROXY_LIST),
  ...BF_PROXY_BUILTIN.map(normalizeProxy),
])];
if (!PROXY_POOL.length) PROXY_POOL.push(""); // direct, exactly as before

// "" is the function's own address: it is attempted before any proxy.
let activeProxy = "";
const PROXY_PARK_MS = Math.max(60000, Number(process.env.BESTFILE_PROXY_PARK_MS) || 10 * 60 * 1000);
const proxyParkedUntil = new Map();

function proxyLabel(proxy) {
  if (!proxy) return "direct";
  try {
    const u = new URL(proxy);
    return u.hostname + (u.port ? ":" + u.port : "");
  } catch {
    return "proxy";
  }
}

// The proxies to try for one scrape, best-known first: the last one that worked
// comes first, proxies parked after a failure come last, and a single-proxy pool
// stays single.
function proxyAttempts(max) {
  const now = Date.now();
  const live = PROXY_POOL.filter((p) => !(proxyParkedUntil.get(p) > now));
  const order = live.length ? live : PROXY_POOL.slice();
  const start = Math.max(0, order.indexOf(activeProxy));
  const out = [];
  for (let i = 0; i < order.length && out.length < max; i++) out.push(order[(start + i) % order.length]);
  return out;
}

function proxyTunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = new URL(proxy);
    } catch {
      reject(new Error("BestFile proxy is not a valid URL"));
      return;
    }
    const secure = p.protocol === "https:";
    const mod = secure ? https : http;
    const headers = {};
    if (p.username) {
      const cred = decodeURIComponent(p.username) + ":" + decodeURIComponent(p.password || "");
      headers["Proxy-Authorization"] = "Basic " + Buffer.from(cred).toString("base64");
    }
    const req = mod.request({
      hostname: p.hostname,
      port: Number(p.port || (secure ? 443 : 80)),
      method: "CONNECT",
      path: host + ":" + port,
      headers,
      timeout: REQ_TIMEOUT_MS,
      agent: false,
      family: 4,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error("BestFile proxy refused CONNECT (" + res.statusCode + ")"));
        return;
      }
      resolve(socket);
    });
    req.on("timeout", () => req.destroy(new Error("BestFile proxy connect timed out")));
    req.on("error", reject);
    req.end();
  });
}

// Raw request to any host. Always resolves/rejects within REQ_TIMEOUT_MS.
async function rawRequest(urlStr, { method = "GET", headers = {}, body = null, proxy = activeProxy } = {}) {
  const u = new URL(urlStr);
  const mod = u.protocol === "http:" ? http : https;
  const finalHeaders = { ...BROWSER_HEADERS, ...headers };
  if (body) finalHeaders["Content-Length"] = Buffer.byteLength(body);

  const options = {
    hostname: u.hostname,
    path: u.pathname + u.search,
    method,
    headers: finalHeaders,
    timeout: REQ_TIMEOUT_MS,
    family: 4,
  };
  if (!proxy && BF_ORIGIN_IP && u.hostname === BF_HOST) {
    // Host and SNI stay bestfile.io (certificate and routing match); only the
    // address that is dialled is the origin behind Cloudflare.
    options.lookup = (hostname, opts, cb) => {
      if (opts && opts.all) return cb(null, [{ address: BF_ORIGIN_IP, family: 4 }]);
      return cb(null, BF_ORIGIN_IP, 4);
    };
  }
  if (proxy) {
    // One tunnel per hop: a CONNECT socket belongs to a single host, and the
    // redirect chain crosses bestfile.io -> Backblaze anyway.
    const port = Number(u.port || (u.protocol === "http:" ? 80 : 443));
    const socket = await proxyTunnel(proxy, u.hostname, port);
    options.createConnection =
      u.protocol === "http:" ? () => socket : () => tls.connect({ socket, servername: u.hostname });
  } else {
    options.agent = u.protocol === "http:" ? httpAgent : httpsAgent;
  }

  return new Promise((resolve, reject) => {
    const req = mod.request(options, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf-8"),
        })
      );
    });
    req.on("timeout", () => req.destroy(new Error("BestFile request timed out (" + urlStr + ")")));
    req.on("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

// Follow the BestFile redirect chain (bestfile.io -> Backblaze B2) and return the
// first URL that actually serves bytes. Node's https does not follow redirects.
async function bfResolveFinalUrl(link, jar, proxy, maxHops = 6) {
  let url = link;
  for (let i = 0; i < maxHops; i++) {
    const headers = { Range: "bytes=0-0" };
    const cookie = cookieHeader(jar);
    if (cookie) headers.Cookie = cookie;
    const r = await rawRequest(url, { method: "GET", headers, proxy });
    const loc = r.headers && r.headers.location ? String(r.headers.location) : "";
    if (r.status >= 300 && r.status < 400 && loc) {
      const next = new URL(loc, url).toString();
      // A location on the storage host is already the signed direct link; no
      // point downloading a byte of it just to learn the address.
      if (!next.includes(BF_HOST)) return next;
      url = next;
      continue;
    }
    if (r.status === 200 || r.status === 206) return url;
    return null;
  }
  return null;
}

// The page's own session: its CSRF token and the cookies that go with it.
async function bfPageSession(pageId, proxy) {
  const jar = {};
  const r = await rawRequest(`https://${BF_HOST}/en/${encodeURIComponent(pageId)}/file`, {
    headers: { Accept: "text/html" },
    proxy,
  });
  storeCookies(jar, r.headers["set-cookie"]);
  const csrf = csrfFrom(r.body);
  if (r.status !== 200 || !csrf) return null;
  return { jar, csrf };
}

async function bfCreateLink(pageId, { jar, csrf }, proxy) {
  const r = await rawRequest(`https://${BF_HOST}/${encodeURIComponent(pageId)}/download/create`, {
    method: "POST",
    proxy,
    headers: {
      Cookie: cookieHeader(jar),
      "X-CSRF-TOKEN": csrf,
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json",
      Referer: `https://${BF_HOST}/en/${encodeURIComponent(pageId)}/file`,
    },
  });
  storeCookies(jar, r.headers["set-cookie"]);
  if (r.status !== 200) return null;
  try {
    const data = JSON.parse(r.body);
    return data && typeof data.download_link === "string" ? data.download_link : null;
  } catch {
    return null;
  }
}

// Get a fresh CDN (B2) signed URL for a BestFile download_link (page URL).
// Returns the direct Backblaze B2 URL, or null on failure — never throws and
// never holds a request open longer than the total budget below.
const TOTAL_BUDGET_MS = 30000;

// Resolving one page costs three BestFile round trips, and a listing asks for the
// same pages again on the next request. The signed B2 link keeps working for a
// while, so it is remembered for a short window and concurrent requests for the
// same page share one resolution instead of repeating it.
// The signed Backblaze URL is good for an hour, so the resolved link is kept well
// inside that: one scrape per video per window instead of one per visitor.
const CDN_TTL_MS = Math.max(1000, Number(process.env.BESTFILE_CDN_TTL_MS) || 45 * 60 * 1000);
const CDN_MAX_ENTRIES = 500;
const cdnCache = new Map(); // pageId -> { url, at }
const cdnInflight = new Map(); // pageId -> Promise<string|null>

function pageIdOf(downloadLink) {
  if (typeof downloadLink !== "string") return "";
  const m = downloadLink.match(
    new RegExp("https?://" + BF_HOST.replace(/\./g, "\\.") + "/([^/]+)/file", "i")
  );
  return m ? m[1] : "";
}

function rememberCdnUrl(pageId, url) {
  if (!pageId || !url) return;
  if (cdnCache.size >= CDN_MAX_ENTRIES) {
    // Oldest first: a Map keeps insertion order, and a re-set refreshes it.
    cdnCache.delete(cdnCache.keys().next().value);
  }
  cdnCache.set(pageId, { url, at: Date.now() });
}

// `fresh` skips the in-memory cache, so the caller gets a link signed for this
// request instead of one issued earlier (the signed file URL expires).
async function bfGetCdnUrl(downloadLink, { fresh = false, budgetMs = TOTAL_BUDGET_MS } = {}) {
  const pageId = pageIdOf(downloadLink);
  if (!pageId) return null;
  if (!fresh) {
    const hit = cdnCache.get(pageId);
    if (hit && Date.now() - hit.at < CDN_TTL_MS) return hit.url;
  }

  let work = fresh ? null : cdnInflight.get(pageId);
  if (!work) {
    // The resolution is not cancelled when a caller stops waiting for it: the
    // answer still lands in the cache, so the play request that follows is a
    // redirect instead of another scrape.
    const started = bfGetCdnUrlInner(downloadLink, fresh)
      .then((url) => { rememberCdnUrl(pageId, url); return url; })
      .catch(() => null)
      .finally(() => { if (cdnInflight.get(pageId) === started) cdnInflight.delete(pageId); });
    work = started;
    if (!fresh) cdnInflight.set(pageId, work);
  }

  if (budgetMs <= 0) return work;
  let timer;
  const budget = new Promise((resolve) => { timer = setTimeout(() => resolve(null), budgetMs); });
  try {
    return await Promise.race([work, budget]);
  } finally {
    clearTimeout(timer);
  }
}

// One scrape through one proxy: the page session, the create call and the
// redirect chain all leave from the same address, because Cloudflare's cookie is
// tied to the connection that earned it.
async function bfResolvePage(pageId, proxy) {
  try {
    const session = await bfPageSession(pageId, proxy);
    if (!session) return null;

    let link = await bfCreateLink(pageId, session, proxy);
    if (!link) {
      // A stale page session answers 419; one fresh page is enough to retry.
      const retry = await bfPageSession(pageId, proxy);
      if (!retry) return null;
      link = await bfCreateLink(pageId, retry, proxy);
      if (!link) return null;
      session.jar = retry.jar;
    }

    return await bfResolveFinalUrl(link, session.jar, proxy);
  } catch (e) {
    console.error("bfGetCdnUrl error:", e.message);
    return null;
  }
}

async function bfGetCdnUrlInner(downloadLink, fresh = false) {
  const pageId = pageIdOf(downloadLink);
  if (!pageId) return null;

  // Direct first, then the proxies. A host whose own address can resolve the page
  // never pays for a proxy, and a challenged one parks direct so the next play
  // goes straight to the pool instead of waiting on the same refusal again.
  const directParked = proxyParkedUntil.get("") > Date.now();
  const attempts = [...(directParked ? [] : [""]), ...proxyAttempts(Math.min(4, PROXY_POOL.length)).filter(Boolean)];
  if (!attempts.length) attempts.push("");
  for (let i = 0; i < attempts.length; i++) {
    const proxy = attempts[i];
    activeProxy = proxy;
    const url = await bfResolvePage(pageId, proxy);
    if (url) {
      proxyParkedUntil.delete(proxy);
      return url;
    }
    proxyParkedUntil.set(proxy, Date.now() + PROXY_PARK_MS);
    if (i + 1 < attempts.length) {
      console.warn(
        "BestFile: " + proxyLabel(proxy) + " failed for " + pageId + ", trying " + proxyLabel(attempts[i + 1])
      );
    }
  }
  console.warn("BestFile: no proxy could resolve " + pageId + " (pool of " + PROXY_POOL.length + ")");
  return null;
}

// What exactly Cloudflare answered: the challenge scripts name their own type
// (managed / interactive / js), and the headers say whether this is a challenge
// or a hard block.
function challengeFingerprint(r) {
  const body = String((r && r.body) || "");
  const h = (r && r.headers) || {};
  const setCookie = h["set-cookie"];
  const cookieList = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const field = (name) => {
    const m = body.match(new RegExp(name + "\\s*:\\s*'([^']*)'"));
    return m ? m[1] : "";
  };
  return {
    status: r.status,
    server: h.server || "",
    cfRay: h["cf-ray"] || "",
    mitigated: h["cf-mitigated"] || "",
    cacheStatus: h["cf-cache-status"] || "",
    contentType: h["content-type"] || "",
    cookies: cookieList.map((c) => String(c).split("=")[0].trim()),
    challengeType: field("cType"),
    challengeZone: field("cZone"),
    widgetId: field("chlApiWidgetId") || field("cvId"),
    platformScript: /\/cdn-cgi\/challenge-platform\//.test(body),
    turnstile: /turnstile/i.test(body),
    markers: ["_cf_chl_opt", "cf-chl-widget", "challenge-form", "__cf_chl_rt_tk", "cf_chl_"].filter((m) => body.includes(m)),
    bodyStart: body.slice(0, 160).replace(/\s+/g, " "),
  };
}

// Which step of the scrape fails on this host, without guessing: the page session,
// the create call and the redirect chain are each reported with its own status.
// Only a bestfile page id is accepted, so this cannot be used to fetch anything
// else.
async function bfProbe(pageId, proxyOverride) {
  const id = String(pageId || "").replace(/[^A-Za-z0-9_-]/g, "");
  // An explicit egress is probed alone (`?proxy=` means the function's own
  // address); otherwise the probe walks what a real resolve would walk.
  let proxy = proxyOverride === undefined ? activeProxy : normalizeProxy(proxyOverride);
  const attempts = proxyOverride === undefined
    ? ["", ...proxyAttempts(Math.min(4, PROXY_POOL.length)).filter(Boolean)]
    : [proxy];
  const out = {
    id,
    egress: proxy ? "proxy:" + proxyLabel(proxy) : "direct",
    pool: PROXY_POOL.length,
    tries: [],
    steps: [],
  };
  if (!id) return out;
  const started = Date.now();
  const step = (name, extra) => out.steps.push({ step: name, ms: Date.now() - started, ...extra });

  let session = null;
  for (const candidate of attempts) {
    proxy = candidate;
    try {
      const r = await rawRequest(`https://${BF_HOST}/en/${encodeURIComponent(id)}/file`, { headers: { Accept: "text/html" }, proxy });
      const title = (r.body.match(/<title>([^<]*)</) || [])[1] || "";
      const csrf = csrfFrom(r.body);
      out.tries.push({ proxy: proxyLabel(proxy), status: r.status, csrf: Boolean(csrf) });
      step("page", {
        proxy: proxyLabel(proxy),
        status: r.status,
        csrf: Boolean(csrf),
        title: title.slice(0, 80),
        interstitial: /please wait|just a moment|__cf_chl|challenge/i.test(r.body),
        challenge: challengeFingerprint(r),
      });
      if (r.status !== 200 || !csrf) {
        session = null;
        continue;
      }
      session = { jar: {}, csrf };
      storeCookies(session.jar, r.headers["set-cookie"]);
      out.egress = proxy ? "proxy:" + proxyLabel(proxy) : "direct";
      break;
    } catch (e) {
      out.tries.push({ proxy: proxyLabel(proxy), error: e.message });
      step("page", { proxy: proxyLabel(proxy), error: e.message });
      session = null;
    }
  }
  if (!session) return out;

  let link = null;
  try {
    const r = await rawRequest(`https://${BF_HOST}/${encodeURIComponent(id)}/download/create`, {
      method: "POST",
      proxy,
      headers: {
        Cookie: cookieHeader(session.jar),
        "X-CSRF-TOKEN": session.csrf,
        "X-Requested-With": "XMLHttpRequest",
        Accept: "application/json",
        Referer: `https://${BF_HOST}/en/${encodeURIComponent(id)}/file`,
      },
    });
    let body = null;
    try { body = JSON.parse(r.body); } catch { body = null; }
    link = body && typeof body.download_link === "string" ? body.download_link : null;
    step("create", { status: r.status, link: Boolean(link), body: String(r.body).slice(0, 120) });
    if (!link) return out;
  } catch (e) {
    step("create", { error: e.message });
    return out;
  }

  try {
    const final = await bfResolveFinalUrl(link, session.jar, proxy);
    step("redirect", { final: final ? new URL(final).hostname : null });
  } catch (e) {
    step("redirect", { error: e.message });
  }
  return out;
}

module.exports = { bfGetCdnUrl, bfProbe };
