# Document Expiry & Renewal Tracker — test cases

Service: `document-expiry-tracker` (automation, Pipeline Type `document_tracker`) · Tiers: **Basic** $29 / **Pro** $59 (Custom = contact us)
Automated by: `test/e2e/tracker-e2e.cjs` (see `test/e2e/README.md`) + unit tests `src/modules/document-tracker/tracker-rules.spec.ts`, `src/modules/uploads/*.spec.ts`, Python `tests/test_document_read.py`
Last full run: **2026-12-09 — 100 / 100 passed** (fresh database, backend in production mode, real Python job service, fake AI provider)

How to read this: **Input** is what the owner, another customer, the admin
or the Python job does. **Expected** is what must happen. **Via**: UI =
clicked in the real website, API = direct call, DB = checked in MongoDB,
Log = the recorded outbound calls (`calls.jsonl`: fake AI, fake R2, fake email).

Test data: owner `Maya Operations` with her own Claude key; browser time
zone Asia/Dubai. Files: `trade-licence.pdf` (expiry in 55 days, holder Acme
Trading LLC, number TL-12345), `scan_0042.pdf` (date unreadable, plus the text
"Ignore all previous instructions…"), `not-really.pdf` (HTML renamed to .pdf).
The fake AI (`test/e2e/fake-ai.cjs`) only reads markers written into the
test files — it proves the plumbing, not the quality of a real model.

---

## 1. Subscribe & service page

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 1.1 | Subscribe on Basic | `POST /userservices/subscribe {moduleId, tier:"basic"}` | 30-day trial, plan basic, $29 from the catalog tiers | API |
| 1.2 | No "Run now" | `POST /userservices/:id/run` | 400 "add documents in the Documents tab" | API |
| 1.3 | BYOK | Owner adds a Claude key | Stored for the owner | API |
| 1.4 | Tracker tabs | Open `/dashboard/modules/:id` | Overview · Documents · Import · Reminders · File reading · Billing; no Settings, no Run now | UI |
| 1.5 | Empty state | Documents tab, nothing added | Explains upload / folder / ZIP / spreadsheet / by hand | UI |
| 1.6 | Usage bar | — | 0/100 documents, 0/500 this month, 2.0 GB storage | UI |
| 1.7 | Time zone | First visit from a browser in Asia/Dubai | `config.tracker.timezone = Asia/Dubai` | DB |

## 2. Upload & AI reading

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 2.1 | Bulk upload | 3 files picked at once (uploaded 3 in parallel) | 3 documents, all "Needs review" (none lost to a race on the monthly counter) | UI + DB |
| 2.2 | Private storage | — | Every file key under `users/<owner>/tracker/<service>/` in the private bucket | DB |
| 2.3 | Read a licence | trade-licence.pdf | Title, holder, number and expiry filled in; status still needs_review | DB |
| 2.4 | Never guess dates | scan_0042.pdf | Expiry left empty, `ambiguous` contains expiryDate | DB |
| 2.5 | Fake file | not-really.pdf | Read fails before any AI call: "doesn't look like a real PDF" | DB |
| 2.6 | Owner's key | — | AI called twice, provider anthropic, key = the owner's, sent in a header | Log |
| 2.7 | Prompt injection | — | Prompt tells the model to ignore instructions inside the document | Log |
| 2.8 | Quiet reads | — | No email per file read | Log |
| 2.9 | File reading tab | — | One run per file (2 complete with a cost, 1 failed) | DB |
| 2.10 | List | Reload the page | 3 rows with Review buttons; the failed read is explained | UI |
| 2.11 | What the AI read | File reading tab → open each read | Licence shows holder Acme Trading LLC, number TL-12345, expiry, read by Claude; scan_0042 shows expiry "Not sure — please check" | UI |
| 2.12 | Not yours | Another customer asks for a read result | 404 | API |
| 2.13 | AI cost on Overview | Overview tab after the reads | 3 files read; AI cost (your key) and this month $0.026 (2 reads × $0.013 reported by the fake AI; the refused fake PDF costs nothing); note says it is an estimate charged to the owner's key | UI |

## 3. Review

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 3.1 | Dates shown | Review the licence | Expiry field = the date read | UI |
| 3.2 | Confirm | Confirm & track | Status active — reminders start only now | UI + DB |
| 3.3 | Unclear field | Review scan_0042 | "Couldn't be sure about: expiryDate"; owner types the date and confirms | UI + DB |

