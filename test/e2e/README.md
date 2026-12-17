# End-to-end tests (real backend + real frontend + real MongoDB)

What each suite checks, with inputs and expected outputs, is written up in
[`docs/test-cases/`](../../docs/test-cases/) — one file per service. This
folder is the machinery that runs them.

## What is real and what is faked

| Real | Faked (by `fake-net.cjs`, test-only) |
|---|---|
| NestJS backend from `dist/`, `NODE_ENV=production` (same CORS/security as Railway) | OpenAI / Anthropic calls — a tiny stand-in "model" that answers from the knowledge snippets in the prompt |
| Next.js production build of the frontend, driven by Playwright | Resend (emails are recorded, not sent) |
| MongoDB 7 (Docker, throwaway `lm_e2e` database) | Meta Graph API (WhatsApp/Instagram sends are recorded) |
| Uploads: signed URLs, browser PUT, key checks, cleanup | Cloudflare R2 — `fake-s3.cjs` on :4566 (S3 API + CORS, started by `run.sh`; calls logged as kind `s3`) |
| Encryption, BYOK key lookup, knowledge search, lead capture, hand-off, billing gates, webhook signatures | |

The stand-in model proves the plumbing (right prompt, right key, right
reply routed to the right place). It says nothing about the quality of a
real model's answers — check that by hand on a real bot.

Every faked call is appended to `calls.jsonl`, which the suites assert on
(e.g. "the WhatsApp reply was sent with the bot's own token").

## Run it

```bash
# backend repo
npm run build
# frontend repo (separate terminal) — build with the e2e's dummy picker ids, or the
# tracker's Google Drive / OneDrive checks fail ("isn't switched on yet")
NEXT_PUBLIC_API_URL=http://localhost:4000/api/v1 \
NEXT_PUBLIC_GOOGLE_DRIVE_CLIENT_ID=e2e-client.apps.googleusercontent.com \
NEXT_PUBLIC_GOOGLE_PICKER_API_KEY=e2e-picker-key NEXT_PUBLIC_GOOGLE_APP_ID=123456789 \
NEXT_PUBLIC_MS_PICKER_CLIENT_ID=11111111-2222-3333-4444-555555555555 \
npm run build && npx next start -p 3410
# backend repo
bash test/e2e/run.sh restaurant   # or: gym, clinic, agent, tracker, payments, appointments
# agent, tracker and payments also start the Python job service from ../logicmate-python-services
# (tracker also starts fake-ai.cjs on :4590 — Python uses it only with APP_ENV=test)
# (PYTHON_BIN=<python with its requirements installed>, default python3)
```

`run.sh` starts MongoDB in Docker if needed, wipes `lm_e2e`, starts the
backend with `e2e.env` (dummy secrets only — never put real ones here) and
runs the suite. Screenshots land in `test/e2e/shots/`.

**Never point this at Atlas.** It creates users, chatbots and payments and
drops its database at the start of every run.

## Adding a service

Copy `restaurant-e2e.cjs` to `<service>-e2e.cjs`, change the knowledge base
and questions, and add `docs/test-cases/<service>.md` with the same table
layout as the restaurant one.

The backend seeds the service catalog only into an empty database, which
every run starts with (the suite drops `lm_e2e` first).
