/**
 * Cloudflare Worker — Load Balancer for Vercel Backends
 * ------------------------------------------------------------------------------------
 * Round-robin load balancing across Vercel backends. No KV needed.
 *
 * Features:
 * - Round-robin: requests alternate between servers
 * - Health check every 2 minutes
 * - Dead servers (3 failed checks) suspended for 5 min
 * - Auto-recovers when server comes back
 * - X-Direct-Server-URL header: tells frontend which server handled the request
 * - /api/servers endpoint: returns healthy server URLs
 * - /api/get-server endpoint: returns a single healthy server URL
 *
 * Servers are hardcoded below — edit to add/remove.
 */

// === Servers (edit here) ===
// Each server: { url: "...", php: true/false }
// php: true  → is server par PHP bhi chal raha hai
// php: false → sirf Node API, PHP nahi
const SERVERS = [
  // The Render service is suspended by its owner (it answers 503 "Service
  // Suspended" to every call), so it is left out until it is live again.
  { url: "https://intimora-api2.site.je",   php: true  },  // Node API + PHP
  { url: "https://intimora-api3.site.je",   php: true  },  // Node API + PHP
  { url: "https://api-intimora.vercel.app", php: false },  // Node API only
  { url: "https://intimora-api1.vercel.app", php: false },// Node API only
];

// === Health state (in-memory) ===
const serverHealth = {}; // { url: true/false }
const failStreaks = {}; // { url: number }
const suspendedUntil = {}; // { url: timestamp }

// The forwarding rotation keeps its own cursor; /api/get-server picks at random
// so a cold isolate cannot pin every visitor to the first server in the list.
let forwardCursor = 0;

// === Headers to strip ===
const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-proto",
  "content-length",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  "x-vercel-id",
  "x-powered-by",
  "x-vercel-cache",
  "x-vercel-upstream",
]);

// A PHP host drops clients that do not look like a browser before it answers
// anything, so every request this worker makes to one has to present a browser.
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// === Get healthy servers ===
function getHealthyServers() {
  const now = Date.now();
  // A host is out only when a check actually failed (3 strikes) or a request
  // just broke on it. An isolate that has not run a check yet knows nothing, and
  // answering 503 to the first visitor of a fresh isolate left them with
  // "content is temporarily unavailable" until a cron ran — so an unknown host
  // is offered, and the frontend's own failover covers it if it is really down.
  return SERVERS.filter((s) => {
    if (suspendedUntil[s.url] && suspendedUntil[s.url] > now) return false;
    return serverHealth[s.url] !== false;
  });
}

// === Get next server (round-robin) ===
function getNextServer() {
  const available = getHealthyServers();

  if (available.length === 0) {
    // All dead — return any server (let it fail naturally)
    return SERVERS[0];
  }

  const server = available[forwardCursor % available.length];
  forwardCursor++;
  return server;
}

