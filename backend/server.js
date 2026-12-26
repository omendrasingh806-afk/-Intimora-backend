// Express server — backend only. Reads data from Telegram, streams videos.
// Admin panel uploads directly via MTProto (browser), sends metadata here.
// Compatible with Netlify (serverless-http) and local (node functions/server.js).
const express = require("express");
const path = require("path");
const { Readable } = require("stream");
const serverless = require("serverless-http");

const store = require("./store");
const tg = require("./telegram");
const users = require("./users");
const bestfile = require("./bestfile");
const premium = require("./premium");
const phpProxy = require("./phpProxy");

// ---- Firebase Auth — token verification via REST API (no service account key needed) ----
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY;

// A browser sends the same token on every call of one session (the catalogue, a
// detail, the account). Verifying it with Google each time put a network round
// trip in front of every answer, so the verified uid is remembered per instance
// for a few minutes: the first call pays for the check, the rest are instant.
const TOKEN_UID_TTL_MS = 5 * 60 * 1000;
const tokenUids = new Map(); // token -> { uid, email, at }
function cachedTokenUid(token) {
  const hit = tokenUids.get(token);
  if (!hit) return null;
  if (Date.now() - hit.at > TOKEN_UID_TTL_MS) { tokenUids.delete(token); return null; }
  return hit;
}
function rememberTokenUid(token, uid, email) {
  // A long-lived instance must not keep every token it ever saw.
  if (tokenUids.size > 500) tokenUids.clear();
  tokenUids.set(token, { uid, email: email || "", at: Date.now() });
}

async function verifyFirebaseToken(token) {
  if (!FIREBASE_API_KEY) throw new Error("FIREBASE_API_KEY not set");
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: token, maxResults: 1 }),
    }
  );
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  if (!data.users || data.users.length === 0) throw new Error("Invalid token");
  return data.users[0];
}

// ---- Auth middleware — verify Firebase ID token ----
async function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ ok: false, error: "No auth token" });
  }
  const token = header.split(" ")[1];
  const known = cachedTokenUid(token);
  if (known) {
    req.userId = known.uid;
    req.userEmail = known.email;
    return next();
  }
  try {
    const decoded = await verifyFirebaseToken(token);
    rememberTokenUid(token, decoded.localId || "", decoded.email || "");
    req.userId = decoded.localId;
    req.userEmail = decoded.email || "";
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: "Invalid token" });
  }
}

// Optional auth: a valid Firebase token gives the uid, no token gives "".
// A signed viewer token is accepted too: that is how a plain video GET carries
// the account on a host where an Authorization header would need a preflight.
async function optionalUid(req) {
  const viewer = premium.checkViewerToken(req.query.viewer);
  if (viewer) return viewer;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return "";
  const token = header.split(" ")[1];
  const known = cachedTokenUid(token);
  if (known) return known.uid;
  try {
    const decoded = await verifyFirebaseToken(token);
    const uid = decoded.localId || "";
    if (uid) rememberTokenUid(token, uid, decoded.email || "");
    return uid;
  } catch { return ""; }
}

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// ---- CORS middleware ----
// These endpoints carry no cookies (a caller proves itself with a Bearer token),
// so the answer echoes whatever origin asked — the same rule the PHP backend
// uses. A fixed allowlist silently broke every other frontend host (www, a
// preview domain), which the browser reports as a failed request.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.set({
    "Access-Control-Allow-Origin": origin || "*",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, If-Range",
    "Access-Control-Max-Age": "86400",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, Content-Type, ETag",
  });
  // Handle OPTIONS preflight — empty 204, no HTML
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// ---- Path normalization for Netlify serverless ----
// When Netlify routes to this function, the path may be:
//   /api/health          (correct — from redirect rule)
//   /.netlify/functions/api/health  (when accessed directly)
// Normalize both to /api/* so Express routes match.
app.use((req, res, next) => {
  // Only normalize paths that are actually API calls
  if (req.url.startsWith('/.netlify/functions/api')) {
    req.url = req.url.replace(/^\/\.netlify\/functions\/api/, '/api');
  } else if (req.url.startsWith('/api')) {
    // already correct
  } else {
    // non-API path (e.g. /admin) — leave as-is
    return next();
  }
  next();
});

const PORT = parseInt(process.env.PORT, 10) || 10000;

// ---- helpers ----
function ok(res, data) { return res.json({ ok: true, data }); }
// Premium answers must never be frozen by a browser or a proxy: the state is
// decided from the clock on every call.
function noStore(res) {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  return res;
}
function fail(res, msg, code = 400) { return res.status(code).json({ ok: false, error: msg }); }

// An anonymous listing is the same answer for every visitor, so a shared cache
// (the host's own edge) may keep it for a few seconds instead of every visitor
// waiting for the backend. A signed-in answer carries that account's premium
// links, so it is never cached and never shared.
function cacheListing(req, res, seconds) {
  if (req.headers.authorization || req.query.viewer) {
    return res.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  }
  res.set("Cache-Control", `public, max-age=${seconds}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 2}`);
  // The same URL answers differently once a token is sent, so the token is part
  // of the cache key rather than something the cache has to guess about.
  res.set("Vary", "Origin, Authorization");
  return res;
}

