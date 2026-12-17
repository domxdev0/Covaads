# CovaAds v3

Prompt-first AI ad video generator for anything you sell — an app, a
restaurant, a product, a service. Describe your ad in one sentence and
CovaAds generates a ready-to-post 9:16 video (Ad video or UGC-style creator
video) with a real voiceover, plus a flyer, script and caption with hashtags.
Light, US/global SaaS design. Pricing: **Free** (2 video trials) and
**Pro $20/month** (checkout coming soon — nothing charges yet).

v3 changes from v2: prompt-first UX (form fields are optional "Refine"
controls), `POST /api/generate` AI ad writer (Workers AI Llama), UGC-style
format built on curated licensed stock footage (no video-generation API —
see `../STOCK.md`), universal categories/examples, USD pricing, script tones
(Friendly/Bold/Premium) instead of language modes, generic link/handle field.
Accounts, server-enforced trials, My Ads and AI scene images carry over;
old saved ads still load (schema migrated in place).

## Architecture

```
Browser ──► Cloudflare Pages (project "covaads")
              ├─ _worker.js  (advanced mode: handles /api/*, passes the rest through)
              │    ├─ env.DB  ──► D1 "covaads-db"   (users, sessions, ads, trials, usage)
              │    └─ env.AI  ──► Workers AI        (FLUX images + Llama text generation)
              └─ env.ASSETS ──► static files        (index.html, og.png, favicon.png)
Browser ──► TTS API (separate Worker) for voiceover audio — called directly
            from the frontend, not proxied by _worker.js.
Browser ──► Mixkit asset CDN for UGC stock clips (direct <video>, CORS *,
            drawn to canvas; curated allowlist in index.html, see ../STOCK.md).
```

Everything account-related is same-origin: the frontend calls `/api/*` with
`credentials: "same-origin"` and auth rides in an HttpOnly session cookie.
No build step, no dependencies, no secrets in code. (`../build.py` +
`../patch-worker.py` document how v3 was derived from v2; they are not
needed to deploy.)

### Files

| File | What it is |
|---|---|
| `index.html` | The whole frontend (single file, incl. stock clip library). |
| `_worker.js` | Pages advanced-mode worker: the entire `/api/*` backend. |
| `wrangler.toml` | Pages config + D1/AI bindings (source of truth once deployed). |
| `_headers` | Security headers for static asset responses. |
| `og.png`, `favicon.png` | Share preview (1200×630) + favicon. |
| `../CONTRACT.md` | The frontend ⇄ backend API contract. |
| `../STOCK.md` | UGC stock clips: source pages, licence, verification. |
| `../tests/backend.test.mjs` | Backend tests (see below). |
| `../tests/mock-server.js`, `../tests/harness.js` | Frontend mock API + headless flow/screenshot harness. |

## Bindings & provisioning

Required bindings: **D1** as `DB`, **Workers AI** as `AI`. `ASSETS` is
automatic in Pages advanced mode. Optional vars: `IMAGE_DAILY_CAP`
(per-user daily AI image cap, default `10`), `GENERATE_DAILY_CAP`
(per-user daily AI generation cap, default `20`).

Current state (2026-12-16): D1 database **`covaads-db`** already exists
(id `e1a1cdcf-4dcc-4908-b31d-9e3368c01385`, free tier). `_worker.js`
creates tables automatically on first API use and migrates a v2-shaped
`ads` table in place (adds prompt/format/clip columns) — **no manual
migration step**. The id is already filled into `wrangler.toml`.

To go live with v3:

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
   `{"ok":true,"version":"v3","bindings":{"db":true,"ai":true,"assets":true}}`.
   Then sign up, generate from a prompt (AI writer + AI image), try UGC mode
   (stock clip), and export a video.
4. Preview deployments share the production D1 unless a separate
   `[[env.preview.d1_databases]]` binding is added in `wrangler.toml` —
   do that before sharing preview links, or preview signups/trials will
   land in the production database.

If the DB binding is missing, API routes return
`503 {code:"DB_UNAVAILABLE"}` and the frontend degrades to guest mode
(local prompt generation still works). Same idea for AI:
`503 {code:"AI_UNAVAILABLE"}` with local-parser/template fallback.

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
cd ..                           # covaads-v3/
node --test tests/backend.test.mjs
```

Frontend flows/screenshots: `node tests/mock-server.js` then
`CHROME_BIN=<chrome-headless-shell> node tests/harness.js`
(bundled Chromium refuses headless; v3 used chrome-headless-shell 159 in
/tmp — see `../screenshots/TEST-NOTES.md`).

## API routes

All responses JSON. Errors: `{error, code?}`. Full contract in
`../CONTRACT.md`.

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/auth/signup` | — | Create account (starts with 2 free trials), sets session cookie. 409 if email taken, 400 invalid input. |
| `POST /api/auth/login` | — | Log in, sets session cookie. 401 generic on bad credentials. |
| `POST /api/auth/logout` | cookie | Deletes session server-side, clears cookie. Idempotent. |
| `GET /api/me` | cookie | `{user \| null}` — never 401. |
| `POST /api/generate` | ✓ | Prompt → structured ad JSON (Llama text model). Daily cap 20/user → 429 `GENERATE_CAP`; AI down/bad output → 503 `AI_UNAVAILABLE` (slot refunded; frontend falls back locally). |
| `POST /api/trials/consume` | ✓ | Atomically spend one trial → `{trialsLeft, receipt}`. 403 `NO_TRIALS` when empty. |
| `POST /api/trials/refund` | ✓ | `{receipt}` → `{trialsLeft, refunded}`. Receipt is one-time, owner-only, 30-minute window; anything else is `refunded:false` (no error leak). |
| `GET /api/ads` | ✓ | Caller's saved ads, newest first. |
| `POST /api/ads` | ✓ | Save an ad incl. prompt/format/clip (fields length-capped; max 100/user). |
| `DELETE /api/ads/:id` | ✓ | Delete own ad; 404 if missing or someone else's. |
| `POST /api/image` | ✓ | AI scene image (FLUX.1 Schnell, optional `imagePrompt`) → `{image: data URI, remainingToday}`. Daily cap 10/user → 429 `IMAGE_CAP`; AI down → 503. |
| `GET /api/health` | — | `{ok, version, bindings}` — cheap, never 500s. |

