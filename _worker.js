// CovaAds v3 — Cloudflare Pages advanced-mode worker.
// v3 adds POST /api/generate (prompt-first AI ad writer, Workers AI text model)
// and prompt/format/stock-clip fields on saved ads. All v2 routes unchanged.
//
// Routing: /api/* is handled here; everything else is served from the
// static assets binding (env.ASSETS), i.e. index.html and friends.
//
// Bindings expected (see wrangler.toml / README.md):
//   env.DB     — D1 database "covaads-db" (tables auto-created on first use)
//   env.AI     — Workers AI (FLUX image generation + Llama text generation)
//   env.ASSETS — Pages static assets (automatic in advanced mode)
// Optional env var:
//   env.IMAGE_DAILY_CAP — per-user daily AI image cap (default 10)
//   env.GENERATE_DAILY_CAP — per-user daily AI generation cap (default 20)
//
// No imports, no dependencies, no secrets in code. Contract: ../CONTRACT.md.

const VERSION = "v3.1";
const SESSION_COOKIE = "cova_session";
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60; // 30 days
const PBKDF2_ITERATIONS = 100000;
const MAX_BODY_BYTES = 64 * 1024;
const FREE_TRIALS = 2;
const REFUND_WINDOW_MS = 30 * 60 * 1000;
const MAX_ADS_PER_USER = 100;
const DEFAULT_IMAGE_DAILY_CAP = 10;
const DEFAULT_GENERATE_DAILY_CAP = 20;
// Verified active in Cloudflare Workers AI catalog / deprecation changelog
// (2026-12-16): the -fast Llama variants remain active.
const TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const RATE_LIMIT_MAX_FAILURES = 10;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

// Ad fields accepted by POST /api/ads, with server-side length caps.
// Values longer than the cap are truncated (not rejected) so a long
// script/caption from the frontend never hard-fails a save.
const AD_FIELD_CAPS = {
  business: 120,
  category: 60,
  product: 200,
  price: 60,
  phone: 40,
  benefit: 300,
  location: 120,
  cta: 80,
  style: 60,
  template: 60,
  theme: 60,
  voice: 60,
  scriptStyle: 60,
  script: 2000,
  caption: 2000,
  // v3 prompt-first fields (phone stores the generic link/handle).
  prompt: 600,
  format: 20,
  ugcStyle: 30,
  hook: 240,
  scenes: 1600,
  hashtags: 400,
  imagePrompt: 500,
  clipId: 80,
};
const AD_FIELDS = Object.keys(AD_FIELD_CAPS);
// JS field name -> DB column name (only scriptStyle differs).
const AD_COLUMN = Object.fromEntries(
  AD_FIELDS.map((f) => [f, f === "scriptStyle" ? "script_style" : f])
);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function errorResponse(status, error, code, extra = {}) {
  return jsonResponse(status, { error, ...(code ? { code } : {}), ...extra });
}

function bytesToBase64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison for equal-length byte arrays.
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Password hashing: PBKDF2-HMAC-SHA256 via WebCrypto.
// Stored self-describing: "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>"
// so the iteration count can be raised later without breaking old hashes.
// ---------------------------------------------------------------------------

async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, iterStr, saltB64, hashB64] = String(stored).split("$");
    if (scheme !== "pbkdf2-sha256") return false;
    const iterations = Number.parseInt(iterStr, 10);
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10000000) return false;
    const expected = base64ToBytes(hashB64);
    const actual = await pbkdf2(password, base64ToBytes(saltB64), iterations);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Fixed dummy hash so login for an unknown email still pays the PBKDF2 cost,
// blunting timing-based account enumeration. The salt/hash are not secrets;
// verification against this always fails in practice (and we ignore it).
const DUMMY_PASSWORD_HASH =
  "pbkdf2-sha256$100000$Y292YWFkcy1kdW1teS1zYWx0$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