// serialize video metadata for the public API
function publicVideo(v) {
  // A third-party record is played by its own source: it has no stream of ours
  // and its poster is the URL the client sent when it was first liked/saved.
  const external = v.external === true;
  return {
    id: v.id,
    title: v.title,
    description: v.description,
    exclusive: v.exclusive === true || v.exclusive === 'true',
    premium: v.premium === true || v.premium === 'true',
    size: v.video?.size,
    mime: v.video?.mime,
    thumbSize: v.thumbnail?.size,
    duration: v.duration,
    views: v.views,
    likes: v.likes,
    shares: v.shares,
    createdAt: v.createdAt,
    external,
    source: external ? (v.source || "") : "",
    pageUrl: external ? (v.pageUrl || "") : "",
    embedUrl: external ? (v.embedUrl || "") : "",
    streamUrl: external ? null : `/api/videos/${v.id}/stream`,
    thumbnailUrl: external ? (v.thumbnailUrl || "") : `/api/videos/${v.id}/thumbnail`,
    // `type` reports whether the link handed out is the whole file or only the
    // trailer; premium.shapeVideo sets the premium cases.
    type: "full",
    // The file's BestFile copy, so a client can link the CDN file directly
    // instead of streaming the bytes through this server. A premium video gets
    // this blanked by premium.shapeVideo; a trailer is public, so its link stays.
    bestfile: {
      download_id: (v.bestfile && v.bestfile.download_id) || "",
      download_link: (v.bestfile && v.bestfile.download_link) || "",
      size: (v.bestfile && Number(v.bestfile.size)) || 0,
      type: "full",
    },
    trailerBestfile: (v.trailer && v.trailer.bestfile && v.trailer.bestfile.download_link) || "",
  };
}

// Every public answer carries a BestFile *direct* link: the stored link is only
// the file's page, and the signed CDN URL behind it expires. It is resolved
// again for each response (never from an earlier answer) and keeps the page
// link as `page_url` when BestFile does not answer.
async function withDirectLinks(videos, { trailers = "premium", budgetMs } = {}) {
  return Promise.all((videos || []).map(async (v) => {
    if (!v || typeof v !== "object") return v;
    const page = v.bestfile && v.bestfile.download_link;
    const trailerPage = v.trailerBestfile;
    // A full-page list only resolves the trailers of premium videos: those are
    // the ones whose full link is withheld, so the trailer is what a caller can
    // actually use. A single video resolves both.
    const wantsTrailer = !!trailerPage && (trailers === "all" || v.premium === true);
    // A listing must not wait for a scrape per video: each one keeps running in
    // the background and lands in the link cache, so the play request after the
    // tap is answered from there.
    const budget = budgetMs !== undefined ? budgetMs : (trailers === "all" ? undefined : 1500);
    const [direct, trailerDirect] = await Promise.all([
      page ? bestfile.bfGetCdnUrl(page, { budgetMs: budget }) : null,
      wantsTrailer ? bestfile.bfGetCdnUrl(trailerPage, { budgetMs: budget }) : null,
    ]);
    if (direct && v.bestfile) {
      v.bestfile.page_url = page;
      v.bestfile.download_link = direct;
      v.cdnUrl = direct;
    }
    if (trailerDirect) {
      v.trailerPageUrl = trailerPage;
      v.trailerBestfile = trailerDirect;
    }
    return v;
  }));
}

// ---- admin auth ----
function adminAuth(req, res, next) {
  const key = req.headers["x-api-key"];
  if (!key || key !== process.env.ADMIN_API_KEY) return fail(res, "Unauthorized", 401);
  next();
}

// ---- Per-host Telegram connection ------------------------------------------
// Every host opens its own MTProto connection and answers every visitor itself:
// Vercel, the PHP hosts and the Render service are independent, so one host
// sleeping or restarting never makes another host fail, and Render is only used
// when the load balancer (load-balancer/src) hands its URL out.
//
// TG_GATEWAY_URL is an opt-in escape hatch, not a default: set it on a host that
// genuinely cannot hold a session of its own and that host forwards to the given
// owner instead of connecting. No platform implies it.
const GATEWAY_URL = (process.env.TG_GATEWAY_URL || "").replace(/\/+$/, "");

// ============================================================
// PUBLIC API (no API key needed)
// ============================================================

// `/api/health` answers 200 only when this host can actually serve the API: a
// function host without its gateway is then skipped by the load balancer's
// health check instead of being handed to a browser and failing there.
// `instance` identifies the process answering, so two visitors' calls can be
// traced back to the single client that serves both of them.
const INSTANCE_ID = Math.random().toString(36).slice(2, 10);
app.get("/api/health", (req, res) =>
  ok(res, { status: "up", time: Date.now(), telegram: GATEWAY_URL ? "gateway" : "local", instance: INSTANCE_ID })
);

