# LogicMate — General Q&A briefing

Living summary for the owner's "LogicMate — General Q&A" session: what is built, decided and pending. Updated by the build session after every piece of work (newest entries in the Change log at the bottom). Last updated: 2026-12-17.

This is what the main build session ("Environment variables and repo setup") built and decided. Keep it as reference for answering questions. Each repo's CLAUDE.md is the full reference.

## Repos (all pushed)
- Backend (NestJS): fahad065/ai-agents-automations-backend. Branches fahad-development + main; Railway deploys main.
- Frontend (Next.js): fahad065/ai-agents-automations-frontend. Branches main + fahad-development; deployed on Vercel.
- Python job service: fahad065/logicmate-python-services. Branches main + fahad-development.

## Standing rules
- **BYOK only.** Every customer adds their own OpenAI, Claude or Gemini key under Dashboard → API Keys. LogicMate never holds or pays for a shared AI key, and there is no fallback key (the owner explicitly rejected one).
- Every file goes to Cloudflare R2 through `POST /uploads`, with a purpose.
- Every new service is reviewed for security, privacy (GDPR, UAE PDPL, Kenya DPA), finance (plan limits vs cost) and architecture.
- Every page must work from a 360px phone up.
- Payments are manual bank transfer, with numbered invoices. Card payments come once the LLC exists.

## Services
### 1. Chatbots
- Industry templates, each with Basic / Pro / Custom.
- Basic: website widget, knowledge base, lead capture, hand-off to a person, conversation history.
- Pro adds WhatsApp, Instagram and analytics.
- Each bot uses one AI provider, with the owner's own key. 30-day trial.

### 2. Document Expiry & Renewal Tracker (built 2026-12-06)
- Prices: Basic $29 ($23 annual) · Pro $59 ($47) · Custom.
- Adding documents: uploads, plus Google Drive and OneDrive/SharePoint on Pro. The AI reads the dates (Python job `document_read`), the owner confirms, then reminder digests go out at the owner's local time.
- Limits:

  | Plan | Documents tracked | Added per month | Storage |
  |---|---|---|---|
  | Basic | 100 | 500 | 2 GB |
  | Pro | 1,000 | 5,000 | 20 GB |
  | Custom | 10,000 | 50,000 | 200 GB |

  An admin can raise a Custom customer's limits.

### 3. Invoice & Payment Reminders Assistant (built 2026-12-13)
- Slug `invoice-payment-reminders`, Pipeline Type `payment_reminders`.
- Prices: Basic $29 ($23 annual) · Pro $99 ($79) · Custom.
- **Invoices:** each is "To collect" (a customer owes the business) or "To pay" (a supplier bill).
  - Added by upload, typed in, or spreadsheet import (up to 500 rows, all or nothing).
  - The AI reads each file (Python job `invoice_read`); the owner confirms it before anything is reminded.
- **Basic:** a daily list to the owner only, plus a one-click "Remind" that opens the owner's own email app or WhatsApp with a ready message.
- **Pro adds:**
  - Automatic customer emails: one email per customer, on working days only. Default schedule is 3 days before due, on the due date, then 3, 7, 14 and 30 days after.
  - English and Arabic wording.
  - A customer page `/pay/<token>` with "I've paid", "I'll pay on…", "There's a problem" and unsubscribe.
  - Bank statement matching, done entirely in the browser; the statement is never uploaded.
  - Drive and OneDrive pickers.
  - "Send now", at most once per customer every 20 hours.
- **Limits:**

  | Plan | Open invoices | Reads per month | Customer emails per month | Storage |
  |---|---|---|---|---|
  | Basic | 200 | 300 | 0 | 2 GB |
  | Pro | 2,000 | 3,000 | 5,000 | 20 GB |
  | Custom | 20,000 | 30,000 | 50,000 | 200 GB |

- **Sender:** customer emails come from `"<Business> via LogicMate" <reminders@notify.logicmate.io>`, and replies go to the business.
  - `notify.logicmate.io` is a separate Resend sending subdomain, so complaints about reminders never affect `logicmate.io`.
  - Verified in Resend (account mohammedfahad065@gmail.com). Cloudflare Email Routing forwards it to knowledgetruth2023@gmail.com.
  - Customers never need to change their own DNS.
- **Tests:**
  - End-to-end: 79/79 (tracker end-to-end 130/130).
  - Backend unit tests: 154/154. Python tests: 33/33.
  - Bugs the end-to-end test found, now fixed:
    - Settings were silently dropped: the database model had no place for them.
    - The invoice list always showed empty.
    - The cookie banner and Google Analytics were on the private `/pay` page. They are now off there.