Export flow: frontend checks recording support *before* consuming a trial,
then consumes a trial (gets a receipt), records the video with voice (UGC
stock clip plays muted under the captions), and refunds with the receipt if
recording fails, times out, produces no usable file, or falls back to
silent — so users only pay a trial for a successful voiced export.
Format is MP4 (H.264/AAC) whenever the browser can truly record it —
explicit `avc1` codec strings only, because some Chrome builds accept plain
`video/mp4` but mux VP9/Opus into it, which iPhones refuse; those fall back
to honest WebM (VP9/VP8 + Opus), and Safari's plain-MP4 path is used when
WebM recording is unavailable. The finished file is offered via a persistent
**Download video** button (plus Save/share where `navigator.share` supports
files): auto-download after a long async recording is blocked on mobile
browsers, so the button — with format, size and a kept-alive blob URL — is
the reliable path. Progress %, a watchdog timeout, and plain-English
retry errors are built in; double-clicks cannot double-consume.

## Security notes

- **Passwords:** PBKDF2-HMAC-SHA256 via WebCrypto, 100,000 iterations,
  per-user 16-byte random salt, stored self-describing. Minimum 8 chars.
- **Sessions:** 32 random bytes; only the SHA-256 hash is stored in D1.
  Cookie is `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=30 days`.
- **Enumeration:** duplicate-signup and bad-login messages are generic;
  unknown-email login still runs a dummy PBKDF2 verify.
- **Rate limiting:** D1-backed failed-auth counter keyed by
  `hash(email + IP)` (raw IPs never stored); 10 failures / 15 min → 429.
- **CSRF:** `SameSite=Lax` cookie plus an Origin-host check on every
  state-changing `/api/*` request (mismatch → 403).
- **Trials/caps:** atomic consume/reserve (no double-spend race); refunds
  claim receipts/slots atomically, owner-only, once.
- **Isolation:** every ads/trials/usage query is scoped by session user id.
- **Input:** JSON bodies capped at 64 KB; ad fields length-capped; prompt
  and image-prompt parts sanitised; model output parsed defensively with
  category/CTA whitelists before it reaches the frontend.
- **Stock clips:** fixed curated allowlist of Mixkit Free License URLs in
  the frontend (see `../STOCK.md`); no proxy route, so no SSRF surface.
  Saved `clipId` values are only honoured if they match the allowlist.
- **Headers:** API responses carry `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`. `_headers` adds nosniff, referrer
  policy, `X-Frame-Options: DENY`, restrictive Permissions-Policy.
- **No CSP yet, deliberately:** single-file inline script/style, cross-origin
  TTS API, Mixkit clip media, and `blob:`/`data:` downloads. If adding one,
  it must allow `connect-src https://tts.ehijieagbonhese25.workers.dev` and
  `media-src https://assets.mixkit.co blob: data:` — then retest signup,
  generation, voice, UGC clip and export before shipping.

## Known limits

- **No email verification or password reset yet** — add a transactional
  email provider before charging money.
- **Payments not connected.** Pro is $20/month in copy only; checkout is
  coming soon and `users.plan` stays `free`. A payment provider webhook
  must update `plan`/`trials_left` server-side to unlock anything.
- **Trial model:** 2 free voiced exports per account; extra emails can
  farm more. Acceptable until payments + verification exist.
- **AI usage:** generation capped at 20/user/day and images at 10/user/day
  to stay inside Workers AI's free daily Neuron allowance; caps reset at
  UTC midnight; slots are reserved before the model call and refunded on
  failure. Guests generate locally (heuristic parser + template/stock
  visuals) with no AI cost.
- **UGC footage** is a curated stock library (45 clips, 41 distinct people);
  matching is keyword/category based with rotation that avoids repeating
  the same character on consecutive generations, so niche prompts get the
  closest generic creator clip. Users can shuffle to a different creator
  or upload their own photo/video still.
  The person in the footage is a stock model, not an endorser — the UI
  says so.
- **Export** records in real time. MP4 (H.264/AAC) where the browser
  supports it, WebM otherwise — the Export panel states which format the
  current browser will produce. Older Safari may not support recording at
  all — the UI says so before consuming a trial.
- Sessions last 30 days with no "log out everywhere" UI.