if (GATEWAY_URL && tg.isServerless()) {
  app.use(async (req, res) => {
    try {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers.connection;
      delete headers["content-length"];
      delete headers["content-encoding"];
      headers["accept-encoding"] = "identity";
      // A request that already passed through a gateway is never forwarded
      // again: a loop would hold the visitor until the function timed out.
      if (headers["x-tg-gateway-hop"]) return fail(res, "Gateway loop", 508);
      headers["x-tg-gateway-hop"] = "1";

      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const upstream = await fetch(GATEWAY_URL + req.originalUrl, {
        method: req.method,
        headers,
        body: hasBody && req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : undefined,
        redirect: "manual",
      });

      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        if (["connection", "keep-alive", "transfer-encoding", "content-encoding"].includes(key)) return;
        res.setHeader(key, value);
      });
      if (!upstream.body) return res.end();
      // Stream straight through: video ranges must not be buffered in memory.
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (e) {
      // 503, not 500: the owner is asleep or restarting, and the same call
      // works once it is back. The load balancer reads it as "not this host".
      res.set("Retry-After", "15");
      fail(res, "Telegram gateway unavailable: " + e.message, 503);
    }
  });
}

// ---- PHP backend proxy ----
// The PHP servers sit behind a hosting-level browser challenge that blocks any
// non-browser client. phpProxy solves that cookie and forwards the request.
app.use("/api/php", async (req, res) => {
  try {
    const rest = req.originalUrl.replace(/^\/api\/php/, "") || "/api/health";
    const fwdHeaders = {};
    for (const h of ["authorization", "range", "if-range", "x-api-key", "x-admin-key"]) {
      if (req.headers[h]) fwdHeaders[h] = req.headers[h];
    }
    let body = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      body = Buffer.from(JSON.stringify(req.body || {}));
      fwdHeaders["content-type"] = "application/json";
      fwdHeaders["content-length"] = String(body.length);
    }
    const r = await phpProxy.phpFetch(rest, { method: req.method, headers: fwdHeaders, body });
    for (const h of ["content-type", "content-range", "accept-ranges", "location"]) {
      if (r.headers[h]) res.set(h, r.headers[h]);
    }
    if (!r.headers["content-range"] && !r.headers["location"]) {
      res.set("Content-Length", String(r.body.length));
    }
    res.status(r.status).end(r.body);
  } catch (e) {
    fail(res, e.message || "PHP backend unavailable", 502);
  }
});

// Infinite scroll — cursor-based pagination
app.get("/api/videos", async (req, res) => {
  try {
    const cursor = parseInt(req.query.cursor, 10) || 0;
    const limit = Math.min(parseInt(req.query.limit, 10) || 12, 50);
    // The visitor lookup and the catalogue read need nothing from each other, so
    // a signed-in request no longer waits for the two of them one after another.
    const [metas, uid] = await Promise.all([store.listVideos(cursor, limit), optionalUid(req)]);
    // A listing answers at once: a link already resolved on this instance is
    // attached, and the rest keep resolving behind the response for the play
    // request. Waiting on a scrape per video is what made the first page late.
    const videos = await withDirectLinks(await Promise.all(metas.map((m) => premium.shapeVideo(publicVideo(m), m, uid))), { budgetMs: 80 });
    // A short page is the end, and the cursor must not repeat the last item's
    // timestamp forever (the list would never finish loading).
    const nextCursor = videos.length >= limit ? metas[metas.length - 1].createdAt : null;
    cacheListing(req, res, 10);
    ok(res, { videos, nextCursor });
  } catch (e) { fail(res, e.message, 500); }
});

// Search
app.get("/api/search", async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    if (!q) return ok(res, { videos: [], nextCursor: null });
    const limit = Math.min(parseInt(req.query.limit, 10) || 12, 50);
    const [metas, uid] = await Promise.all([store.searchVideos(q), optionalUid(req)]);
    const videos = await withDirectLinks(await Promise.all(metas.slice(0, limit).map((m) => premium.shapeVideo(publicVideo(m), m, uid))), { budgetMs: 80 });
    cacheListing(req, res, 30);
    ok(res, { videos, nextCursor: null });
  } catch (e) { fail(res, e.message, 500); }
});

// Video detail (counts a view — directly edits Telegram metadata message)
app.get("/api/videos/:id", async (req, res) => {
  try {
    let v = await store.getVideo(req.params.id);
    if (!v) return fail(res, "Video not found", 404);
    // A third-party record has no view count of ours to edit.
    if (v.external !== true) {
      v = await store.incrementViews(req.params.id);
      if (!v) return fail(res, "Video not found", 404);
    }
    ok(res, (await withDirectLinks([await premium.shapeVideo(publicVideo(v), v, await optionalUid(req), { detail: true })], { trailers: "all" }))[0]);
  } catch (e) { fail(res, e.message, 500); }
});