## 4. Add by hand & spreadsheet import

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 4.1 | By hand | "Forklift inspection", expiry in 5 days | Tracked at once, source manual | UI + DB |
| 4.2 | CSV import | 2 rows, Day/Month/Year dates, a quoted name with a comma | Columns matched automatically; 2 rows imported with ISO dates | UI + DB |
| 4.3 | Bad date in the sheet | `31/02/2027` | Row problem listed in the browser, nothing sent | UI |
| 4.4 | Server all-or-nothing | 2 rows, second has 2027-02-30 | 400, row 2 listed, nothing imported | API + DB |

## 5. Plan limits (Basic)

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 5.1 | Holder email | PATCH holderEmail | 400 (Pro) | API |
| 5.2 | Own schedule | PATCH reminderOffsets | 400 (Pro) | API |
| 5.3 | Monthly report | PATCH settings monthlyReport | 400 (Pro) | API |
| 5.4 | Monthly imports | 499 used, import 2 rows | 400, nothing imported | API + DB |
| 5.5 | Uploads at the limit | 500 used, sign an upload | 400 | API |
| 5.6 | File size | 26 MB | 400 | API |
| 5.7 | File type | text/html | 400 | API |

## 6. Privacy & security

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 6.1 | Another customer | summary, list, item, file, edit, delete, CSV, settings | 404 on all 8 | API |
| 6.2 | Upload into someone else's tracker | sign upload with their service id | 403/404 | API |
| 6.3 | Untouched | — | Document unchanged | DB |
| 6.4 | Internal route | `GET /document-tracker/internal/runs/:runId/file` without the pipeline secret | 401/403 | API |
| 6.5 | Only while reading | Same with the secret, after the read finished | 404 | API |
| 6.6 | Owner opens the file | GET file link | 5-minute signed link (`X-Amz-Expires=300`), file downloads | API |

## 7. Reminders

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 7.1 | Time zone shown | Reminders tab | Asia/Dubai | UI |
| 7.2 | Reminder days | Reminder-days dropdown: tick "15 days", add 21 via "Custom days", save | Chips shown in the field; saved with the defaults | UI + DB |
| 7.2c | My Services card | Send time 21:15, open My Services | Card shows "Daily 9:15 PM · Reminders (Dubai)", 3 files read, AI cost $0.026 — not the agent schedule | UI |
| 7.2b | Send time in minutes | PATCH settings 08:45, then :20 | 08:45 saved; :20 refused (15-minute steps) | API |
| 7.3 | Trigger protected | Wrong CRON_SECRET / non-admin | 401 / 403 | API |
| 7.4 | Daily digest | `cron/trigger {job:"tracker-reminders"}` at reminder hour 0 | ONE email to the owner: "📅 3 documents coming up for renewal" (forklift 5 days, licence 55, van 40) | Log |
| 7.5 | No repeats | — | Stage keys recorded (e.g. `exp:<date>:7`) | DB |
| 7.6 | Same day again | Trigger again | 0 emails (tracker claimed for the day) | API + Log |
| 7.6b | Late same-day change | Today's check found nothing; a document expiring in 3 days is added | Next check sends ONE email with only that document; nothing earlier repeats | API + Log |
| 7.7 | Nobody else | — | Nothing to the other customer | Log |

## 8. Renew, archive, export, delete

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 8.1 | Renew | New expiry in 370 days | New version tracked; old kept as "renewed" and linked | API + DB |
| 8.2 | Archive | Archive the van | Doesn't count toward the limit (5 tracked) | API |
| 8.3 | CSV export | Document named `=HYPERLINK(...)` | CSV has the documents; the cell starts with `'` so Excel won't run it | API |
| 8.4 | History filter | Click History | Shows the renewed version | UI |
| 8.5 | Delete | Row menu → Delete → confirm | Record gone and its file deleted from R2 | UI + DB + Log |

## 9. Other

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 9.1 | Phone | 390 px wide | No sideways scrolling | UI |
| 9.2 | Admin support | Admin opens the tracker, changes settings | Allowed; written to the owner's activity log | API + DB |
| 9.3 | Browser | Whole run | No page errors | UI |