// ---------------------------------------------------------------------------
// Schema — auto-created on first API use, cached per DB binding (per isolate
// in production; a WeakMap keeps separate DBs in tests from sharing state).
// ---------------------------------------------------------------------------

const schemaPromises = new WeakMap();

function ensureSchema(db) {
  let pending = schemaPromises.get(db);
  if (!pending) {
    pending = (async () => {
      const adColumns = AD_FIELDS.map((f) => `${AD_COLUMN[f]} TEXT NOT NULL DEFAULT ''`).join(",\n          ");
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          trials_left INTEGER NOT NULL DEFAULT ${FREE_TRIALS},
          plan TEXT NOT NULL DEFAULT 'free',
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id),
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS ads (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id),
          ${adColumns},
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_ads_user_created ON ads(user_id, created_at DESC)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS export_attempts (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id),
          created_at INTEGER NOT NULL,
          refunded INTEGER NOT NULL DEFAULT 0
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_export_attempts_user ON export_attempts(user_id, created_at DESC)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS auth_failures (
          key TEXT NOT NULL,
          failed_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_auth_failures_key_time ON auth_failures(key, failed_at)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS image_usage (
          user_id TEXT NOT NULL REFERENCES users(id),
          day TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, day)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS generate_usage (
          user_id TEXT NOT NULL REFERENCES users(id),
          day TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, day)
        )`),
      ]);
      // Migration: ads tables created by v2 lack the v3 columns (CREATE TABLE
      // IF NOT EXISTS above is a no-op for them). Add any missing column.
      const info = await db.prepare("PRAGMA table_info(ads)").all();
      const existing = new Set((info.results || []).map((r) => r.name));
      for (const field of AD_FIELDS) {
        const col = AD_COLUMN[field];
        if (!existing.has(col)) {
          await db.prepare(`ALTER TABLE ads ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`).run();
        }
      }
    })();
    // Don't cache a failed init — the next request should retry.
    pending.catch(() => schemaPromises.delete(db));
    schemaPromises.set(db, pending);
  }
  return pending;
}

// ---------------------------------------------------------------------------
// Request plumbing
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, error, code, extra) {
    super(error);
    this.status = status;
    this.error = error;
    this.code = code;
    this.extra = extra;
  }
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request body too large.", "BODY_TOO_LARGE");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request body too large.", "BODY_TOO_LARGE");
  }
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.", "INVALID_JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.", "INVALID_JSON");
  }
  return parsed;
}

// CSRF layer 2 (SameSite=Lax is layer 1): if an Origin header is present on a
// state-changing request, its host must match the request host.
function checkCsrf(request, url) {
  if (request.method === "GET" || request.method === "HEAD") return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new HttpError(403, "Cross-origin request blocked.", "CSRF");
  }
  if (originHost !== url.host) {
    throw new HttpError(403, "Cross-origin request blocked.", "CSRF");
  }
}

function parseCookies(request) {
  const header = request.headers.get("cookie") || "";
  const cookies = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function sessionCookieHeader(token) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_S}`;
}

function clearedCookieHeader() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function publicUser(row) {
  return { id: row.id, email: row.email, trialsLeft: row.trials_left, plan: row.plan };
}

async function createSession(db, userId) {
  const token = bytesToBase64Url(randomBytes(32));
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(tokenHash, userId, now, now + SESSION_MAX_AGE_S * 1000)
    .run();
  return token;
}

// Returns the user row for a valid session cookie, else null.
// Expired sessions are rejected and deleted on sight.
async function getSessionUser(request, db) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.trials_left, u.plan, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return row;
}

async function requireUser(request, db) {
  const user = await getSessionUser(request, db);
  if (!user) throw new HttpError(401, "Please log in first.", "LOGIN_REQUIRED");
  return user;
}

// ---------------------------------------------------------------------------
// Auth rate limiting: D1-backed failure counter keyed by hash(email + IP).
// Only hashes are stored — never raw IPs.
// ---------------------------------------------------------------------------

async function rateLimitKey(request, email) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  return sha256Hex(`${email}|${ip}`);
}

