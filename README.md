# CovaAds v2

Ad Maker for Nigerian sellers: type what you're selling, get ad scenes as a
short vertical video with a real-voice voiceover, a flyer, script, and
caption. v2 adds accounts, server-enforced free trials, My Ads, and
AI-generated product images — all on Cloudflare's free tier.

## Architecture

```
Browser ──► Cloudflare Pages (project "covaads")
              ├─ _worker.js  (advanced mode: handles /api/*, passes the rest through)
              │    ├─ env.DB  ──► D1 "covaads-db"   (users, sessions, ads, trials, usage)
              │    └─ env.AI  ──► Workers AI        (FLUX.1 Schnell product images)
              └─ env.ASSETS ──► static files        (index.html, og.png, favicon.png)
Browser ──► TTS API (separate Worker) for voiceover audio — called directly
            from the frontend, not proxied by _worker.js.
```

Everything is same-origin: the frontend calls `/api/*` with
`credentials: "same-origin"` and auth rides in an HttpOnly session cookie.
No build step, no dependencies, no secrets in code.

### Files

| File | What it is |
|---|---|
| `index.html` | The whole frontend (single file). |
| `_worker.js` | Pages advanced-mode worker: the entire `/api/*` backend. |
| `wrangler.toml` | Pages config + D1/AI bindings (source of truth once deployed). |
| `_headers` | Security headers for static asset responses. |
| `og.png`, `favicon.png` | Share preview + favicon. |
| `../CONTRACT.md` | The frontend ⇄ backend API contract. |
| `../tests/backend.test.mjs` | Backend tests (see below). |

## Bindings & provisioning

Required bindings: **D1** as `DB`, **Workers AI** as `AI`. `ASSETS` is
automatic in Pages advanced mode. Optional var: `IMAGE_DAILY_CAP`
(per-user daily AI image cap, default `10`).

Current state (2026-12-16): D1 database **`covaads-db`** already exists
(id `e1a1cdcf-4dcc-4908-b31d-9e3368c01385`, free tier, no tables yet —
`_worker.js` creates all tables automatically on first API use, so there is
**no migration step**). The id is already filled into `wrangler.toml`.

To go live with v2:

1. Deploy this folder to the Pages project `covaads` (git push to the
   connected repo, or `wrangler pages deploy .` from this folder).
   `wrangler.toml` declares the bindings, and once deployed it is the
   source of truth — dashboard binding edits are locked/overwritten by it.
2. **Fallback if bindings don't apply on a git deploy:** in the Cloudflare
   dashboard open Pages project `covaads` → Settings → Bindings and add,
   for **Production** (and Preview if wanted):
   - D1 database: variable name `DB` → `covaads-db`
   - Workers AI: variable name `AI`
   Then redeploy (bindings only take effect on a new deployment).
3. Verify: open `https://covaads.pages.dev/api/health` — expect
   `{"ok":true,"version":"v2","bindings":{"db":true,"ai":true,"assets":true}}`.
   Then sign up on the site; the first API call creates the tables.
4. Preview deployments share the production D1 unless a separate
   `[[env.preview.d1_databases]]` binding is added in `wrangler.toml` —
   do that before sharing preview links, or preview signups/trials will
   land in the production database.

If the DB binding is missing, API routes return
`503 {code:"DB_UNAVAILABLE"}` and the frontend degrades to guest mode
instead of breaking. Same idea for AI: `503 {code:"AI_UNAVAILABLE"}`.

Recreating from scratch (new account): `wrangler d1 create covaads-db`,
paste the printed `database_id` into `wrangler.toml`, deploy. Tables
auto-create; no SQL to run by hand.

## Local development

```sh
cd deploy
npx wrangler pages dev .        # serves site + worker; local D1/AI emulation
```

Backend tests (no Cloudflare needed — the worker is imported directly with
a real in-memory SQLite standing in for D1, plus stubbed AI/ASSETS):

```sh
cd ..                           # covaads-v2/
node --test tests/backend.test.mjs
```

## API routes