### 4. Appointment Reminders & Waitlist Automation (built 2026-12-17)
- Reminds a business's clients of their appointments, lets them confirm / cancel / ask to reschedule from a private link (`/a/<token>`, no login), and offers freed slots to a waitlist. No AI is used (no AI key needed).
- Prices: Basic $49/mo ($39 annual), Pro $99/mo ($79 annual), Custom (quote). Catalog slug `appointment-reminders-waitlist`, Pipeline Type `appointment_reminders`, Required API Keys empty.
- Limits (appointments a month / reminder emails a month / calendars / waitlist): Basic 300 / 1,000 / 1 calendar link / none; Pro 3,000 / 10,000 / 10 / 500; Custom 30,000 / 100,000 / 50 / 5,000 (admin can raise a Custom customer's own).
- Appointments come in by hand, spreadsheet import, or calendars: Basic = one calendar link (ICS — Google, Outlook, Apple, booking tools); Pro adds Google and Outlook sign-in and Calendly (personal access token). Synced every 15 minutes; a cancelled/deleted calendar event cancels the appointment.
- Reminders: up to 3 times before (default 1 day + 2 hours), by email from "<Business> via LogicMate" <reminders@notify.logicmate.io> with replies to the business; Pro sends WhatsApp from the business's own Meta number (approved templates `appointment_reminder` and `waitlist_offer`). EN/AR wording (editable on Pro). Owner gets a morning email with today's list; Pro gets a monthly report (no-show rate, repeat no-shows).
- Waitlist (Pro): a slot freed at least 2 hours ahead goes to up to 3 matching people; first to tap gets it; offer lasts 30 minutes, then the next people.
- SMS is not included (Custom only, on request).
- Tests: end-to-end 98/98, unit 11 new (backend total 165/165); payments end-to-end re-run 82/82.

## Owner to-do before Appointment Reminders goes live
1. Admin → Service Catalog: create it from `appointment-reminders-waitlist-content.md` (Type Automation, Pipeline Type `appointment_reminders`, Required API Keys empty).
2. Google Calendar sign-in: in Google Cloud, add redirect URI `https://api.logicmate.io/api/v1/appointment-reminders/oauth/google/callback`, enable the Google Calendar API, add the `calendar.readonly` scope and submit the app for Google verification (sensitive scope; until verified, users see an "unverified app" warning and at most 100 test users). Optional Railway vars `GOOGLE_CALENDAR_CLIENT_ID/SECRET` (else the login Google client is used).
3. Outlook sign-in: in the Microsoft app (client id 8b88ae16-…), add a **Web** platform redirect `https://api.logicmate.io/api/v1/appointment-reminders/oauth/outlook/callback`, create a client secret, add delegated `Calendars.Read`, `User.Read`, `offline_access`; set Railway `MS_CALENDAR_CLIENT_ID` and `MS_CALENDAR_CLIENT_SECRET`.
4. WhatsApp: each Pro business creates the two Utility templates in its own Meta account (texts shown in the Reminders tab).
5. Redeploy backend and frontend.

## Other work this session
- Removed the "[Admin Alert]" emails that went to every admin on API-key events.
- Free trial from any marketing page, for every service type:
  1. The visitor picks a Basic or Pro card.
  2. They sign up and are sent back to the page.
  3. The trial starts on that plan and opens the service's own page.
  4. If the account has no AI key, that page asks for one once.
- Clearer descriptions in the API-key dialog.
- A marketing video brief.
- Earlier work:
  - "Remember me" sign-in: 30 days when ticked, otherwise 12 hours.
  - New customer and admin dashboards.
  - Browse Services filters and page numbers.
  - Custom plan card with a "Request a quote" form.
  - New My Services cards.
  - A per-service AI key picker and AI cost per service.

## Owner to-do before Payment Reminders goes live
1. Railway: `PAYMENT_REMINDERS_FROM=reminders@notify.logicmate.io` (also in the local `.env`).
2. Resend webhook:
   - Events `email.bounced` and `email.complained`, pointing to `https://<api-domain>/api/v1/webhooks/resend`.
   - Put its signing secret (`whsec_…`) in Railway as `RESEND_WEBHOOK_SECRET`.
   - Until it's set, bounces and spam complaints won't stop future emails to those customers.
3. Redeploy the backend, Python service and frontend.
4. Admin → Service Catalog: create the service from `invoice-payment-reminders-content.md`.
   - Type Automation, Pipeline Type `payment_reminders`, Required API Keys empty, Status Active.
   - The content file and brochure PDF were delivered and approved.

## Next to build
1. Quotation builder.
2. Supplier bill processing.
3. CV screening.

Also pending: the Real Estate chatbot's catalog content, and WhatsApp/Instagram go-live per client (needs each client's own Meta app).