// Diagnostics for the BestFile scrape: which step works on this host and which one
// does not, for a page id only.
app.get("/api/bestfile-probe", async (req, res) => {
  try {
    // `?proxy=` probes this host's own address; `?proxy=host:port` probes one
    // egress by itself; omitting it walks what a real resolve would walk.
    const proxy = req.query.proxy === undefined ? undefined : String(req.query.proxy);
    ok(res, await bestfile.bfProbe(req.query.page, proxy));
  } catch (e) { fail(res, e.message, 500); }
});

// Thumbnail — fetch from Telegram, serve as image
app.get("/api/videos/:id/thumbnail", async (req, res) => {
  try {
    const v = await store.getVideo(req.params.id);
    if (!v) return fail(res, "Video not found", 404);
    // Its poster lives on the other host and is already in thumbnailUrl.
    if (v.external === true) return fail(res, "No thumbnail", 404);
    if (!v.thumbnail) return fail(res, "No thumbnail", 404);
    // The bytes behind one video's poster never change, so the ETag is derived
    // from the video id alone: a returning browser revalidates with one tiny 304
    // instead of waiting for another Telegram read.
    const etag = 'W/"thumb-' + v.id + '"';
    res.set("ETag", etag);
    res.set("Cache-Control", "public, max-age=604800, s-maxage=604800, stale-while-revalidate=604800, immutable");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    // A poster is public and identical for every site. Echoing the caller's origin
    // made the CDN keep one copy per origin (Vary: Origin), so the first visitor
    // from each one paid for a fresh Telegram read; `*` is one copy for everyone
    // and still satisfies an <img crossOrigin="anonymous">.
    res.set("Access-Control-Allow-Origin", "*");
    res.removeHeader("Vary");
    if (req.headers["if-none-match"] === etag) return res.status(304).end();

    const streamFormat = store.toStreamFormat(v);
    // A cold function pays a full Telegram handshake for a poster (6-8 s), and
    // every edge location does that again for its first visitor. The PHP hosts
    // keep thumbnails on disk after their first read, so ask them first: the
    // answer is usually under a second and this host caches it at the edge.
    // Telegram stays the fallback when the PHP host is down or slow.
    let img = null;
    try {
      const r = await phpProxy.phpFetch(`/api/videos/${encodeURIComponent(v.id)}/thumbnail`, { timeout: 7000 });
      const type = String(r.headers["content-type"] || "").toLowerCase();
      if (r.status === 200 && type.startsWith("image/") && r.body && r.body.length) img = r.body;
    } catch { /* fall back to Telegram below */ }
    if (!img) img = await tg.fetchThumbnail(streamFormat);
    if (!img) return fail(res, "No thumbnail", 404);
    res.set("Content-Type", "image/jpeg");
    res.send(img);
  } catch (e) {
    fail(res, e.message, 500);
  }
});