All responses JSON. Errors: `{error, code?}`. Full contract in
`../CONTRACT.md`.

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/auth/signup` | — | Create account (starts with 2 free trials), sets session cookie. 409 if email taken, 400 invalid input. |
| `POST /api/auth/login` | — | Log in, sets session cookie. 401 generic on bad credentials. |
| `POST /api/auth/logout` | cookie | Deletes session server-side, clears cookie. Idempotent. |
| `GET /api/me` | cookie | `{user \| null}` — never 401. |
| `POST /api/trials/consume` | ✓ | Atomically spend one trial → `{trialsLeft, receipt}`. 403 `NO_TRIALS` when empty. |
| `POST /api/trials/refund` | ✓ | `{receipt}` → `{trialsLeft, refunded}`. Receipt is one-time, owner-only, 30-minute window; anything else is `refunded:false` (no error leak). |
| `GET /api/ads` | ✓ | Caller's saved ads, newest first. |
| `POST /api/ads` | ✓ | Save an ad (fields length-capped server-side; max 100/user). |
| `DELETE /api/ads/:id` | ✓ | Delete own ad; 404 if missing or someone else's. |
| `POST /api/image` | ✓ | AI product image (FLUX.1 Schnell) → `{image: data URI, remainingToday}`. Daily cap 10/user → 429 `IMAGE_CAP`; AI down → 503 `AI_UNAVAILABLE`. |
| `GET /api/health` | — | `{ok, version, bindings}` — cheap, never 500s. |

Export flow: frontend consumes a trial first (gets a receipt), records the
video with voice, and refunds with the receipt if recording fails or falls
back to silent — so users only pay a trial for a successful voiced export.

## Security notes

- **Passwords:** PBKDF2-HMAC-SHA256 via WebCrypto, 100,000 iterations,
  per-user 16-byte random salt, stored self-describing
  (`pbkdf2-sha256$<iterations>$<salt>$<hash>`) so iterations can be raised
  later without invalidating old hashes.
- **Sessions:** 32 random bytes; only the SHA-256 hash is stored in D1, so
  a database leak doesn't leak usable tokens. Cookie is
  `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=30 days`. Logout deletes
  the server row; expired sessions are rejected and cleaned up.
- **Enumeration:** duplicate-signup and bad-login messages are generic;
  login for an unknown email still runs a dummy PBKDF2 verify so timing
  doesn't reveal whether an account exists.
- **Rate limiting:** D1-backed counter of failed auth attempts keyed by
  `hash(email + IP)` (raw IPs never stored); 10 failures / 15 min → 429.
- **CSRF:** `SameSite=Lax` cookie plus an Origin-host check on every
  state-changing `/api/*` request (mismatch → 403).
- **Trials:** consume is a single atomic `UPDATE … WHERE trials_left > 0`
  (no double-spend race). Refund atomically claims the receipt
  (owner-only, once, ≤30 min) and clamps free-plan balances at 2 — farming
  is impossible since every refund requires a prior consume.
- **Isolation:** every ads/trials/image query is scoped by the session's
  user id; another user's ad is indistinguishable from a missing one.
- **Input:** JSON bodies capped at 64 KB; email/password validated; ad
  fields length-capped; image prompt parts sanitised (control chars
  stripped, lengths capped) with a fixed "no text, no watermark" suffix.
- **Headers:** API responses carry `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff` (set in `_worker.js`, since `_headers`
  only applies to static assets). `_headers` adds nosniff, referrer policy,
  `X-Frame-Options: DENY`, and a restrictive Permissions-Policy to the
  static site.
- **No CSP yet, deliberately:** the frontend is a single file with inline
  script/style, calls the cross-origin TTS API
  (`https://tts.ehijieagbonhese25.workers.dev`), and plays/downloads
  `blob:`/`data:` media. A wrong CSP would silently break voice or export.
  Add one only after auditing the final frontend, e.g. starting from:
  `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' https://tts.ehijieagbonhese25.workers.dev; frame-ancestors 'none'`
  — then test signup, voice preview, export, and image generation before
  shipping it.

## Known limits

- **No email verification or password reset yet** — anyone can sign up
  with any email address, and a forgotten password means a new account.
  Add a transactional email provider before charging money.
- **Payments not connected.** `users.plan` exists (`free` today) but
  nothing upgrades it; trials are the only gate. Paystack is the planned
  next step — a payment link alone can't unlock features, the webhook
  must update `plan`/`trials_left` server-side.
- **Trial model:** 2 free voiced exports per account. Determined users can
  register extra emails; acceptable until payments + verification exist.
- **AI images:** capped at 10/user/day (override with `IMAGE_DAILY_CAP`)
  to stay inside Workers AI's free daily Neuron allowance; FLUX.1 Schnell
  at 4 steps is the cheap/fast setting, so quality is "good product shot",
  not studio-perfect. Cap resets at UTC midnight. A slot is reserved
  before generation and refunded if the model errors.
- **Rate limiting is per email+IP**, not global; a distributed credential
  -stuffing attack would need Cloudflare WAF/rate-limit rules in front.
- Sessions last 30 days with no "log out everywhere" UI (rows can be
  deleted in D1 manually if an account is compromised).