async function checkRateLimit(db, key) {
  const since = Date.now() - RATE_LIMIT_WINDOW_MS;
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM auth_failures WHERE key = ? AND failed_at > ?")
    .bind(key, since)
    .first();
  if (row && row.n >= RATE_LIMIT_MAX_FAILURES) {
    throw new HttpError(429, "Too many failed attempts. Please wait 15 minutes and try again.", "RATE_LIMITED");
  }
}

async function recordAuthFailure(db, key) {
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO auth_failures (key, failed_at) VALUES (?, ?)").bind(key, now),
    // Opportunistic cleanup so the table doesn't grow unbounded.
    db.prepare("DELETE FROM auth_failures WHERE failed_at <= ?").bind(now - RATE_LIMIT_WINDOW_MS),
  ]);
}

async function clearAuthFailures(db, key) {
  await db.prepare("DELETE FROM auth_failures WHERE key = ?").bind(key).run();
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateCredentials(body) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Please enter a valid email address.", "INVALID_EMAIL");
  }
  if (password.length < 8 || password.length > 128) {
    throw new HttpError(400, "Password must be between 8 and 128 characters.", "INVALID_PASSWORD");
  }
  return { email, password };
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleSignup(request, env) {
  const body = await readJsonBody(request);
  const { email, password } = validateCredentials(body);
  const db = env.DB;
  const key = await rateLimitKey(request, email);
  await checkRateLimit(db, key);

  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  try {
    await db
      .prepare(
        "INSERT INTO users (id, email, password_hash, trials_left, plan, created_at) VALUES (?, ?, ?, ?, 'free', ?)"
      )
      .bind(id, email, passwordHash, FREE_TRIALS, Date.now())
      .run();
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE")) {
      await recordAuthFailure(db, key);
      // Non-enumerating wording even though the status itself is a hint;
      // the message never confirms the account exists.
      throw new HttpError(
        409,
        "An account with this email may already exist — try logging in.",
        "EMAIL_TAKEN"
      );
    }
    throw err;
  }
  await clearAuthFailures(db, key);
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(Date.now()).run();
  const token = await createSession(db, id);
  return jsonResponse(
    201,
    { user: { id, email, trialsLeft: FREE_TRIALS, plan: "free" } },
    { "Set-Cookie": sessionCookieHeader(token) }
  );
}

async function handleLogin(request, env) {
  const body = await readJsonBody(request);
  const { email, password } = validateCredentials(body);
  const db = env.DB;
  const key = await rateLimitKey(request, email);
  await checkRateLimit(db, key);

  const user = await db
    .prepare("SELECT id, email, password_hash, trials_left, plan FROM users WHERE email = ?")
    .bind(email)
    .first();

  // Always run a PBKDF2 verify (dummy hash for unknown emails) so response
  // timing doesn't reveal whether the account exists.
  const ok = await verifyPassword(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !ok) {
    await recordAuthFailure(db, key);
    throw new HttpError(401, "Email or password is incorrect.", "BAD_CREDENTIALS");
  }
  await clearAuthFailures(db, key);
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(Date.now()).run();
  const token = await createSession(db, user.id);
  return jsonResponse(200, { user: publicUser(user) }, { "Set-Cookie": sessionCookieHeader(token) });
}

async function handleLogout(request, env) {
  // Idempotent: always succeeds and clears the cookie, even with no session
  // or no DB binding yet. Deletes the server-side session row when possible.
  const token = parseCookies(request)[SESSION_COOKIE];
  if (token && env.DB) {
    try {
      await ensureSchema(env.DB);
      const tokenHash = await sha256Hex(token);
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    } catch {
      // Cookie is cleared regardless; an orphaned row expires on its own.
    }
  }
  return jsonResponse(200, { ok: true }, { "Set-Cookie": clearedCookieHeader() });
}

