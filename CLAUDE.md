# LogicMate — Backend

## Platform overview
LogicMate is a B2B AI automation marketplace (UAE, Kenya and international). Businesses subscribe to ready-made **chatbots**, **AI agents** and **automations**. This NestJS API powers the Next.js frontend (Vercel) and calls the Python pipeline service for agent/automation runs.

Where to read more:
- `ai/architecture.md` — authoritative collection/field reference
- `ai/rules.md` — working rules (e.g. #13: confirm field lists before any data-writing migration)
- `ai/traces.md` — dated log of every change and why
- `ai/feature-history.md` — older long-form feature write-ups (historical field names)
- `docs/test-cases/*.md` + `test/e2e/` — per-service test cases and the end-to-end harness

## CRITICAL: bring-your-own-key (BYOK) — never add a platform-wide fallback key
This is the core business model, not an implementation detail. Every customer adds their own API keys (OpenAI, Anthropic, Gemini, Atlas Seedance, …) under **Dashboard → API Keys** before any service can make AI calls for them. LogicMate holds no shared AI keys and pays for none of a customer's AI usage.

**Concretely:** `ApiKeysService.getDecryptedKey(userId, provider)` is the only way to obtain a provider key, always for the **owner** of the bot/service (never the caller — an admin acting for a client still bills the client's key). If there's no key, degrade gracefully (fallback message, skip the step) — never fall back to `process.env` or any shared key, not even for local testing. A `process.env.OPENAI_API_KEY` fallback was tried once and explicitly rejected by the platform owner. If a task seems to need a shared key ("demo mode", testing), stop and ask.

## Repos
- Frontend (Next.js): https://github.com/fahad065/ai-agents-automations-frontend.git
- Backend (this repo): https://github.com/fahad065/ai-agents-automations-backend.git
- Python pipelines: https://github.com/fahad065/logicmate-python-services.git

Branches: backend works on `fahad-development` and is pushed to both `fahad-development` and `main`; Railway deploys `main`.

## Stack
NestJS · MongoDB Atlas (Mongoose) · JWT access + refresh tokens + Google OAuth (Passport) · Resend (email) · Sentry (`@sentry/nestjs`) · pdfkit (invoices) · Railway (`Procfile: web: node dist/main.js`, `railway.json` health check on `/health`). API prefix `/api/v1`, port 4000 in dev.

## Running locally
```bash
npm install
npm run start:dev   # watch mode on port 4000
npm run build       # compile to dist/
npm test            # unit tests (jest, *.spec.ts under src/)
```
End-to-end: see `test/e2e/README.md` (local Docker Mongo + faked outbound network; **never point it at Atlas**).

## Environment variables
Read by the code (see `.env.example`): `PORT`, `MONGODB_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN`, `ENCRYPTION_KEY` (exactly 32 chars, encrypts API keys), `GOOGLE_CLIENT_ID/SECRET/CALLBACK_URL`, `FRONTEND_URL`, `BACKEND_URL` / `PUBLIC_API_URL` (this API's public origin, used in embed code + webhook URLs), `PYTHON_SERVICE_URL`, `PIPELINE_SECRET` (same value on the Python service, sent as `x-pipeline-secret` both ways), `CRON_SECRET` (only for the manual admin `cron/trigger`), `RESEND_API_KEY`, `SMTP_FROM`, `REPLY_TO_EMAIL`, `ADMIN_NOTIFY_EMAIL` (defaults to hello@logicmate.io), `SENTRY_DSN`, and file storage on Cloudflare R2: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PUBLIC_BUCKET`, `R2_PRIVATE_BUCKET`, `R2_PUBLIC_URL` (`R2_ENDPOINT` only for the e2e fake). Setup guide: `docs/cloudflare-r2-setup.md` — dev buckets for local/staging, prod buckets for production.

**No fallback values for `PIPELINE_SECRET` / `CRON_SECRET`** (removed 2026-12-04): unset `PIPELINE_SECRET` → agents/automations can't run and Python's reports are refused; unset `CRON_SECRET` → the manual cron trigger is off. Generate each with `openssl rand -hex 16`.

**Never commit `.env`** (`.env.save` and `.env.prod` are gitignored too).

## Production
- MongoDB Atlas database `ai-agents-automations-prod`.
- Admin login: not stored in the repo — ask the platform owner.

## What runs on startup
Only one thing: `ServicesService.onModuleInit()` seeds the service catalog (`seed-services.ts`) **if the `services` collection is empty** (a fresh local/test database). A populated database is never touched — the catalog is edited by hand in the admin Service Catalog, and a deleted service never comes back. All one-time migrations (users/services regrouping, api-key status, chatbots → userservices, About-page backfill) ran in production and were removed on 2026-11-18. Don't add new boot-time data writes; if data needs changing, agree the field list with the owner first (`ai/rules.md` #13).

## Modules (`src/modules/`)
| Module | Purpose |
|---|---|
| `auth` | Register/login/refresh/logout, Google OAuth (with `redirect` round-trip via OAuth `state`), email verification, forgot/reset password. **Sessions (2026-12-09):** access token 15 min; refresh token 30 days with "Remember me" (`login {remember:true}`; signup, email-verify and Google default to remembered, Google carries the choice in `state` as `1|<redirect>`), else 12 h; payload `rem` keeps the choice on refresh, `jti` makes each one unique, `refreshTokens()` verifies the JWT (expiry) and compares a SHA-256 of the whole token (old bcrypt hashes accepted once — bcrypt only read 72 chars, so every token of a user matched) |
| `users` | Profile, change password, deactivate; admin user management (grant free, extend trial) |
| `admin` | Platform overview, revenue, user list, per-tenant usage, admin email sender |
| `services` | The catalog of everything for sale (chatbots, agents, automations) |
| `userservices` | Every customer subscription — one collection, three Mongoose models (see below); agent/automation routes + crons |
| `chatbots` | Chatbot CRUD, knowledge base, conversations, analytics, model list, embed code, chatbot billing + trial cron |
| `chat` | The public chatbot engine + WhatsApp/Instagram webhooks (no auth) |
| `billing` | Payment ledger, invoices (numbered PDFs) |
| `api-keys` | Encrypted customer API keys + the provider adapter (`ai-provider.util.ts`) |
| `pipeline-runs` | Agent/automation run records (Python reports progress here) |
| `cms` | Pages + blog posts, bilingual (`cms` collection) |
| `notifications` | In-dashboard notifications |
| `activity-logs` | Append-only audit trail |
| `account-deletion` | Data export, 7-day deletion request/cancel + cron |
| `documents` | A user's private files (ID, licence…): uploaded via `POST /uploads` purpose `user-document` to the private R2 bucket, opened through 5-min signed links. |
| `document-tracker` | Document Expiry & Renewal Tracker (automation, `config.pipelineType 'document_tracker'`): `trackeditems`, plan limits, AI reading hand-off to Python, reminder cron. See "Agents & automations" below |
| `storage` | Cloudflare R2 client (`StorageService`, global): signed upload/download URLs, stat, list, delete, server-side `putObject`/`getObject` |
| `uploads` | **The one upload endpoint** `POST /uploads` — every upload names a *purpose* (`chatbot-knowledge`, `service-video`, `service-thumbnail`, `service-brochure`, `user-document`, `tracker-document`; `service-media` only for older admin pages); the purpose decides bucket, folder, types, size and who may upload. New upload features add a purpose in `uploads.service.ts` |
| `feedback` | Testimonials/feedback |
| `dashboard` | Read-only numbers for the Dashboard page: `GET /dashboard/my/summary|services|billing` (caller's own rows only) and `GET /dashboard/admin/summary|subscriptions|users|invoices` (admin). Lists take `search, type, status, from, to (YYYY-MM-DD, default this month), page, limit ≤50` |
| `contact` | `POST /contact/quote` — the Custom plan "Request a quote" form (public, 2 per 10 s / 5 per hour per IP, hidden honeypot field). Nothing stored: emails `ADMIN_NOTIFY_EMAIL` with Reply-To = the requester and notifies every admin |
| `email` | All email templates (Resend) |

## Collections
`users`, `services`, `userservices`, `knowledgebases`, `conversations`, `billings`, `invoicecounters`, `apikeys`, `pipelineruns`, `notifications`, `activitylogs`, `cms`, `documents`, `feedbacks`, `trackeditems`. Field lists: `ai/architecture.md`.

- **users** — name/email/password/role/status at the top; the rest grouped into `profile`, `auth` (e.g. `auth.isEmailVerified`), `plan`, `welcomeEmails`, `deletion`. Always return users through `sanitizeUser()` / `USER_PUBLIC_PROJECTION`.
- **services** — grouped into `content`, `seo`, `display`, `pipeline`, `pricing` (`pricing.tiers` = chatbot Basic/Pro). `status` (active/coming_soon/inactive) drives the "Live"/"Coming Soon" pill. Create/update use Mongoose `strict: 'throw'` → an unknown field is a 400, never silently dropped. The frontend reads services through `src/lib/service-view.ts`.
- **userservices** — shared top-level fields: `userId`, `type` (chatbot|agent|automation), `serviceId`, `name`, `status` (trial|active|past_due|suspended|cancelled), `isFreeForever`, `isDeleted`, `trialEndDate`, `nextRenewalDate`, `cancelledAt`, `plan {tier, monthlyFee, setupFee, currency}`, `adminNotes`, `trialReminderSentAt`, and a type-specific `config`:
  - `ChatbotUserService` (`CHATBOT_FILTER`): `config.botStatus` (draft/active/inactive — is the bot live), description, persona, language, fallbackMessage(_ar), humanHandoff, bookingUrl, `embedKey` (unique), `channels.{website,whatsapp,instagram}`, `outlets[]` (branches: address, hours, facilities, area tags, delivery apps, `insurance[]`), `chatModelConfig {provider, model}`.
  - `PipelineUserService` (`PIPELINE_FILTER`): pipelineType (= the Python `job_type`), niche, nicheSlug, enabledComponents, schedule, paused, customPrompt/useCustomPrompt, `aiProvider` (auto|openai|anthropic|gemini — which of the owner's AI keys this service uses), lastRunAt/totalRuns/totalCost.
  - `UserService`: untyped `config` — used for the admin subscription actions that work on any type.
- **knowledgebases / conversations / billings** link to a chatbot via `userserviceId`.
- **billings** — ledger rows; chatbot payments carry `kind` (setup|monthly|upgrade), `transactionRef`, and once confirmed `invoiceNumber` (`LM-<year>-0001`), `invoiceIssuedAt`, `invoiceLine`, `periodStart/End`, `invoiceKey` (the issued PDF saved in the private bucket).

## API routes (all under `/api/v1`, JWT unless noted)
```
auth            POST register | login | refresh | logout | forgot-password | reset-password | resend-verification
                GET  me | verify-email/:token | google | google/callback (public)
users           GET/PATCH profile · PATCH change-password · DELETE deactivate · admin: GET / , GET/PATCH/DELETE :id, PATCH :id/grant-free | :id/extend-trial | :id/pause-modules
admin           GET overview | revenue | users | usage · POST email/send            (inline role check)
services        GET / (public catalog) · GET :idOrSlug · admin: GET admin/all, POST, PATCH :idOrSlug, DELETE :idOrSlug
userservices    POST subscribe · GET my | billing-summary | / (admin: everyone) | :id | :id/run-status
                PATCH :id | :id/toggle | :id/schedule | :id/prompt · DELETE :id · POST :id/run
                GET :id/billing · POST :id/notify-payment (owner) · admin: PATCH :id/pricing, POST :id/confirm-payment
                admin: PATCH :id/extend-trial | :id/free-forever | :id/cancel  (work on ANY type, chatbots included)
                PATCH :id/record-run (Python, x-pipeline-secret) · POST cron/trigger (admin + CRON_SECRET)
chatbots        POST / · GET / · GET admin/all (admin; needs-setup flags + usage) · GET/PUT/DELETE :id
                POST/GET :id/knowledge · PUT/DELETE :id/knowledge/:kId
                GET :id/conversations | :id/analytics (Pro+) | :id/models?provider= | :id/embed-code | :id/billing
                PUT :id/pricing (admin) · POST :id/notify-payment (owner) · POST :id/confirm-payment (admin)
chat (public)   POST chat/:embedKey (per-bot throttle) · GET chat/:embedKey/config
                GET/POST webhooks/whatsapp/:embedKey · GET/POST webhooks/instagram/:embedKey
billing         GET / | summary | api-costs | profit-loss · POST / · GET :id/invoice (PDF; owner or admin)
api-keys        POST / (admin may pass userId) · GET / (admin may pass ?userId) · PATCH/DELETE :id · POST :provider/test
pipeline-runs   GET active | recent | stats | / (?userserviceId= one service's runs; page size capped at 100) | my | :runId · PATCH :runId/status | :runId/log (Python, x-pipeline-secret; completed/failed also notify the owner) · DELETE :runId
cms             GET content | content/:type/:slug (public) · admin: GET admin | admin/:id, POST admin, PUT/DELETE admin/:id, POST admin/seed
notifications   GET / | unread-count · PATCH :id/read | read-all · DELETE :id | clear-all
activity-logs   GET my | admin
account         GET export | deletion/status · POST deletion/request | deletion/cancel
uploads         POST / {purpose, contentType, size, name, …details} → signed PUT URL + key · DELETE /?purpose&key (unsaved upload) · GET file?purpose&key (5-min link to a private file)
                GET chatbots/:id/knowledge/media-usage (photo/PDF counts + plan limits)
documents       POST / {documentType, key, name, userId?(admin)} after an upload · GET / · GET :id/file (5-min link) · DELETE :id
feedback        GET public · POST / · GET / · PATCH :id/approve · DELETE :id
dashboard       GET my/summary | my/services | my/billing · admin: GET admin/summary | admin/subscriptions | admin/users | admin/invoices
contact         POST quote (public, rate-limited) — Custom plan quote request → team email + admin notifications
document-tracker  (all scoped to :sid = the owner's tracker subscription; another customer gets 404; admin allowed + activity-logged)
                GET :sid/summary | :sid/items (?state=needs_review|expiring|expired|active|archived|renewed|all, ?search, page ≤100) | :sid/items/:id | :sid/items/:id/file (5-min link) | :sid/export.csv
                POST :sid/items ({key,name} after an upload → AI read; else typed in) | :sid/items/import (≤500 rows, all-or-nothing)
                PATCH :sid/items/:id ({…, confirm:true}) · POST :sid/items/:id/confirm | renew | archive | restore | read · DELETE :sid/items/:id · PATCH :sid/settings · PATCH :sid/limits (admin, Custom plan)
                GET :sid/reads/:runId (what one AI read captured — File reading tab; only the document's latest read)
                GET internal/runs/:runId/file (Python, x-pipeline-secret; only while that file is being read)
```

## Guards & conventions
- **Every file lives in Cloudflare R2, uploaded from the browser (owner rule, 2026-11-23).** Brochures, demo videos, user documents, invoices, quotations and any future file go through `POST /uploads` with a purpose (add one in `uploads.service.ts` for a new kind of file); server-made files (invoices) use `StorageService.putObject()`. Never Vercel Blob, never a pasted file URL. Admin/customer upload fields are **upload-only**: first time an Upload button; afterwards a preview (`ui/media-preview.tsx`) with Replace (saves at once, old file deleted from R2) and Remove (confirm, clears the field, deletes the file).
- `JwtAuthGuard` everywhere; `@Public()` opts out. Admin checks are inline (`req.user.role === 'admin'` / `assertAdmin()`) in most controllers — follow whichever pattern the controller already uses.
- `PipelineSecretGuard` checks the `x-pipeline-secret` header against `PIPELINE_SECRET` (constant-time; unset → every call refused).
- Customer-editable chatbot fields go through the `CUSTOMER_EDITABLE_FIELDS` whitelist in `chatbots.service.ts` (`plan`/billing and `embedKey` are never customer-writable). Add a new editable field there explicitly.
- Bilingual: Arabic in `_ar` fields (UAE Gulf dialect); the API always returns both languages.
- Crons claim work atomically (`findOneAndUpdate` with the dedupe condition in the filter) before acting, so a second replica never double-sends.
- Swallowed errors in the chat engine and pipeline paths are reported to Sentry with tenant tags.

## Chatbots
- **Every chatbot is a subscription to a catalog service** (no blank bots). `POST /chatbots` takes `moduleSlug` (marketing page / Browse Services) or `template` (admin "build for a client", optional `userId`). Each new bot starts a 30-day trial; `tier` basic|pro sets `plan` from `pricing.tiers`. A setup-guide email (PDF attached) and a trial email go to the owner.
- **Tiers:** Basic = website widget, knowledge base, lead capture, hand-off, history. Pro adds WhatsApp, Instagram, analytics — enforced server-side (`update()` rejects enabling WhatsApp/Instagram on Basic, `getAnalytics()` rejects Basic). Custom = contact us.
- **Engine (`chat.service.ts`):** find bot by `config.embedKey`, require `botStatus === 'active'` and `isChatbotBillingActive()` (trial not lapsed / active / free forever). Rank every knowledge entry (embeddings/cosine where vectors exist, else keywords) and send as many as fit a size budget (`fitKnowledge`: ~10k chars, max 30 entries — a small knowledge base is read in full), build a prompt that only allows answers from the knowledge base + all branches, call the bot's provider with the owner's key. When nothing covers the question the model returns `[[NO_ANSWER]]`; the server sends the fallback (and on hand-off the contact request) in the customer's language — owner's EN/AR text, else translated with the owner's key. Knowledge entries can carry up to 5 photos + 1 PDF (`attachments`, uploaded via `POST /uploads` purpose `chatbot-knowledge`; photos (JPG, PNG, WebP, AVIF, GIF, BMP — HEIC/TIFF are converted to JPG in the browser first) ≤10 MB, PDFs ≤100 MB; per bot Basic 100 photos/20 PDFs, Pro 500/100): the AI copies the entry's `[[MEDIA:<id>]]` tag, the server strips it and returns `media` with the reply, the website widget shows a photo strip + brochure link (other channels get the text); files are deleted when removed from an entry, the entry or the bot is deleted. Lead capture (name/phone/email → owner email + notification, every tier), human hand-off (opt-in `humanHandoff`, on fallback or "talk to a person"; if no phone/email is known yet the reply asks for name + phone/email once per conversation — and the hand-off email says no details were shared yet), booking link.
- **AI provider:** one per bot (`config.chatModelConfig.provider` = openai|anthropic|gemini, `model` = `auto` or an id from `GET :id/models`, listed live with the owner's key). Embeddings use the same provider's default embedding model (`embeddingProviderFor()`); Claude has no embeddings API, so a Claude bot ranks by keywords. Switching provider re-embeds the knowledge base in the background.
- **Channels:** website widget (`chatbot-widget.js`, served by the frontend; CORS-open `/chat`). WhatsApp/Instagram need the client's Meta app: phone number id / account id, access token, **App Secret** (every webhook POST must carry a valid `X-Hub-Signature-256`) and the per-bot Verify Token shown in the Channels tab.
- **Embed code** uses `PUBLIC_API_URL` or `BACKEND_URL` (+`/api/v1`); if the widget can't reach the API in prod, check `BACKEND_URL`/`FRONTEND_URL` on Railway first.

## Billing & invoices (manual bank transfer, no card payments yet)
1. Admin sets/edits prices (`PUT /chatbots/:id/pricing`); Basic→Pro can be requested by the customer.
2. The customer transfers money and submits the reference (`POST :id/notify-payment` → PENDING `billings` row with `kind` + `transactionRef`, admin alert email).
3. The admin clicks Confirm (`POST :id/confirm-payment`): the subscription becomes active (+30 days renewal, Pro for upgrades), the matching PENDING row is marked PAID — or a PAID row is created if the customer never submitted one — and an invoice is issued: next `LM-<year>-NNNN` number (atomic counter in `invoicecounters`), PDF rendered with pdfkit (`billing/invoice-pdf.ts`), emailed to the owner as an attachment, saved to the private R2 bucket as `invoices/<year>/<number>.pdf` (`invoiceKey`), and downloadable from the Billing tab (`GET /billing/:id/invoice` serves the saved copy; older invoices, or a server without R2, are rendered from the row).
- Issuer details (name, address, TRN, VAT rate) live in `billing/invoice-issuer.ts` — currently "LogicMate, Dubai", no VAT. Update it when the LLC / VAT registration is in place.
- `chatbot-billing.cron.ts` (10:00 UTC daily) emails the 5-days-left warning and moves a lapsed trial to `past_due`; the chat engine's real-time gate doesn't wait for the cron.
- **Paid months (2026-12-09)** — `billing/subscription-renewal.cron.ts` (09:30 UTC daily, every type): 5 days before `nextRenewalDate` one "renews in N days" email + dashboard notice (claimed per date in `renewalReminderFor`); once the date passes unpaid, active → `past_due` (atomic), "paused — payment due" email, notice and admin alert. `past_due` stops the service (chat engine, runs, tracker adds/reminders); confirming a payment reactivates it. A `monthly` payment confirmed before the month ends runs on from the current end date (no lost days). Free-forever and zero-fee services are skipped. Manual run: admin `POST /userservices/cron/trigger {secret, job:"renewals"}`. Every confirmed month issues, emails and saves its own invoice (step 3 above).

## Agents & automations
Rebuilt from scratch from 2026-12-04: the YouTube and Instagram agents (Python pipelines, account-connect routes, Atlas model list, platform keys) and the dummy catalog seeds were removed; new ones are added by hand in the Service Catalog as each is built. `userservices` rows of type agent/automation (`pipeline-services.*`). Subscribe is catalog-driven (refuses chatbots, duplicates, coming-soon). Pause = `config.paused`; an unpaid trial becomes `past_due`. Crons in `pipeline-services.cron.ts`: every minute (scheduled runs), 09:00 UTC (trial reminders/expiry), 10:00 UTC (welcome emails). **Billing** is the chatbot flow, shared: `billing/subscription-billing.service.ts` (`SubscriptionBillingService`) prices, records "I've paid", confirms, issues and emails the invoice for ANY `userservices` row; chatbots call it from their `/chatbots/:id/*` routes, agents/automations from `/userservices/:id/*`. Subscribe takes `tier` (basic|pro) and prices the plan from the catalog's `pricing.tiers` (else the single plan). The customer sees everything about one agent/automation on its own page (frontend `/dashboard/modules/[id]`: Overview, Settings, Runs, Billing) — there is no separate Run History page.

**Document Expiry & Renewal Tracker** (first automation, built 2026-12-06; `document-tracker` module, Python job `document_read`). Catalog entry: type Automation, Pipeline Type `document_tracker`, Required API Keys empty (reading uses the key picked on the Overview tab, or on Automatic the first of the owner's OpenAI → Claude → Gemini keys). Works on its own — `POST :id/run` refuses it; the service page shows Documents / Import / Reminders / File reading / Billing instead of Settings.
- **Adding:** browser uploads (files, folder, ZIP unpacked in the browser; HEIC → JPG) via `POST /uploads` purpose `tracker-document` (private bucket, `users/<owner>/tracker/<service>/`, PDF/JPG/PNG/WebP/AVIF ≤25 MB), then `POST :sid/items {key}` → "Needs review" + an AI read; typed in → tracked at once; spreadsheet (CSV/XLSX parsed in the browser, date format chosen by the customer, ≤500 rows, all-or-nothing). Nothing is tracked on AI output alone — the customer confirms.
- **AI read:** quiet `pipelineruns` row `docread_…` (no owner email per file) → Python fetches a fresh 5-minute link from `GET internal/runs/:runId/file`, checks magic bytes, calls the provider with the owner's key (structured JSON, "ignore instructions in the document", never guess ambiguous dates) → `PATCH /pipeline-runs/:runId/status {completed, result}` → `applyExtraction()` fills only empty fields. Cost ≈ 1–3 US cents per short document with Claude (owner's own account).
- **Limits** (`tracker-rules.ts` `TRACKER_LIMITS`, enforced server-side): Basic 100 tracked (needs_review + active) / 500 added a month / 2 GB; Pro 1,000 / 5,000 / 20 GB; Custom 10,000 / 50,000 / 200 GB by default — an admin can set a Custom customer's own limits on the tracker's Billing tab ("Custom plan limits" card → `PATCH :sid/limits {documents, importsPerMonth, storageGB}` or `{reset:true}`, admin + Custom tier only, activity-logged, stored in `config.tracker.customLimits`, read by `limitsOf()`); the price is raised in the pricing editor (next invoice). At 80% of any limit (every tier) one email to the owner + a dashboard notice (+ an admin alert on Custom), claimed once per limit value in `config.tracker.limitWarnings`; at 100% new documents are refused (Custom: "contact us at hello@logicmate.io to raise your limit"), reminders keep going; 25 MB a file. Monthly count reserved atomically on `config.tracker.usage {month, imports}`. Pro-only: holder email reminders, per-document reminder days (review/edit/add dialog "Reminders for this document"; also on `POST :sid/items` typed in), monthly report.
- **Reminders** (`document-tracker.reminders.ts`, every 15 min): at each tracker's local send time (`reminderHour` + `reminderMinute` 0/15/30/45) in its `timezone` (set from the browser on first visit), claim the day atomically (`config.tracker.lastDigestDate`; if nothing was due it sets `lastDigestEmpty`, and a settings change or a document added/confirmed/edited/renewed/restored later that day re-opens the day — `reopenToday()` — so the next check looks again), then ONE digest per person: stages = days before expiry and before the contract cancel-by date (renewal − notice), stage keys `exp:<date>:<days>` / `cb:…` so nothing repeats and a late-added document gets one reminder, not a backlog; expired weekly while switched on. Emails carry title, holder and date only. Settings in `config.tracker` (`timezone, reminderOffsets, overdueWeekly, monthlyReport, reminderHour, reminderMinute`). Manual run: admin `POST /userservices/cron/trigger {secret, job:"tracker-reminders"}`.
- **My Services card:** the view carries `trackerReminder {hour, minute, timezone}` (from `readSettings(config.tracker)`); the agent `schedule` fields are unused for the tracker. Pause (`config.paused`) stops its reminders.
- **Renew** keeps the old version (`renewed`, linked by `previousVersionId`); **delete** removes the R2 file; account export has a "Tracked Documents" sheet; account deletion purges `users/<id>/tracker/`.
- **Drive pickers (Pro/Custom, owner decision 2026-12-10: free pickers only, no background folder sync, no email-in):** Upload → Google Drive is built (`frontend src/lib/google-drive-picker.ts`: Google sign-in pop-up with the non-sensitive `drive.file` scope, Google Picker, the browser downloads each picked file — Google Docs exported as PDF, >25 MB skipped — and uploads it through `POST /uploads`; the Google token stays in the browser, our servers never see it; needs `NEXT_PUBLIC_GOOGLE_DRIVE_CLIENT_ID` / `NEXT_PUBLIC_GOOGLE_PICKER_API_KEY` / `NEXT_PUBLIC_GOOGLE_APP_ID` on Vercel). Upload → OneDrive / SharePoint (work) and OneDrive (personal) are built too (`frontend src/lib/microsoft-picker.ts`, Microsoft File Picker v8 per github.com/OneDrive/samples: MSAL pop-up sign-in returning to `/auth/microsoft-popup` (redirect bridge), picker window by form POST + MessageChannel, Graph download link, read-only scopes; needs `NEXT_PUBLIC_MS_PICKER_CLIENT_ID`; setup `docs/integrations/microsoft-onedrive-sharepoint-setup.md`; Microsoft app registered 2026-12-12 in knowledgetruth2023's Default Directory, client id `8b88ae16-d534-415f-94e9-cf5b0debb01b`, publisher domain logicmate.io verified via `frontend public/.well-known/microsoft-identity-association.json` — **publisher verification (Partner Center MPN ID) postponed until LogicMate is a registered company**: until then work/school customers' IT admin approves the app once; personal OneDrive unaffected). Every option is always shown in the Upload menu (owner, 2026-12-10); without its Vercel value a click says it isn't switched on yet. Forward-by-email was dropped. Brochure and catalog content say "Included" on Pro & Custom.

**AI cost per service (2026-12-08):** `GET /userservices/:id`, `/my` and the admin list return `usage {runs, failed, runsThisMonth, cost, costThisMonth}` (lists: one grouped query per page) counted from that service's `pipelineruns` (the tracker's file reads included). Cost is what each run reported: Python's token counts × list price (`PRICES` in `app/ai.py`) — an estimate; provider usage/cost APIs need an organisation admin key and report per organisation, not per automation, so they are not used. The Overview tab shows Files read / Runs, AI cost (your key) and AI cost this month.

**AI key per service (2026-12-08):** an account holds one key per provider (API Keys page); each agent/automation picks which one it uses on its Overview tab (`PATCH /userservices/:id {aiProvider}`, owner only). `auto` = first key on file, OpenAI → Claude → Gemini. A chosen provider's key is required for a run (added to the catalog's Required API Keys, sent as `settings.ai_provider`); the tracker sends ALL the owner's AI keys to Python, chosen one first (Automatic: OpenAI → Claude → Gemini), and Python falls back to the next key when one can't read the file (no usable model, refused, out of credit, provider error) — owner decision 2026-12-12; `no_key` only when the owner has no AI key at all. Within each provider the model is chosen automatically too (see the Python CLAUDE.md). Chatbots already choose theirs on their Overview (`config.chatModelConfig`).

**Where work runs:** quick event-driven automation steps (replies, reminders, alerts, summaries) belong in this backend; slow/heavy jobs (AI media, document reading, long AI tasks) run in the Python job service (`logicmate-python-services`, see its CLAUDE.md).

**A run (`POST /userservices/:id/run`):** check status → read the catalog service's `pipeline.requiredApiKeys` → decrypt the **owner's** key for each with `getDecryptedKey()` (missing → 400 "Add your … key under API Keys") → create the `pipelineruns` record → `POST PYTHON_SERVICE_URL/jobs/run {job_type: config.pipelineType, run_id, user_id, userservice_id, settings, keys}` with `x-pipeline-secret` (Python answers 202 at once; if it refuses or is down the run is marked failed and the customer gets the reason). Python reports `PATCH /pipeline-runs/:runId/status` (step + label, completed with title/cost/resultUrl, failed with errorMessage) and `/log`, plus `PATCH /userservices/:id/record-run {cost}`; completion/failure emails + notifies the owner. Pipeline Type in the admin form = a Python `job_type` (only `selftest` so far); Required API Keys = exact ApiKey provider ids.

## Cron jobs
| Cron | When (UTC) | What |
|---|---|---|
| `pipeline-services.cron.ts` | every minute | run due scheduled agents/automations |
| `pipeline-services.cron.ts` | 09:00 | agent/automation trial reminders + expiry |
| `pipeline-services.cron.ts` | 10:00 | welcome email sequence (day 1/3/7) |
| `chatbot-billing.cron.ts` | 10:00 | chatbot trial 5-day warning + expiry |
| `billing/subscription-renewal.cron.ts` | 09:30 | paid months, every type: renewal reminder 5 days before, lapse to `past_due` when unpaid |
| `account-deletion.cron.ts` | 03:00 | day-7 reminder, day-8 deletion |
| `document-tracker.reminders.ts` | every 15 min | tracker reminder digests at each tracker's local hour; Pro monthly report on the 1st |
| `uploads/storage-cleanup.service.ts` | 04:00 | delete stray uploads (>24h old, not on any saved knowledge entry / service / document) from `chatbots/`, `services/`, `users/`; never invoices; skips a folder if >25% would go (bug guard) |

## Service CMS content files (owner rule, 2026-11-27)
Every `<service>-content.md` handed to the owner lists **every field of the admin Service Catalog form**, tab by tab, with a ready-to-paste value — including the ones that are dropdowns or look obvious. Never "pick the closest one": give the exact option.
- **Basic:** Name · Slug (exact; chatbots must match `TEMPLATE_TO_SERVICE_SLUG`) · Tagline · Icon (emoji) · Color (hex) · Type (`Chatbot` / `Agent` / `Automation`) · Sort Order (filled automatically: highest existing number for that type + 1 — state the number the owner should see) · Niche (one of: Content & Social Media `content_social`, Real Estate `real_estate`, Healthcare & Clinics `healthcare`, HR & Recruitment `hr_recruitment`, E-commerce & Retail `ecommerce_retail`, Marketing & Agencies `marketing`, Hospitality & Tourism `hospitality`, Education & Schools `education`, Logistics & Delivery `logistics`, Agriculture `agriculture`, Finance & Microfinance `finance`, Internal Copilot `internal_copilot`, Home & Property Services `home_services`, Automotive & Mobility `automotive`, Pet Care & Veterinary `pet_care` — the list lives in `admin-modules.tsx` `NICHE_OPTIONS` + `translations.ts` `industries_*`; add a niche there if none fits) · Description · Capabilities · Platforms · Demo video + Brochure (Upload) · Status (`Active` / `Coming soon` / `Inactive (hidden)`).
- **Pipeline** (agents/automations only): Pipeline Type (one of `PIPELINE_TYPES`), Pipeline Category (`Standalone Agent` / `Niche Pipeline`), Niche, Components, Required API Keys (from `API_KEY_OPTIONS`).
- **Content:** Hero Stats, Features, How It Works, FAQ. **Pricing:** chatbots Basic/Pro monthly + annual + features; agents/automations monthly + annual + features. **Arabic:** every `_ar` field, same line count and order as English.

## Every new service: review checklist (owner rule, 2026-12-06)
LogicMate serves businesses worldwide. Before building any chatbot, agent or automation — and again before calling it done — review it as each of these roles and fix what you find:
- **Security:** every route behind `JwtAuthGuard` unless deliberately `@Public()`; ownership in the DB filter (`userId`) — another customer gets 404, never someone else's data; admin-only actions checked server-side; inputs validated and size-capped (strings, arrays, files, page sizes); no secrets in code, logs or responses; machine-to-machine calls on `x-pipeline-secret`; webhooks verified by signature; private files only through 5-minute signed links; rate limits on anything public.
- **Privacy & compliance (GDPR/UK GDPR, UAE PDPL, Kenya DPA and similar):** collect the minimum; customer is controller, LogicMate processor (DPA on request); emails/notifications carry the minimum personal data; data is exportable and deleted with the account (and its files in R2); AI calls only with the owner's own key (BYOK) and only the data needed; no customer data for training; record admin actions in activity logs.
- **Finance:** price covers our infrastructure at the plan's limits (R2 storage/ops, email volume, Python compute) with a wide margin; every plan has hard limits enforced server-side (count, monthly volume, storage, file size); prices exclude VAT/sales tax; payments produce numbered invoices.
- **Architecture/reliability:** quick steps in the backend, heavy work in Python; crons claim work atomically; idempotent handlers; retries with backoff; failures reported to Sentry with tenant tags; nothing kept on local disk.
- **Product honesty:** marketing content, brochure and FAQ promise only what the code does; limits are stated plainly. Every Basic/Pro/Custom line is either enforced in code or a named owner commitment (Priority support, onboarding, integrations built and quoted for a Custom customer). The Custom card's bullets live in the frontend `custom-plan-card.tsx` (`customPlanBullets`) — keep them in step with the code (e.g. tracker `TRACKER_LIMITS.custom`).

## Testing
- Unit: `npm test`.
- End-to-end (`test/e2e/run.sh restaurant|gym|clinic|agent|tracker`): real backend + frontend + local Mongo, outbound OpenAI/Anthropic/Gemini/Resend/Meta calls faked by `fake-net.cjs`. Each new service gets `docs/test-cases/<service>.md` + `test/e2e/<service>-e2e.cjs`.

## What is next to build
1. Real Estate chatbot — standard chatbot feature set; pricing confirmed 2026-11-19: Basic $129/mo ($99 annual), Pro $199/mo ($159 annual); owner pastes the catalog content by hand. Owner decision: lead qualification (buy/rent, budget, area, bedrooms, timeline, cash/mortgage), hot/warm/cold scoring, routing leads to the right agent per office/area, CSV export and a daily lead summary go into a future **Real Estate AI agent**, not the chatbot. (Clinic done: content, brochure, pricing, demo site `fahad065/logicmate-clinic-website`, test cases + e2e 121/121; owner records the demo), Spa & Salon done 2026-11-24 ($99/$149, demo site `fahad065/logicmate-salon-and-spa-website`). Hotel: pricing confirmed 2026-11-24 — Basic $129/mo ($99 annual), Pro $199/mo ($159 annual); CMS content + brochure delivered (`docs/brochures/hotel-chatbot.html`); Custom-only hotel extras: live availability/rates from the PMS or booking engine, booking + payment in the chat, pre-arrival/in-stay messaging, housekeeping/room-service requests into hotel systems, several properties on one account. Auto Dealership: pricing confirmed 2026-11-25 — Basic $129/mo ($99 annual), Pro $199/mo ($159 annual); CMS content, knowledge base for the demo dealership (Meridian Motors) and brochure delivered (`docs/brochures/auto-dealership-chatbot.html`); Custom-only dealership extras: live inventory sync from the DMS/website feed, finance calculator + pre-approval, instant trade-in valuation, CRM integration, test-drive/service booking into calendars, several showrooms or brands on one account. Demo site `fahad065/logicmate-aut-dealership-website` (2026-11-26) uses the same data as the knowledge base. Home Services: pricing confirmed 2026-11-27 — Basic $99/mo ($79 annual), Pro $149/mo ($119 annual); new `home_services` template (slug `home-services-chatbot`, created by hand in the Service Catalog); CMS content, knowledge base for the demo company (Sparkwell Home Services) and brochure (`docs/brochures/home-services-chatbot.html`); Custom-only extras: booking into job-management software, instant photo quotes, online payment, technician tracking, maintenance-contract renewals, several brands on one account. Demo site: `fahad065/logicmate-home-services-website`. Car Rental: pricing confirmed 2026-11-28 — Basic $99/mo ($79 annual), Pro $149/mo ($119 annual); new `car_rental` template (slug `car-rental-chatbot`) and niche `automotive`; CMS content, knowledge base for the demo company (Drivewise Car Rental, 7 branches) and brochure (`docs/brochures/car-rental-chatbot.html`); Custom-only extras: live fleet availability/booking, online payment + deposit holds, digital agreements + licence upload, pick-up/return reminders, fine and toll handling, several brands. Demo site: `fahad065/-logicmate-car-rental-website`. Pet Care & Vet: pricing confirmed 2026-11-29 — Basic $99/mo ($79 annual), Pro $149/mo ($119 annual); new `pet_care` template (slug `pet-care-chatbot`; Locations labels "Services (vet, grooming, boarding…)", insurance accepted, "Mobile vet / home visits only", "Areas covered") and niche `pet_care`; CMS content, knowledge base for the demo group (Pawsley Pet Care, 8 locations in 5 countries incl. Nairobi) and brochure (`docs/brochures/pet-care-chatbot.html`). The bot never diagnoses — symptom questions go to a vet, emergencies get the emergency number first. Custom-only extras: live appointment slots/booking from practice software, vaccine and check-up reminders, online deposits, pet records and certificates in the chat, boarding check-in forms, several practices. Demo site: `fahad065/logicmate-pet-care-vet-website`.
2. WhatsApp/Instagram go-live per client (code done; needs each client's Meta app).
3. Agents/automations: first automation = Instant Lead Follow-up (plan agreed 2026-12-04: quick steps in the backend, heavy jobs in Python; leads stored on the automation with CSV download; reply email from the customer's own domain/mailbox; WhatsApp reused from a Pro chatbot or configured once). Owner must set `PIPELINE_SECRET` (same value on Railway backend + Python service) and `CRON_SECRET` (Railway) — no fallbacks any more. **Plan changed 2026-12-05:** lead follow-up dropped (crowded market); build order agreed: 1. Document Expiry & Renewal Tracker (**built 2026-12-06** — see Agents & automations; Basic $29/$23 · Pro $59/$47 · Custom; email-in and drive sync still to do), 2. Payment collections assistant, 3. Appointment no-show reducer, 4. Quotation builder, 5. Supplier bill processing, 6. CV screening.
4. Card payments (Stripe/Paddle) once the LLC exists; VAT on invoices once registered.
5. R2 upload helper in the Python job service for job output (before the first job that produces files).
6. Real booking-platform integration and AI voice calling — only on real client demand.