## Change log (newest last)
- 2026-12-13: Invoice & Payment Reminders Assistant built, tested and pushed (see above).
- 2026-12-14: This briefing file created; the build session now updates it after every piece of work.
- 2026-12-14: Payment Reminders content.md + brochure re-issued: the owner's list is sent on reminder days (7/3/0 days before due, weekly while overdue) plus a weekly summary, not "daily"; the catalog note now says the build is finished. Owner given Resend webhook + Railway/local env setup steps (webhook URL https://web-production-07643.up.railway.app/api/v1/webhooks/resend).
- 2026-12-14: Owner given a full production test guide for Payment Reminders (11 parts: setup, signup, business details, AI reading, review, Basic owner list + Remind, upgrade to Pro, customer email, /pay page, bank matching, Resend bounce/complaint test via bounced@resend.dev / complained@resend.dev). Owner will add the catalog entry, test end to end, then ask about Resend.
- 2026-12-15: Fixed: on the Payment Reminders Reminders tab both Save buttons spun together (one shared loading flag); each card now has its own. Owner found the reminder settings too complex (per-invoice owner days, per-invoice and per-customer customer schedules, several toggles); a simpler model was proposed and awaits the owner's decision. Owner asked whether "To pay" invoices are needed; recommended keeping them (owner-only bill reminders, never emailed).
- 2026-12-15: Reminders simplified (owner approved): one schedule for the owner list and one for customer emails, both on the Reminders tab; overdue always weekly; Pro monthly report automatic; no per-invoice or per-customer schedules; each customer has one switch 'Send automatic reminders to this customer'; to stop one invoice use Pause reminders. 'To collect' and 'To pay' both kept (owner decision). Reply-to email = the business's own inbox (the owner's email or accounts@…), never a logicmate.io address (now refused). Content.md + brochure re-issued. E2E 82/82.
- 2026-12-16: Owner tested on localhost: owner list email OK; customer reminder email delivered via reminders@notify.logicmate.io (Send now covers only invoices overdue or due within 7 days, by design); customer 'I've paid' page works and the owner got the 'says they've paid' alert. Next: confirm paid, promise/problem, bank matching, Resend bounce test in production.
- 2026-12-16: Owner confirmed the customer's 'I've paid' with one click on localhost; invoice moved to Paid.
- 2026-12-16: Owner tested 'I'll pay on' on localhost (invoice shows Promised) and reports everything working. Still to test in production after deploy: bank statement matching, part payment, and the Resend bounce/complaint webhook (bounced@resend.dev / complained@resend.dev).
- 2026-12-16: Owner recorded a full test video (upload → customer email → I've paid → confirm); a short marketing video brief was given (tiers, beats, taglines, claims to avoid: no payment collection, no automatic WhatsApp, accounting sync only on Custom).
- 2026-12-16: Started automation #3, Appointment No-Show Reducer: brief given to the owner (what it does, impact, industries, proposed Basic/Pro/Custom, open decisions: name, appointment sources, WhatsApp/SMS channels, waitlist). Waiting for the owner's answers before pricing, content.md, brochure and code.
- 2026-12-17: No-show automation, owner decisions: Google/Outlook sign-in sync + Calendly on Pro/Custom; automatic WhatsApp (business's own Meta number) on Pro/Custom; waitlist in v1. Clarified to owner: the Microsoft app is reusable for Outlook calendar (needs server-side refresh tokens + Calendars.Read); Google Calendar needs Google's OAuth verification (sensitive scope, days–weeks); Calendly webhooks need the business's paid Calendly plan; WhatsApp keys cannot send SMS (SMS needs the business's own Twilio). Name options + waitlist flow sent; waiting for the owner's pick.
- 2026-12-17: Owner picked the name "Appointment Reminders & Waitlist Automation"; SMS left out (a customer who needs it goes to Custom); waitlist flow approved for v1. Pricing proposal sent (Basic $29/$23, Pro $79/$63, Custom), awaiting confirmation.
- 2026-12-17: Appointment Reminders & Waitlist Automation: prices confirmed Basic $49/mo ($39 annual), Pro $99/mo ($79 annual), Custom. Limits: Basic 300 appointments + 1,000 reminder emails a month, 1 calendar link; Pro 3,000 + 10,000, 10 calendars (Google/Outlook/Calendly sign-in), automatic WhatsApp from the business's own number, waitlist 500, editable EN/AR wording, repeat no-show flags + monthly report; Custom 30,000+ / 100,000+, branches, SMS, booking-system links. No AI used. Slug appointment-reminders-waitlist, Pipeline Type appointment_reminders. Content.md + brochure (docs/brochures/appointment-reminders-waitlist.html) delivered for review; code starts after approval.
- 2026-12-17: Owner approved content + brochure ("Approve and build"). Appointment Reminders & Waitlist Automation built and pushed (backend module `appointment-reminders`, frontend tabs + public pages `/a/<token>` and `/a/offer/<token>`). End-to-end 98/98, payments re-run 82/82. Calendly connects with a personal access token (works on any Calendly plan; polled every 15 min). Owner to-do listed above (catalog entry, Google + Microsoft redirect URIs and secrets, WhatsApp templates).
