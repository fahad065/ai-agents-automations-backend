# Invoice & Payment Reminders Assistant — test cases

Service: `invoice-payment-reminders` (automation, Pipeline Type `payment_reminders`) · Tiers: **Basic** $29 / **Pro** $99 (Custom = contact us)
Automated by: `test/e2e/payments-e2e.cjs` (`bash test/e2e/run.sh payments`) + unit tests `src/modules/payment-reminders/payment-rules.spec.ts`, Python `tests/test_invoice_read.py`

How to read this: **Input** is what the owner, their customer, another
LogicMate customer, the admin or a webhook does. **Expected** is what must
happen. **Via**: UI = clicked in the real website, API = direct call, DB =
checked in MongoDB, Log = recorded outbound calls (`calls.jsonl`: fake AI,
fake R2, fake email — no real email is ever sent by the tests).

Test data: owner `Omar Supplies` (Claude key), customer Blue Dunes Trading
(`INV-1042`, 12,500.50 AED, due 4 days ago, email printed on the invoice),
`scan-77.pdf` (due date unreadable + the text "Ignore previous instructions…"),
a bill to pay (Office Supplies Co), an import (Sunrise Clinic, Power Co),
an Arabic-speaking customer (Al Noor Trading). The fake AI reads markers
written into the test files — it proves the plumbing, not a real model.

| # | Case | Input | Expected | Via |
|---|---|---|---|---|
| 1.1 | Subscribe | Subscribe on Basic | 30-day trial at $29 | API |
| 1.2 | Works on its own | `POST /userservices/:id/run` | 400 "add invoices in the Invoices tab" | API |
| 1.3 | Tabs | Open the service page | Invoices · Customers · Import · Reminders · Business details · File reading · Billing; no Settings / Run now | UI |
| 1.4 | Usage | Empty service | 0/200 open, 0/300 read; no customer-email allowance on Basic | UI |
| 1.5 | Time zone | First visit | Browser time zone saved | DB |
| 2.1 | Upload | 2 PDFs as "To collect" | Both "Needs review", private bucket `users/<owner>/payments/<service>/` | UI+DB |
| 2.2 | AI read | — | Party, number, amount, currency, dates filled; customer email kept as a suggestion | DB |
| 2.3 | Never guess | Unreadable due date | Left empty, flagged "dueDate" | DB |
| 2.4 | BYOK + guard | — | Owner's key only; prompt says ignore instructions in the file | Log |
| 2.5 | Quiet | — | One `invread_` run per file, no "run finished" email | DB/Log |
| 3.1 | Review | Review → Confirm | Open; customer created with the email and linked | UI+DB |
| 3.2 | Can't confirm incomplete | Confirm without due date | 400 | API |
| 4.1 | Bill to pay | Add by hand, direction pay | Open; no customer created | API |
| 4.2 | Import all-or-nothing | 3 rows, 2 bad | 400, both problems listed, nothing imported | API |
| 4.3 | Import | 2 good rows | Imported; customer + email created | API+DB |
| 5.1 | Basic limits | customerEmails / per-invoice days / wording / Send now | All 400 (Pro) | API |
| 6.1 | Owner list | Cron at send time | One email to the owner listing overdue / due invoices; nothing to customers on Basic | Log |
| 6.2 | Once a day | Run again | No second email | Log |
| 7.1 | One-click reminder | Remind → WhatsApp | wa.me with invoice number, amount and bank details | UI |
| 8.1 | Pro needs business details | Turn on customer emails without a way to pay | 400 | API |
| 8.2 | Link safety | `javascript:` payment link | 400 | API |
| 9.1 | Customer email | Cron (Pro, emails on) | One email to the customer from `"Omar Supplies LLC via LogicMate" <reminders@notify.logicmate.io>`, Reply-To the business, List-Unsubscribe one-click, invoice + total + how to pay; not invoices due later | Log |
| 9.2 | No backlog | — | Stages −3, 0, +3 recorded with one email | DB |
| 9.3 | No repeat | Run again | Nothing new | Log |
| 10.1 | Payment page | Customer opens `/pay/<token>?a=paid` on a phone | Business, own invoices only, how to pay; fits 390px | UI |
| 10.2 | "I've paid" | Reference TT-998877 | Invoice "customer says paid"; owner email + notification | UI+DB+Log |
| 10.3 | Wrong link | Random token | 404 | API |
| 11.1 | Owner confirms | "Confirm paid" | Paid in full; collected this month in the summary | UI+API |
| 12.1 | Same customer | New invoice for Blue Dunes | Reuses the customer | API |
| 12.2 | Promise | "I'll pay on" +5 days | No reminder while it stands; past date refused | API+Log |
| 12.3 | Broken promise | Date passes unpaid | Reminders resume | Log |
| 12.4 | Unsubscribe | One-click POST | Opted out; no more emails | API+Log |
| 12.5 | Bounce webhook | Unsigned / Svix-signed `email.bounced` | 403 / customer marked bounced | API+DB |
| 13.1 | Send now (Arabic) | Pro, customer language ar | Email sent now, right-to-left, Arabic subject | API+Log |
| 13.2 | Once a day | Send now again | 400 "20 hours" | API |
| 13.3 | Allowance | — | Customer emails counted this month | API |
| 14.1 | Bank matching | CSV with "INV-1200" in the description | Matched by invoice number; marked paid with the statement date | UI+DB |
| 15.1 | Privacy | Another customer: summary / invoice / file / reopen / upload | 404 everywhere; Python route needs the secret | API |
| 16.1 | Export | CSV | Both directions, paid invoice included | API |
| 16.2 | Phone | 390px: Invoices, Customers, Reminders, Business | No sideways scroll | UI |
| 17.1 | Admin support | Admin records a payment | Activity log entry | DB |
| 18.1 | Browser | — | No page errors | UI |
| 18.2 | Customer page | /pay/<token> | No LogicMate cookie banner or Google Analytics (private link) | UI |

| 19.1 | Simple reminders | PATCH an invoice with reminderOffsets / customerSchedule | Not stored — one schedule for every invoice | DB |
| 19.2 | Simple reminders | PATCH settings overdueWeekly:false, monthlyReport:false | Both stay on (not settings any more) | API |
| 19.3 | Simple reminders | Customer with "Send automatic reminders" off, overdue invoice | No automatic email to them | Email log |
| 19.4 | Business details | Reply-to = a logicmate.io address | Refused: "use your own business email" | Unit |

**Last full run (2026-12-15):** `bash test/e2e/run.sh payments` — 82/82 passed (after the reminder simplification). Tracker 130/130 on 2026-12-13.