async function handleMe(request, env) {
  const user = await getSessionUser(request, env.DB);
  return jsonResponse(200, { user: user ? publicUser(user) : null });
}

async function handleConsumeTrial(request, env) {
  const db = env.DB;
  const user = await requireUser(request, db);
  // Single atomic decrement — no read-then-write race between tabs/requests.
  const res = await db
    .prepare("UPDATE users SET trials_left = trials_left - 1 WHERE id = ? AND trials_left > 0")
    .bind(user.id)
    .run();
  if (!res.meta || res.meta.changes !== 1) {
    throw new HttpError(403, "No free trials left.", "NO_TRIALS", { trialsLeft: 0 });
  }
  const receipt = bytesToBase64Url(randomBytes(32));
  try {
    await db
      .prepare("INSERT INTO export_attempts (id, user_id, created_at, refunded) VALUES (?, ?, ?, 0)")
      .bind(receipt, user.id, Date.now())
      .run();
  } catch (err) {
    // Compensate: never take a trial without issuing its refund receipt.
    await db.prepare("UPDATE users SET trials_left = trials_left + 1 WHERE id = ?").bind(user.id).run();
    throw err;
  }
  const row = await db.prepare("SELECT trials_left FROM users WHERE id = ?").bind(user.id).first();
  return jsonResponse(200, { trialsLeft: row.trials_left, receipt });
}

async function handleRefundTrial(request, env) {
  const db = env.DB;
  const user = await requireUser(request, db);
  const body = await readJsonBody(request);
  const receipt = typeof body.receipt === "string" ? body.receipt : "";

  let refunded = false;
  if (receipt) {
    // Atomically claim the receipt: only its owner, only once, only within
    // 30 minutes of consume. Any other case changes 0 rows.
    const claim = await db
      .prepare(
        `UPDATE export_attempts SET refunded = 1
         WHERE id = ? AND user_id = ? AND refunded = 0 AND created_at > ?`
      )
      .bind(receipt, user.id, Date.now() - REFUND_WINDOW_MS)
      .run();
    if (claim.meta && claim.meta.changes === 1) {
      // Farming is impossible (each refund needs a prior consume), but clamp
      // free-plan balances at the starting allowance anyway as a safety net.
      await db
        .prepare(
          `UPDATE users
           SET trials_left = CASE WHEN plan = 'free' THEN MIN(trials_left + 1, ?) ELSE trials_left + 1 END
           WHERE id = ?`
        )
        .bind(FREE_TRIALS, user.id)
        .run();
      refunded = true;
    }
  }
  const row = await db.prepare("SELECT trials_left FROM users WHERE id = ?").bind(user.id).first();
  // Idempotent and leak-free: invalid/used/expired/foreign receipts all look
  // the same — 200 with refunded:false and the current balance.
  return jsonResponse(200, { trialsLeft: row.trials_left, refunded });
}

function adRowToObject(row) {
  const ad = { id: row.id };
  for (const field of AD_FIELDS) ad[field] = row[AD_COLUMN[field]] ?? "";
  ad.createdAt = row.created_at;
  ad.updatedAt = row.updated_at;
  return ad;
}