// === Health check ===
async function checkServerHealth(server) {
  const serverUrl = server.url;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(`${serverUrl}/api/health`, {
      method: "GET",
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/json;q=0.9,*/*;q=0.8" },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (response.status === 200) {
      const text = await response.text();
      try {
        const data = JSON.parse(text);
        return Boolean(data && data.ok);
      } catch {
        // A PHP host hides its API behind its own browser check, so a cookie-less
        // health call is answered with that check page (200 HTML) instead of
        // JSON. The page itself proves the host is up, and the browser is the
        // only client that can get past it — which is exactly how the frontend
        // calls this host, so it must not be marked dead for it.
        const type = (response.headers.get("content-type") || "").toLowerCase();
        return server.php === true && type.includes("text/html");
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function healthCheck() {
  console.log(`Health check: ${SERVERS.length} servers`);

  const results = await Promise.allSettled(
    SERVERS.map(async (s) => {
      const alive = await checkServerHealth(s);
      return { url: s.url, alive };
    })
  );

  for (const result of results) {
    if (result.status !== "fulfilled") continue;

    const { url, alive } = result.value;

    if (alive) {
      failStreaks[url] = 0;
      serverHealth[url] = true;
      delete suspendedUntil[url];
      console.log(`${url} ✅ ALIVE`);
    } else {
      failStreaks[url] = (failStreaks[url] || 0) + 1;
      console.log(`${url} ❌ failed (${failStreaks[url]}/3)`);

      if (failStreaks[url] >= 3) {
        serverHealth[url] = false;
        suspendedUntil[url] = Date.now() + 5 * 60 * 1000;
        console.log(`${url} 🔴 SUSPENDED for 5 min`);
      }
    }
  }
}

// === Forward request ===
function buildForwardHeaders(request) {
  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    if (!STRIP_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  }
  return headers;
}

function sanitizeResponseHeaders(response, serverUrl) {
  const headers = new Headers(response.headers);
  for (const name of STRIP_RESPONSE_HEADERS) {
    headers.delete(name);
  }
  // Add direct server URL header so frontend can use it for media requests
  headers.set("X-Direct-Server-URL", serverUrl);
  // The hosts answer CORS themselves (origin echo, credentials, exposed range
  // headers). Overwriting that with `*` broke every credentialed call — a `*`
  // grant is refused when the request carries cookies — so only a response that
  // carries no CORS at all gets a permissive one.
  if (!headers.has("Access-Control-Allow-Origin")) {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function forwardRequest(request, server, bodyBuffer) {
  const serverUrl = server.url;
  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, serverUrl);

  // A stream's first byte is not a JSON answer: the host has to open the file on
  // Telegram and read the first range, which takes far longer than 10 seconds on
  // a cold host. Aborting it here killed plays the host itself answers fine.
  const isMedia = /^\/api\/videos\/[^/]+\/(?:stream|thumbnail)$/.test(incomingUrl.pathname);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), isMedia ? 60_000 : 10_000);

  try {
    const hasBody = bodyBuffer !== null && bodyBuffer !== undefined;
    const response = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: buildForwardHeaders(request),
      body: hasBody ? bodyBuffer : undefined,
      redirect: "manual",
      signal: controller.signal,
    });

    // Only a 5xx on an API route means the host itself is broken. A 404/410 is
    // one id's answer: marking the host dead for it suspended a healthy server
    // for five minutes because a single video had been removed.
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") && response.status >= 500) {
      console.warn(`${serverUrl} returned ${response.status} on ${url.pathname} — marking dead`);
      serverHealth[serverUrl] = false;
      suspendedUntil[serverUrl] = Date.now() + 5 * 60 * 1000;
    }

    return sanitizeResponseHeaders(response, serverUrl);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function readBodyIfPresent(request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return null;
  try {
    const buf = await request.arrayBuffer();
    return buf.byteLength > 0 ? buf : null;
  } catch {
    return null;
  }
}

// === Special endpoints ===

// GET /api/servers — returns list of healthy servers with php flag
async function handleServersEndpoint() {
  const healthy = getHealthyServers().map((s) => ({
    server: s.url,
    php: s.php,
  }));
  return new Response(
    JSON.stringify({ ok: true, data: { servers: healthy } }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}

// GET /api/get-server — returns a single healthy server URL + php flag
async function handleGetServerEndpoint() {
  const healthy = getHealthyServers();
  if (healthy.length === 0) {
    return new Response(
      JSON.stringify({ ok: false, error: "No servers available" }),
      {
        status: 503,
        headers: { "content-type": "application/json" },
      }
    );
  }
  // A plain Node host needs no cookie check, so it is always preferred: the
  // visitor gets the answer without an unlock page. PHP hosts are handed out
  // only when no plain host is healthy. A random pick from the chosen pool still
  // spreads arrivals over every host of that kind.
  const plain = healthy.filter((s) => s.php !== true);
  const pool = plain.length ? plain : healthy;
  const server = pool[Math.floor(Math.random() * pool.length)];
  return new Response(
    JSON.stringify({ ok: true, data: { server: server.url, php: server.php } }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}

// === Main routing ===
async function routeRequest(request) {
  const url = new URL(request.url);

  // Special endpoints — handle directly, don't forward
  if (url.pathname === "/api/servers" && request.method === "GET") {
    return await handleServersEndpoint();
  }
  if (url.pathname === "/api/get-server" && request.method === "GET") {
    return await handleGetServerEndpoint();
  }

  const bodyBuffer = await readBodyIfPresent(request);

  // Try up to SERVERS.length times
  for (let attempt = 0; attempt < SERVERS.length; attempt++) {
    const server = getNextServer();
    const serverUrl = server.url;

    try {
      const response = await forwardRequest(request, server, bodyBuffer);

      // A broken host is retried on the next one; a 404 is a real answer for this
      // id and travels back to the caller instead of being tried everywhere.
      if (url.pathname.startsWith("/api/") && response.status >= 500) {
        continue; // try next server
      }
      // An HTML page on /api/ is never an API answer: a PHP host answers a
      // cookie-less call with its browser check page, and a suspended host
      // answers with a "Service Suspended" page (sometimes with status 200).
      // Either way the next host is tried instead of handing HTML to a JSON caller.
      const forwardedType = (response.headers.get("content-type") || "").toLowerCase();
      if (url.pathname.startsWith("/api/") && forwardedType.includes("text/html")) {
        console.warn(`${serverUrl} answered ${url.pathname} with HTML — trying the next host`);
        continue;
      }

      return response;
    } catch (err) {
      console.error(`Request to ${serverUrl} failed:`, err.message);
      serverHealth[serverUrl] = false;
      suspendedUntil[serverUrl] = Date.now() + 5 * 60 * 1000;
      continue;
    }
  }

  return new Response(
    JSON.stringify({ ok: false, error: "All servers unavailable" }),
    { status: 503, headers: { "content-type": "application/json" } }
  );
}

// === Worker entry ===
export default {
  async fetch(request) {
    try {
      return await routeRequest(request);
    } catch (err) {
      console.error("Unhandled error:", err.message);
      return new Response(
        JSON.stringify({ ok: false, error: "Internal error" }),
        { status: 500, headers: { "content-type": "application/json" } }
      );
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(healthCheck());
  },
};