// Stream video — server-side MTProto streaming with HTTP Range support
// Handles: bytes=0-1023, bytes=1024-, bytes=-1024 (suffix), clamps to fileSize
app.get("/api/videos/:id/stream", async (req, res) => {
  try {
    const v = await store.getVideo(req.params.id);
    if (!v) return fail(res, "Video not found", 404);
    // We never host a third-party file, so there is nothing to stream.
    if (v.external === true) return fail(res, "Video is hosted by its source", 404);

    // Premium videos are never served from a bare URL: a signed token is
    // required. The link never expires; for a full video the premium end time
    // carried inside the token decides whether it may play.
    const kind = req.query.kind === "trailer" ? "trailer" : "video";
    if (kind === "trailer") {
      // A trailer is public: it plays logged in or logged out, with a token or
      // without one. A premium video only has to actually have a trailer.
      if (premium.isPremiumVideo(v) && !premium.hasTrailer(v)) return fail(res, "No trailer for this video", 404);
    } else if (premium.isPremiumVideo(v)) {
      // A full video is never served from a bare URL: the signed token says
      // which account asked, and the ledger decides right now whether that
      // account's premium is running.
      const payload = premium.checkToken(req.query.t, req.params.id, kind);
      if (!payload) return fail(res, "Invalid link — reload the page", 403);
      if (!(await premium.isActive(payload.u))) return fail(res, "Premium required", 403);
    }
    const source = kind === "trailer" ? (v.trailer || {}) : v;
    const bf = kind === "trailer" ? (source.bestfile || null) : v.bestfile;
    // A player whose CDN link failed asks for the byte stream itself: that call
    // must go straight to Telegram, otherwise a dead BestFile link would just be
    // handed back as another redirect to the same broken file.
    // BestFile-only videos have no Telegram copy to fall back to, so the
    // `source=telegram` request still resolves their BestFile link instead of
    // ending on a 404.
    const hasTgSource = kind === "trailer" ? !!(v.trailer && v.trailer.tg_doc_id) : !!v.video;
    const skipBestFile = req.query.source === "telegram" && hasTgSource;
    // `download=1` asks for the bytes as a file instead of inline playback.
    const downloadMode = req.query.download === "1";
    const downloadName = ((v.title || v.id || "video").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 70) || v.id || "video") + ".mp4";
    const disposition = downloadMode ? `attachment; filename="${downloadName}"` : "inline";

    // --- BestFile first: if the file has a BestFile link, redirect to its CDN ---
    if (!skipBestFile && bf && bf.download_link) {
      let cdnUrl = null;
      try {
        // A cached link answers at once. A cold one gets this budget and then
        // keeps resolving behind this request, so bytes start immediately and
        // the next play is a redirect. The scrape tries this host's own address
        // first (a few seconds) and only leaves through a proxy when that is
        // challenged, so the budget covers a direct resolution inside one
        // serverless invocation (BESTFILE_STREAM_BUDGET_MS overrides).
        cdnUrl = await bestfile.bfGetCdnUrl(bf.download_link, {
          budgetMs: Math.max(1000, Number(process.env.BESTFILE_STREAM_BUDGET_MS) || 15000),
        });
      } catch (e) {
        console.error("bestfile cdn error:", e.message);
      }
      if (cdnUrl) {
        // Express does not close a response that only sets status + headers,
        // so the redirect must be ended explicitly (otherwise the request hangs).
        res.status(302);
        res.set("Location", cdnUrl);
        res.set("Cache-Control", "no-store");
        return res.end();
      }
      // If CDN URL fetch fails, fall through to Telegram MTProto streaming below
    }

    // BestFile-only videos have no Telegram copy to fall back to.
    if (!hasTgSource) return fail(res, "No playable source for this video", 404);

    const streamFormat = kind === "trailer"
      ? {
          tg_doc_id: v.trailer.tg_doc_id, tg_access_hash: v.trailer.tg_access_hash, tg_file_ref: v.trailer.tg_file_ref,
          tg_size: v.trailer.tg_size, tg_mime: v.trailer.tg_mime || "video/mp4", tg_msg_id: v.trailer.tg_msg_id,
        }
      : store.toStreamFormat(v);
    const fileSize = streamFormat.tg_size;
    let start = 0, end = fileSize - 1, status = 200;
    const OPEN_RANGE_CHUNK = 8 * 1024 * 1024; // 8 MB per open-ended response

    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1]) {
          // bytes=start-end or bytes=start-
          start = parseInt(m[1], 10);
          end = m[2] ? parseInt(m[2], 10) : fileSize - 1;
          if (!m[2]) {
            // Open-ended range (the player asks "bytes=0-"): answer with one
            // capped chunk and let the player ask for the next one. A whole
            // 300 MB file cannot be pushed through a 60 s serverless limit.
            end = Math.min(end, start + OPEN_RANGE_CHUNK - 1);
          }
        } else if (m[2]) {
          // bytes=-suffix → last N bytes
          const suffix = parseInt(m[2], 10);
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        }
        // Clamp end to fileSize
        end = Math.min(end, fileSize - 1);
        status = 206;
      }
    }
    if (start >= fileSize || start > end) {
      return res.status(416).set({
        "Content-Range": `bytes */${fileSize}`,
        "Accept-Ranges": "bytes",
      }).json({ ok: false, error: "Range not satisfiable" });
    }

    // ---- Fast-start optimization ----
    // If browser requests from offset 0 and moov is at the END of the file,
    // send ftyp + moov first so browser can start playing immediately.
    // If moov is already at the beginning, findMoovAtom returns null → normal streaming.
    if (start === 0) {
      try {
        const moov = await tg.findMoovAtom(streamFormat);
        if (moov) {
          // moov is at the end — send ftyp + moov as 206 partial response
          // Browser needs 206 (not 200) so it knows to request mdat chunks after
          const ftypData = await tg.readFileRange(streamFormat, 0, 31);
          const totalBytes = ftypData.length + moov.data.length;

          res.status(206);
          res.set({
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Length": totalBytes,
            "Content-Range": `bytes 0-${totalBytes - 1}/${fileSize}`,
            "Content-Disposition": disposition,
            "Cache-Control": "public, max-age=3600",
            "Vary": "Origin, Range",
            "Cross-Origin-Resource-Policy": "cross-origin",
          });

          res.write(ftypData);
          res.write(moov.data);
          return res.end();
        }
      } catch (e) {
        console.log("[fast-start] moov search failed:", e.message);
      }
    }

    res.status(status);
    res.set({
      "Content-Type": streamFormat.tg_mime || "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Disposition": disposition,
      "Cache-Control": "public, max-age=3600",
      "Vary": "Origin, Range",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    if (status === 206) res.set("Content-Range", `bytes ${start}-${end}/${fileSize}`);

    // Send the headers now: a serverless host kills the invocation if the
    // first byte takes too long, and the player should know the stream started.
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    for await (const chunk of tg.streamRange(streamFormat, start, end)) {
      if (!res.write(chunk)) {
        await new Promise((r) => res.once("drain", r));
      }
    }
    res.end();
  } catch (e) {
    console.error("stream error:", e.message);
    // Content-Length is already promised, so ending cleanly would leave the
    // client waiting for the rest of the file. Abort the response instead.
    try { res.destroy(e); } catch {}
  }
});