async function handleListAds(request, env) {
  const user = await requireUser(request, env.DB);
  const { results } = await env.DB
    // rowid tiebreak: ads saved in the same millisecond still list newest-first.
    .prepare("SELECT * FROM ads WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .bind(user.id, MAX_ADS_PER_USER)
    .all();
  return jsonResponse(200, { ads: results.map(adRowToObject) });
}

async function handleCreateAd(request, env) {
  const db = env.DB;
  const user = await requireUser(request, db);
  const body = await readJsonBody(request);

  const values = {};
  for (const field of AD_FIELDS) {
    const raw = body[field];
    if (raw === undefined || raw === null) {
      values[field] = "";
    } else if (typeof raw !== "string") {
      throw new HttpError(400, `Field "${field}" must be a string.`, "INVALID_FIELD");
    } else {
      values[field] = raw.trim().slice(0, AD_FIELD_CAPS[field]);
    }
  }

  const countRow = await db
    .prepare("SELECT COUNT(*) AS n FROM ads WHERE user_id = ?")
    .bind(user.id)
    .first();
  if (countRow.n >= MAX_ADS_PER_USER) {
    throw new HttpError(
      403,
      `You've reached the limit of ${MAX_ADS_PER_USER} saved ads. Delete one to save another.`,
      "ADS_LIMIT"
    );
  }

  const now = Date.now();
  const id = crypto.randomUUID();
  const columns = AD_FIELDS.map((f) => AD_COLUMN[f]);
  await db
    .prepare(
      `INSERT INTO ads (id, user_id, ${columns.join(", ")}, created_at, updated_at)
       VALUES (?, ?, ${columns.map(() => "?").join(", ")}, ?, ?)`
    )
    .bind(id, user.id, ...AD_FIELDS.map((f) => values[f]), now, now)
    .run();
  return jsonResponse(201, { ad: { id, ...values, createdAt: now, updatedAt: now } });
}

async function handleDeleteAd(request, env, adId) {
  const user = await requireUser(request, env.DB);
  // Ownership is part of the WHERE clause: another user's ad is
  // indistinguishable from a missing one (404 either way).
  const res = await env.DB
    .prepare("DELETE FROM ads WHERE id = ? AND user_id = ?")
    .bind(adId, user.id)
    .run();
  if (!res.meta || res.meta.changes !== 1) {
    throw new HttpError(404, "Ad not found.", "AD_NOT_FOUND");
  }
  return jsonResponse(200, { ok: true });
}

function sanitisePromptPart(value, cap) {
  if (typeof value !== "string") return "";
  // Strip control characters (incl. newlines) and collapse whitespace; the
  // result is only ever interpolated into a plain prompt string.
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, cap);
}

async function handleImage(request, env) {
  const db = env.DB;
  const user = await requireUser(request, db);
  const body = await readJsonBody(request);

  const imagePrompt = sanitisePromptPart(body.imagePrompt, 400);
  const product = sanitisePromptPart(body.product, 200);
  const benefit = sanitisePromptPart(body.benefit, 200);
  const category = sanitisePromptPart(body.category, 60);
  const style = sanitisePromptPart(body.style, 60);
  if (!product) {
    throw new HttpError(400, "Please say what product to picture.", "INVALID_PRODUCT");
  }
  if (!env.AI) {
    throw new HttpError(503, "AI images aren't available right now. Please try again later.", "AI_UNAVAILABLE");
  }

  const capOverride = Number.parseInt(env.IMAGE_DAILY_CAP, 10);
  const cap = Number.isInteger(capOverride) && capOverride >= 0 ? capOverride : DEFAULT_IMAGE_DAILY_CAP;
  const day = new Date().toISOString().slice(0, 10); // UTC date
  if (cap === 0) {
    throw new HttpError(429, "You've used all your AI images for today. Come back tomorrow.", "IMAGE_CAP", {
      remainingToday: 0,
    });
  }

  // Reserve-then-refund: atomically claim one slot from today's allowance
  // before calling the model (so parallel requests can't overshoot the cap),
  // and give it back if generation fails.
  const reserve = await db
    .prepare(
      `INSERT INTO image_usage (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1
       WHERE image_usage.count < ?`
    )
    .bind(user.id, day, cap)
    .run();
  if (!reserve.meta || reserve.meta.changes !== 1) {
    throw new HttpError(429, "You've used all your AI images for today. Come back tomorrow.", "IMAGE_CAP", {
      remainingToday: 0,
    });
  }
  const releaseReservation = () =>
    db
      .prepare("UPDATE image_usage SET count = MAX(count - 1, 0) WHERE user_id = ? AND day = ?")
      .bind(user.id, day)
      .run()
      .catch(() => {});

  const promptParts = imagePrompt
    ? [
        imagePrompt,
        "vertical portrait composition, natural light, photorealistic, " +
          "professional marketing shot, no text, no watermark, no logo",
      ]
    : [
    `Product advertising photo of ${product}`,
    category ? `(${category})` : "",
    benefit ? `highlighting: ${benefit}` : "",
    style ? `${style} style` : "",
    "vertical portrait composition, vibrant colours, studio lighting, " +
      "clean background, professional marketing shot, no text, no watermark, no logo",
      ].filter(Boolean);

  let result;
  try {
    result = await env.AI.run(IMAGE_MODEL, { prompt: promptParts.join(", "), steps: 4 });
  } catch {
    await releaseReservation();
    throw new HttpError(503, "AI images aren't available right now. Please try again later.", "AI_UNAVAILABLE");
  }
  const base64 = result && typeof result.image === "string" ? result.image : "";
  if (!base64) {
    await releaseReservation();
    throw new HttpError(503, "AI images aren't available right now. Please try again later.", "AI_UNAVAILABLE");
  }

  const usage = await db
    .prepare("SELECT count FROM image_usage WHERE user_id = ? AND day = ?")
    .bind(user.id, day)
    .first();
  const remainingToday = Math.max(cap - (usage ? usage.count : cap), 0);
  return jsonResponse(200, { image: `data:image/jpeg;base64,${base64}`, remainingToday });
}

