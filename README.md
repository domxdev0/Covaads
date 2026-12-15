# CovaAds

Type it. CovaAds makes your ad video.

AI ad maker for Nigerian sellers and small businesses: describe what to
advertise, add a photo, and get animated ad scenes, a vertical ad video
preview with voiceover, a downloadable flyer, script, and caption.

## Deploy on Cloudflare Pages

Option A — Direct upload (fastest):
1. Cloudflare dashboard -> Workers & Pages -> Create -> Pages -> Upload assets
2. Project name: covaads
3. Upload index.html and _headers (or covaads-cloudflare.zip)
4. Deploy. Your site goes live at https://covaads.pages.dev

Option B — GitHub (auto-deploy on every push):
1. Push this folder to a GitHub repo named `covaads`
2. Cloudflare dashboard -> Workers & Pages -> Create -> Pages -> Connect to Git
3. Pick the repo. Framework preset: None. Build command: (empty).
   Build output directory: / (repository root — index.html is at the root)
4. Deploy.

Option C — Wrangler CLI:
  npx wrangler pages deploy . --project-name covaads

## Status
- Checkout is marked "coming soon" — payments are not connected yet.
- Video export is silent WebM; the voice plays in the preview.
- Next steps: connect payments (Paystack/Selar), real AI images + Nigerian
  TTS voices via API, accounts/credits backend (Cloudflare Workers + D1).