// Record a share — edits Telegram metadata message directly
app.post("/api/videos/:id/share", async (req, res) => {
  try {
    const v = await store.incrementShares(req.params.id);
    if (!v) return fail(res, "Video not found", 404);
    ok(res, { shares: v.shares });
  } catch (e) { fail(res, e.message, 500); }
});

// ============================================================
// USER SYSTEM — Firebase Auth + Telegram storage
// ============================================================

// Verify Firebase token — returns user if exists
app.post("/api/auth/verify", auth, async (req, res) => {
  try {
    const user = await users.findByUid(req.userId);
    if (!user) {
      return ok(res, { exists: false, email: req.userEmail, uid: req.userId });
    }
    // Include the collections so the client can show the dashboard from this
    // one answer instead of asking /api/auth/me right after.
    ok(res, { exists: true, user: await users.withCollections(user) });
  } catch (e) { fail(res, e.message, 500); }
});

// Complete profile — new user only
app.post("/api/auth/profile", auth, async (req, res) => {
  try {
    const { name, username, referralCode, avatar } = req.body;
    if (!name || !username) return fail(res, "Name and username required", 400);

    // Check if user already exists
    const existing = await users.findByUid(req.userId);
    if (existing) return fail(res, "User already exists", 400);

    // Check username availability
    const usernameTaken = await users.findByUsername(username);
    if (usernameTaken) return fail(res, "Username already exists", 400);

    // Validate referral code if provided
    let referredBy = "";
    if (referralCode && referralCode.trim()) {
      const referrer = await users.findByReferralCode(referralCode.trim());
      if (!referrer) return fail(res, "Invalid referral code", 400);
      referredBy = referrer.referralCode;
    }

    const user = await users.createUser({
      email: req.userEmail,
      name,
      username,
      uid: req.userId,
      avatar: avatar || "",
      referredBy,
    });

    ok(res, { user: { id: user.id, name: user.name, username: user.username, referralCode: user.referralCode } });
  } catch (e) { fail(res, e.message, 500); }
});

// Get current user
app.get("/api/auth/me", auth, async (req, res) => {
  try {
    const user = await users.findByUid(req.userId);
    if (!user) return fail(res, "User not found", 404);
    // The ids live in the like/save collection channel; the account response
    // still carries them, so a client never needs to know that.
    ok(res, { user: await users.withCollections(user) });
  } catch (e) { fail(res, e.message, 500); }
});

// An anime card is stored with its public facts (title, poster) beside the
// namespaced id, in the same account collection message in the same Telegram
// channel as every other like/save.
function animeMetaFromBody(body, id) {
  if (!body || typeof body !== "object" || !String(id).startsWith("anime-")) return null;
  const title = typeof body["anime-title"] === "string" ? body["anime-title"].trim().slice(0, 200) : "";
  const thumbnail = typeof body["anime-thumbnail"] === "string" ? body["anime-thumbnail"].trim() : "";
  if (!title) return null;
  try {
    const url = new URL(thumbnail);
    if (url.protocol !== "https:" || url.username || url.password) return null;
  } catch { return null; }
  return { "anime-title": title, "anime-thumbnail": thumbnail };
}

// The third-party record a like/save needs so `/api/user/liked` and the account
// lists can draw the card again. Anime cards and other external titles share it.
async function rememberExternalVideo(id, body) {
  if (!body || typeof body !== "object") return;
  const anime = animeMetaFromBody(body, id);
  if (anime) {
    await store.registerExternalVideo(id, { title: anime["anime-title"], thumbnailUrl: anime["anime-thumbnail"], source: "anime" });
    return;
  }
  if (typeof body.video === "object" && body.video !== null) {
    await store.registerExternalVideo(id, body.video);
  }
}

// Like / unlike video (authenticated)
app.post("/api/videos/:id/like", auth, async (req, res) => {
  try {
    await rememberExternalVideo(req.params.id, req.body);
    const active = typeof req.body?.active === "boolean" ? req.body.active : undefined;
    const result = await users.toggleLike(req.userId, req.params.id, { active, meta: animeMetaFromBody(req.body, req.params.id) });
    if (!result) return fail(res, "User not found", 404);
    ok(res, result);
  } catch (e) { fail(res, e.message, 500); }
});

// Save / unsave video (authenticated)
app.post("/api/videos/:id/save", auth, async (req, res) => {
  try {
    await rememberExternalVideo(req.params.id, req.body);
    const active = typeof req.body?.active === "boolean" ? req.body.active : undefined;
    const result = await users.toggleSave(req.userId, req.params.id, { active, meta: animeMetaFromBody(req.body, req.params.id) });
    if (!result) return fail(res, "User not found", 404);
    ok(res, result);
  } catch (e) { fail(res, e.message, 500); }
});