// ---------------------------------------------------------------------------
// POST /api/generate — prompt-first AI ad writer (Workers AI text model).
// Login required, per-user daily cap with reserve/refund like /api/image.
// The model is asked for strict JSON; the response is parsed defensively and
// every field is sanitised/whitelisted. Any failure -> 503 AI_UNAVAILABLE so
// the frontend can fall back to its local heuristic parser (never dead-ends).
// ---------------------------------------------------------------------------

const GENERATE_CATEGORIES = ["app","food","ecommerce","fitness","beauty","realestate","course","service","other"];
const GENERATE_CTAS = ["Shop now","Download the app","Book now","Order now","Learn more","Get started","Sign up free"];

function cleanGeneratedText(value, cap) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, cap);
}

function parseGeneratedAd(raw) {
  let obj = null;
  if (raw && typeof raw === "object") obj = raw;
  else if (typeof raw === "string") {
    const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try { obj = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  }
  if (!obj || typeof obj !== "object") return null;
  const scenes = Array.isArray(obj.scenes)
    ? obj.scenes.map((x) => cleanGeneratedText(x, 180)).filter(Boolean).slice(0, 4)
    : [];
  const ad = {
    brand: cleanGeneratedText(obj.brand || obj.business, 60),
    product: cleanGeneratedText(obj.product, 90),
    hook: cleanGeneratedText(obj.hook, 160),
    benefit: cleanGeneratedText(obj.benefit, 160),
    price: cleanGeneratedText(obj.price, 40),
    link: cleanGeneratedText(obj.link, 60),
    location: cleanGeneratedText(obj.location, 60),
    category: GENERATE_CATEGORIES.includes(obj.category) ? obj.category : "other",
    cta: GENERATE_CTAS.includes(obj.cta) ? obj.cta : "Learn more",
    scenes,
    script: cleanGeneratedText(obj.script, 1000),
    caption: cleanGeneratedText(obj.caption, 1000),
    hashtags: cleanGeneratedText(
      Array.isArray(obj.hashtags) ? obj.hashtags.join(" ") : obj.hashtags, 300),
    imagePrompt: cleanGeneratedText(obj.imagePrompt, 400),
  };
  if (!ad.product || scenes.length !== 4 || !ad.script) return null;
  if (!ad.hook) ad.hook = scenes[0];
  if (!ad.brand) ad.brand = ad.product.split(/\s+/).slice(0, 3).join(" ");
  if (!ad.benefit) ad.benefit = scenes[1];
  if (!ad.caption) ad.caption = ad.hook;
  return ad;
}

async function handleGenerate(request, env) {
  const db = env.DB;
  const user = await requireUser(request, db);
  const body = await readJsonBody(request);
  const prompt = sanitisePromptPart(body.prompt, 600);
  if (prompt.length < 8) {
    throw new HttpError(400, "Describe your ad in a sentence first.", "INVALID_PROMPT");
  }
  const format = body.format === "ugc" ? "ugc" : "ad";
  const ugcStyle = ["review","unboxing","howto","testimonial"].includes(body.ugcStyle)
    ? body.ugcStyle : "review";
  const tone = ["friendly","bold","premium"].includes(body.tone) ? body.tone : "friendly";
  if (!env.AI) {
    throw new HttpError(503, "AI generation isn't available right now.", "AI_UNAVAILABLE");
  }
  const capOverride = Number.parseInt(env.GENERATE_DAILY_CAP, 10);
  const cap = Number.isInteger(capOverride) && capOverride >= 0 ? capOverride : DEFAULT_GENERATE_DAILY_CAP;
  const day = new Date().toISOString().slice(0, 10);
  if (cap === 0) {
    throw new HttpError(429, "You've used all your AI generations for today. Come back tomorrow.", "GENERATE_CAP", { remainingToday: 0 });
  }
  const reserve = await db
    .prepare(
      `INSERT INTO generate_usage (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1
       WHERE generate_usage.count < ?`
    )
    .bind(user.id, day, cap)
    .run();
  if (!reserve.meta || reserve.meta.changes !== 1) {
    throw new HttpError(429, "You've used all your AI generations for today. Come back tomorrow.", "GENERATE_CAP", { remainingToday: 0 });
  }
  const releaseReservation = () =>
    db.prepare("UPDATE generate_usage SET count = MAX(count - 1, 0) WHERE user_id = ? AND day = ?")
      .bind(user.id, day).run().catch(() => {});

  const styleGuide = format === "ugc"
    ? `Format: UGC-style creator video (${ugcStyle}). Scenes and script are FIRST PERSON, casual, talking-to-camera ("Okay so I tried...", "POV:", honest-review energy). Caption is in creator voice and includes #ad. imagePrompt describes a creator holding or using the product at home, selfie angle, natural light (used only if stock footage is unavailable). Never claim a real named person endorses the product.`
    : `Format: polished ad video, ${tone} tone. Scenes: 1 hook, 2 benefit, 3 offer/price, 4 call to action. imagePrompt describes a vertical product/lifestyle advertising photo.`;
  const system = [
    "You are the ad writer inside CovaAds, a tool that turns one sentence into a 15-second vertical ad video for TikTok, Instagram Reels and YouTube Shorts.",
    "The user may advertise anything: an app, restaurant, food brand, e-commerce product, fitness program, skincare, real estate, a course, or a local service.",
    styleGuide,
    "Prices in USD. Only include a price/offer if the user mentioned one or it is clearly implied (e.g. first month free); otherwise price is empty string. Never invent discounts, ratings, user counts or testimonials with numbers.",
    "Respond with ONLY a JSON object, no markdown, with exactly these keys:",
    '{"brand":"short brand name","product":"what is being advertised, max 8 words","hook":"scroll-stopping first line","benefit":"one strong benefit line","price":"$29 or First month free or empty","link":"domain or @handle if mentioned, else empty","location":"City, ST if mentioned, else empty","category":"one of app,food,ecommerce,fitness,beauty,realestate,course,service,other","cta":"one of: Shop now, Download the app, Book now, Order now, Learn more, Get started, Sign up free","scenes":["scene 1 line","scene 2 line","scene 3 line","scene 4 line with CTA"],"script":"the 4 scene lines joined as a natural 15-second voiceover","caption":"social caption without hashtags","hashtags":"6-8 hashtags separated by spaces","imagePrompt":"vertical image description, no text in image"}',
  ].join("\n");

  let result;
  try {
    result = await env.AI.run(TEXT_MODEL, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: `Ad prompt: ${prompt}` },
      ],
      max_tokens: 800,
      temperature: 0.7,
    });
  } catch {
    await releaseReservation();
    throw new HttpError(503, "AI generation isn't available right now.", "AI_UNAVAILABLE");
  }
  const ad = parseGeneratedAd(result && (result.response ?? result));
  if (!ad) {
    await releaseReservation();
    throw new HttpError(503, "AI generation isn't available right now.", "AI_UNAVAILABLE");
  }
  const usage = await db
    .prepare("SELECT count FROM generate_usage WHERE user_id = ? AND day = ?")
    .bind(user.id, day).first();
  const remainingToday = Math.max(cap - (usage ? usage.count : cap), 0);
  return jsonResponse(200, { ad, format, ugcStyle, remainingToday });
}