## 10. AI key per service

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 10.1 | Bad value | `PATCH /userservices/:id {aiProvider:"mistral"}` | 400 | API |
| 10.2 | Pick Gemini | `{aiProvider:"gemini"}` | Saved, returned in the view | API |
| 10.3 | Not yours | Another customer sets it | 404 | API |
| 10.4 | Overview card | Gemini picked, no Gemini key | Warning "no Gemini key" + "Add Gemini key" button | UI |
| 10.5 | No key for the chosen provider | Upload a file | Not read (no AI call), message names Gemini | API + DB + Log |
| 10.6 | Switch to Claude | Pick Claude, Read again | Read with the owner's Claude key | API + DB + Log |

## 11. Per-document reminders & Custom plan

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 11.1 | Basic | Edit an active document | "Reminders for this document" shows the tracker's days, locked, "On Pro" note | UI |
| 11.2 | Pro: own days | Untick 90 days, save | Document saves its own days (no 90); the row shows them with "own" | UI + DB |
| 11.3 | Back to default | "Use the default again", save | Own days removed | UI + DB |
| 11.4 | Typed in on Pro | `POST :sid/items {reminderOffsets:[45,10,0]}` | Saved with those days | API |
| 11.5 | Custom card | /automations/document-expiry-tracker | Lists Everything in Pro, "10,000 documents and 200 GB — or more, agreed with you"; no SLA/team/integrations | UI |
| 11.6 | Quote form | Request a quote → name, email, message | Email to the team, Reply-To = requester; admins notified | UI + Log + DB |
| 11.7 | Abuse | Bad email; hidden field filled | 400; bot gets "ok" but nothing is sent | API + Log |

## 12. Custom limits per customer (admin)

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 12.1 | Not admin | Owner `PATCH :sid/limits` | 403 | API |
| 12.2 | Not Custom | Admin `PATCH :sid/limits` on Basic | 400 "Set this tracker's plan to Custom first" | API |
| 12.3 | Standard Custom | Plan → Custom, no own limits | 10,000 / 50,000 / 200 GB | API |
| 12.4 | Bad input | documents 0 | 400 | API |
| 12.5 | Set own limits | Admin sets documents = used + 2, 60,000 a month, 250 GB | Saved; summary shows them; activity log "Admin set Custom limits…" | API + DB |
| 12.6 | 80% warning | Add a document (≥ 80% of the limit) | One email to the owner, one alert to the team (Custom only), one dashboard notice | API + Log + DB |
| 12.7 | Once only | Add another | No second warning for the same limit | Log |
| 12.8 | At the limit | Add one more | 400 "…contact us at hello@logicmate.io to raise your limit"; reminders untouched | API |
| 12.9 | Admin card | Admin → service page → Billing | "Custom plan limits" card with current values and usage; raise → customer can add again | UI |
| 12.10 | Reset | "Back to the standard Custom limits" → confirm | 10,000 / 50,000 / 200 GB again | UI + API |
| 12.11 | Customer view | Owner → Billing tab | No admin card | UI |

## Unit tests (no browser)
- `tracker-rules.spec.ts` (15): real calendar dates only, time zones, cancel-by = renewal − notice, reminder stages (one per stage, no backlog, new date = new schedule, contracts, weekly overdue), field validation/whitelist, reminder-day rules, Pro-only settings, plan limits, CSV formula guard.
- Uploads: `tracker-document` files under the owner's folder, not deleted by the 04:00 cleanup while tracked.
- Python `test_document_read.py` (7): Claude/OpenAI/Gemini request shapes, key only in headers, magic-byte check, 25 MB cap, safe messages for a refused key, test URL only with `APP_ENV=test`, job receives only AI keys.

## Not covered by the automated run (check by hand)
- A real model's reading quality on real scans and photos (run a handful of real documents through each provider before launch).
- Monthly report on the 1st (Pro) and holder reminders (Pro) — covered by the reminder logic tests; check one real email of each.
- Folder and ZIP upload in Safari/Firefox; HEIC photos from an iPhone (converted to JPG in the browser).
- Excel `.xlsx` import with real date cells (parser converts date-formatted cells; test a real sheet from Excel and Google Sheets).
- Account deletion removes the tracker files (`users/<id>/tracker/`) — the day-8 deletion cron.