// Get user's liked videos
app.get("/api/user/liked", auth, async (req, res) => {
  try {
    const likedIds = await users.getLikedVideos(req.userId);
    if (!likedIds) return fail(res, "User not found", 404);
    const uid = await optionalUid(req);
    const videos = [];
    for (const id of likedIds) {
      const v = await store.getVideo(id);
      // Shaped like every other video, so a third-party entry says where it is
      // played (embedUrl/pageUrl) instead of claiming a stream of ours.
      if (v) videos.push(await premium.shapeVideo(publicVideo(v), v, uid));
    }
    ok(res, { videos });
  } catch (e) { fail(res, e.message, 500); }
});

// Get user's saved videos
app.get("/api/user/saved", auth, async (req, res) => {
  try {
    const savedIds = await users.getSavedVideos(req.userId);
    if (!savedIds) return fail(res, "User not found", 404);
    const uid = await optionalUid(req);
    const videos = [];
    for (const id of savedIds) {
      const v = await store.getVideo(id);
      if (v) videos.push(await premium.shapeVideo(publicVideo(v), v, uid));
    }
    ok(res, { videos });
  } catch (e) { fail(res, e.message, 500); }
});

// Get referral tree
app.get("/api/user/referrals", auth, async (req, res) => {
  try {
    const tree = await users.getReferralTree(req.userId);
    if (!tree) return fail(res, "User not found", 404);
    ok(res, { tree });
  } catch (e) { fail(res, e.message, 500); }
});

// ============================================================
// PREMIUM ROUTES (referral based)
// ============================================================

// Exchange the Firebase token for the short-lived signed viewer token used by
// the plain video reads (see premium.viewerToken).
app.post("/api/premium/viewer", auth, (req, res) => {
  noStore(res);
  ok(res, premium.viewerToken(req.userId));
});

app.get("/api/premium/status", auth, async (req, res) => {
  noStore(res);
  try { ok(res, await premium.status(req.userId)); } catch (e) { fail(res, e.message, 500); }
});

app.get("/api/premium/history", auth, async (req, res) => {
  noStore(res);
  try {
    const status = await premium.status(req.userId);
    const h = await premium.history(req.userId);
    h.status = status;
    ok(res, h);
  } catch (e) { fail(res, e.message, 500); }
});

// Spend referrals: {count: 1} → 2.5h, 2 → 5h, 4 → 10h
app.post("/api/premium/redeem", auth, async (req, res) => {
  noStore(res);
  try {
    const result = await premium.redeemReferrals(req.userId, req.body.count || 1);
    if (!result.ok) return fail(res, result.error, result.code || 400);
    ok(res, { status: result.status, entry: result.entry });
  } catch (e) { fail(res, e.message, 500); }
});

app.post("/api/admin/premium/grant", adminAuth, async (req, res) => {
  noStore(res);
  try {
    const r = await premium.grant(req.body.uid, req.body.hours, req.body.source || "admin",
      req.body.amountPaise || 0, req.body.note || "");
    if (!r.ok) return fail(res, r.error);
    ok(res, r);
  } catch (e) { fail(res, e.message, 500); }
});

app.get("/api/admin/premium", adminAuth, async (req, res) => {
  noStore(res);
  try {
    const uid = String(req.query.uid || "");
    if (!uid) return fail(res, "uid required");
    ok(res, { status: await premium.status(uid), history: await premium.history(uid) });
  } catch (e) { fail(res, e.message, 500); }
});