function handleHealth(env) {
  // Cheap and never 500s: reports binding presence only, no DB query.
  return jsonResponse(200, {
    ok: true,
    version: VERSION,
    bindings: { db: !!env.DB, ai: !!env.AI, assets: !!env.ASSETS },
  });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const ROUTES = [
  { method: "POST", pattern: /^\/api\/auth\/signup$/, handler: handleSignup, needsDb: true },
  { method: "POST", pattern: /^\/api\/auth\/login$/, handler: handleLogin, needsDb: true },
  { method: "POST", pattern: /^\/api\/auth\/logout$/, handler: handleLogout, needsDb: false },
  { method: "GET", pattern: /^\/api\/me$/, handler: handleMe, needsDb: true },
  { method: "POST", pattern: /^\/api\/trials\/consume$/, handler: handleConsumeTrial, needsDb: true },
  { method: "POST", pattern: /^\/api\/trials\/refund$/, handler: handleRefundTrial, needsDb: true },
  { method: "GET", pattern: /^\/api\/ads$/, handler: handleListAds, needsDb: true },
  { method: "POST", pattern: /^\/api\/ads$/, handler: handleCreateAd, needsDb: true },
  {
    method: "DELETE",
    pattern: /^\/api\/ads\/([^/]+)$/,
    handler: (request, env, match) => handleDeleteAd(request, env, decodeURIComponent(match[1])),
    needsDb: true,
  },
  { method: "POST", pattern: /^\/api\/image$/, handler: handleImage, needsDb: true },
  { method: "POST", pattern: /^\/api\/generate$/, handler: handleGenerate, needsDb: true },
  { method: "GET", pattern: /^\/api\/health$/, handler: (request, env) => handleHealth(env), needsDb: false },
];

async function handleApi(request, env, url) {
  checkCsrf(request, url);

  const pathMatches = ROUTES.map((route) => ({ route, match: route.pattern.exec(url.pathname) })).filter(
    (entry) => entry.match
  );
  if (pathMatches.length === 0) {
    return errorResponse(404, "Not found.", "NOT_FOUND");
  }
  const found = pathMatches.find((entry) => entry.route.method === request.method);
  if (!found) {
    return jsonResponse(
      405,
      { error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" },
      { Allow: pathMatches.map((entry) => entry.route.method).join(", ") }
    );
  }
  const { route, match } = found;
  if (route.needsDb) {
    if (!env.DB) {
      // Lets the frontend degrade gracefully before D1 is provisioned/bound.
      return errorResponse(503, "Database not configured yet.", "DB_UNAVAILABLE");
    }
    await ensureSchema(env.DB);
  }
  return route.handler(request, env, match);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        if (err instanceof HttpError) {
          return errorResponse(err.status, err.error, err.code, err.extra);
        }
        // Never leak internals; details go to the worker log only.
        console.error("CovaAds API error:", err);
        return errorResponse(500, "Something went wrong. Please try again.", "INTERNAL");
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