// Admin: every registered account with the premium time it still has. The
// answer carries the server clock and an absolute end time, so the panel can
// tick a live countdown without trusting the admin's own clock.
app.get("/api/admin/users", adminAuth, async (req, res) => {
  noStore(res);
  try {
    const all = await users.readUsers();
    const now = Math.floor(Date.now() / 1000);
    const q = String(req.query.q || "").trim().toLowerCase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 1000, 5000);
    const out = [];
    for (const u of all) {
      const uid = String(u.uid || u.id || "");
      if (!uid) continue;
      const hay = `${u.name || ""} ${u.username || ""} ${u.email || ""} ${uid}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      const until = Math.floor(await premium.premiumUntil(uid));
      out.push({
        uid,
        name: u.name || "",
        username: u.username || "",
        email: u.email || "",
        referralCode: u.referralCode || u.referral_code || "",
        referredBy: u.referredBy || u.referred_by || "",
        createdAt: Number(u.createdAt || u.at || 0) || 0,
        premiumUntil: until,
        premiumActive: until > now,
        remainingSeconds: until > now ? until - now : 0,
      });
      if (out.length >= limit) break;
    }
    out.sort((a, b) => (b.premiumActive - a.premiumActive) || (b.premiumUntil - a.premiumUntil));
    ok(res, { users: out, serverNow: now, total: all.length });
  } catch (e) { fail(res, e.message, 500); }
});

// ============================================================
// ADMIN API (x-api-key required)
// ============================================================

// Receive metadata from admin panel (admin uploads directly via MTProto in browser)
// Stores metadata as JSON message in Telegram metadata channel
app.post("/api/admin/metadata", adminAuth, async (req, res) => {
  try {
    const metadata = req.body;
    if (!metadata || !metadata.id) {
      return fail(res, "Missing required fields (id)");
    }
    const hasTgVideo = !!(metadata.video && (metadata.video.tg_doc_id || metadata.video.docId));
    const bfLink = metadata.bestfile && metadata.bestfile.download_link;
    if (!hasTgVideo && !bfLink) {
      return fail(res, "Missing video (Telegram) or bestfile.download_link");
    }

    // Normalize field names from admin panel format (tg_doc_id → docId etc.)
    const normalized = {
      t: "meta",
      id: metadata.id,
      title: metadata.title || "Untitled",
      description: (metadata.description || "").slice(0, 1000),
      views: metadata.views || 0,
      likes: metadata.likes || 0,
      shares: metadata.shares || 0,
      likedBy: metadata.likedBy || [],
      duration: metadata.duration || 0,
      createdAt: metadata.createdAt || Math.floor(Date.now() / 1000),
    };
    if (metadata.targets) normalized.targets = metadata.targets;

    if (hasTgVideo) {
      normalized.video = {
        docId: metadata.video.tg_doc_id || metadata.video.docId,
        accessHash: metadata.video.tg_access_hash || metadata.video.accessHash,
        fileRef: metadata.video.tg_file_ref || metadata.video.fileRef,
        size: metadata.video.tg_size || metadata.video.size,
        mime: metadata.video.tg_mime || metadata.video.mime || "video/mp4",
        msgId: metadata.video.tg_msg_id || metadata.video.msgId,
        filename: metadata.video.tg_filename || metadata.video.filename || "video.mp4",
      };
    }

    if (metadata.thumbnail) {
      normalized.thumbnail = {
        docId: metadata.thumbnail.thumb_doc_id || metadata.thumbnail.docId,
        accessHash: metadata.thumbnail.thumb_access_hash || metadata.thumbnail.accessHash,
        fileRef: metadata.thumbnail.thumb_file_ref || metadata.thumbnail.fileRef,
        size: metadata.thumbnail.thumb_size || metadata.thumbnail.size,
        msgId: metadata.thumbnail.thumb_msg_id || metadata.thumbnail.msgId,
        thumbType: metadata.thumbnail.thumbType || metadata.thumbnail.thumb_stype || "",
      };
    }

    // BestFile video-only uploads: the B2-backed link lives inside the metadata.
    if (bfLink) {
      normalized.bestfile = {
        download_id: metadata.bestfile.download_id || "",
        download_link: metadata.bestfile.download_link,
        size: metadata.bestfile.size || 0,
      };
    }

    const metaMsgId = await tg.sendMetadata(normalized);
    ok(res, { id: metadata.id, meta_msg_id: metaMsgId });
  } catch (e) {
    console.error("metadata save error:", e);
    fail(res, e.message || "Failed to save metadata", 500);
  }
});

// Admin: list all videos
app.get("/api/admin/videos", adminAuth, async (req, res) => {
  try {
    const metas = await store.listAllVideos();
    ok(res, metas.map(publicVideo));
  } catch (e) { fail(res, e.message, 500); }
});

// Admin: delete video (deletes all 3 messages from Telegram)
app.post("/api/admin/videos/:id/delete", adminAuth, async (req, res) => {
  try {
    const result = await store.deleteVideo(req.params.id);
    if (!result.deleted) return fail(res, "Video not found", 404);
    ok(res, { deleted: true });
  } catch (e) { fail(res, e.message, 500); }
});

// ============================================================
// STATIC — Admin panel only (no frontend)
// ============================================================
// JSON error handler
app.use((err, req, res, next) => {
  if (err) return fail(res, err.message || "Internal error", 400);
  next();
});

// Admin panel at /admin
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "admin.html"));
});

app.use(express.static(path.join(__dirname, "..", "public")));

// ---- Serverless handler + local listen ----
module.exports = app;
module.exports.handler = serverless(app); // Netlify compatibility

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Backend running on port ${PORT}`);
    console.log(`Video channel:     ${process.env.TELEGRAM_CHANNEL_VIDEO || "(not set)"}`);
    console.log(`Thumbnail channel: ${process.env.TELEGRAM_CHANNEL_THUMB || "(not set)"}`);
    console.log(`Metadata channel:  ${process.env.TELEGRAM_CHANNEL_META || "(not set)"}`);
    // Warm the catalogue cache in the background: the first channel read is the
    // slow one, so it should not be a visitor's request that waits for it. A
    // host that only forwards has no session to read with, so it skips this.
    if (!GATEWAY_URL) {
      store.listVideos(0, 1).catch((e) => console.error("catalogue warm-up failed:", e.message));
    }
  });
}
