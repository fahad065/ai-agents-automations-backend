# Appointment Reminders & Waitlist Automation — test cases

Service: `appointment-reminders-waitlist` (automation, Pipeline Type `appointment_reminders`) · Tiers: **Basic** $49 / **Pro** $99 (Custom = contact us)
Automated by: `test/e2e/appointments-e2e.cjs` (`bash test/e2e/run.sh appointments`, 98 checks) + unit tests `src/modules/appointment-reminders/appointment-rules.spec.ts`. No AI is used, so there is no Python job.

How to read this: each row is one check the e2e makes against the real
backend + frontend + MongoDB. Faked by `fake-net.cjs`: Resend (emails are
recorded, none sent), Meta WhatsApp, the calendar-link host
(`calendar.e2e.test`, `fixtures/appt-calendar.ics`), Google, Microsoft and
Calendly APIs. Other customers' checks (Privacy) are made with a second
customer's login and must answer 404.

Test data: business "Glow Clinic" (Dubai, Basic then Pro), clients added by
hand, by spreadsheet (4:30 PM → 16:30) and from a calendar link (one timed
entry with a phone in its notes, one weekly recurring entry, one cancelled
and one all-day entry), waitlist Nadia (email), Yousef (WhatsApp) and one
person whose days don't match.

| # | Area | Expected |
|---|---|---|
| 1 | Subscribe | 30-day trial on Basic at $49 |
| 2 | Subscribe | "Run now" refused |
| 3 | Service page | Appointments / Clients / Waitlist / Calendars / Import / Reminders / Business details / Billing tabs |
| 4 | Service page | no File reading tab, no Settings, no Run now |
| 5 | Service page | usage shows Basic limits (300 appointments, 1,000 emails) |
| 6 | Service page | first visit sets the browser time zone |
| 7 | Service page | Overview has no AI key card and no AI cost (nothing uses AI) |
| 8 | Business details | a logicmate.io reply-to is refused |
| 9 | Business details | saved from the Business details tab |
| 10 | Add by hand | stored at 16:00 Dubai = 12:00 UTC |
| 11 | Add by hand | client created with email and phone |
| 12 | Add by hand | listed as Not confirmed |
| 13 | Import | a bad row: nothing imported, problem listed |
| 14 | Import | 2 rows imported; 4:30 PM read as 16:30 |
| 15 | Calendar link (Basic) | Google / Outlook / Calendly sign-in are Pro on Basic |
| 16 | Calendar link (Basic) | timed entry imported, phone read from its notes |
| 17 | Calendar link (Basic) | recurring entry expanded (3 weekly), guest name + email used |
| 18 | Calendar link (Basic) | cancelled and all-day entries skipped |
| 19 | Calendar link (Basic) | calendar link stored encrypted |
| 20 | Calendar link (Basic) | a second calendar is refused on Basic |
| 21 | Calendar link (Basic) | private-address calendar links refused |
| 22 | Calendar link (Basic) | Google sign-in refused on Basic |
| 23 | Calendar link (Basic) | cancelled by the calendar |
| 24 | Calendar link (Basic) | "Check now" at most once a minute |
| 25 | Reminders (email) | added |
| 26 | Reminders (email) | reminder email sent to the client |
| 27 | Reminders (email) | from "Glow Clinic via LogicMate" <reminders@notify.logicmate.io>, replies to the business |
| 28 | Reminders (email) | one-click unsubscribe header |
| 29 | Reminders (email) | says when, the service and the address |
| 30 | Reminders (email) | no WhatsApp on Basic |
| 31 | Reminders (email) | stage recorded (day before) |
| 32 | Reminders (email) | not sent twice |
| 33 | Client page | page shows the business, time and service |
| 34 | Client page | nothing changes until the client taps (mail scanners) |
| 35 | Client page | confirmed |
| 36 | Client page | fits a phone (390px) |
| 37 | Client page | cancelled by the client, message kept |
| 38 | Client page | owner alerted by email + notification |
| 39 | Client page | no waitlist offer on Basic |
| 40 | Client page | a wrong link shows nothing |
| 41 | Morning email | morning email with today's appointments |
| 42 | Morning email | once a day |
| 43 | Attendance | a past appointment can be recorded |
| 44 | Attendance | marked no-show from the list; client's count goes up |
| 45 | Attendance | monthly report counts it |
| 46 | Attendance | can't mark a future appointment as a no-show |
| 47 | Unsubscribe | client marked unsubscribed |
| 48 | Unsubscribe | no reminder to them |
| 49 | Plan rules (Basic) | no wording edits |
| 50 | Plan rules (Basic) | no WhatsApp |
| 51 | Plan rules (Basic) | no waitlist |
| 52 | WhatsApp (Pro) | can't switch on without a token |
| 53 | WhatsApp (Pro) | connected |
| 54 | WhatsApp (Pro) | token stored encrypted |
| 55 | WhatsApp (Pro) | approved template "appointment_reminder" to the client's number |
| 56 | WhatsApp (Pro) | template carries name, business, time, service and the private link |
| 57 | WhatsApp (Pro) | sent with the business's own token |
| 58 | WhatsApp (Pro) | no email when WhatsApp went out |
| 59 | WhatsApp (Pro) | recorded as WhatsApp |
| 60 | WhatsApp (Pro) | Pro can edit the wording |
| 61 | Waitlist (Pro) | 3 people waiting |
| 62 | Waitlist (Pro) | offer made to the 2 matching people only |
| 63 | Waitlist (Pro) | Nadia offered by email |
| 64 | Waitlist (Pro) | Yousef offered by WhatsApp (template waitlist_offer) |
| 65 | Waitlist (Pro) | Nadia takes it: "It's yours" |
| 66 | Waitlist (Pro) | Yousef is told it's gone |
| 67 | Waitlist (Pro) | a second take can't book it |
| 68 | Waitlist (Pro) | one new confirmed appointment for Nadia at the freed time |
| 69 | Waitlist (Pro) | Nadia leaves the waitlist (booked) |
| 70 | Waitlist (Pro) | owner told who's coming |
| 71 | Waitlist (Pro) | Recent offers shows "Taken" |
| 72 | Google & Outlook (Pro) | Google sign-in asks only to read calendars, offline |
| 73 | Google & Outlook (Pro) | a forged sign-in state is ignored |
| 74 | Google & Outlook (Pro) | callback returns to the Calendars tab to pick |
| 75 | Google & Outlook (Pro) | lists the account's calendars |
| 76 | Google & Outlook (Pro) | event read: guest name and email, timed only |
| 77 | Google & Outlook (Pro) | refresh token stored encrypted, calendar id kept |
| 78 | Google & Outlook (Pro) | Microsoft sign-in asks only Calendars.Read (+ offline) |
| 79 | Google & Outlook (Pro) | callback ok |
| 80 | Google & Outlook (Pro) | lists Outlook calendars |
| 81 | Google & Outlook (Pro) | Outlook event read in UTC |
| 82 | Google & Outlook (Pro) | a wrong Calendly token is refused |
| 83 | Google & Outlook (Pro) | Calendly connected |
| 84 | Google & Outlook (Pro) | Calendly booking read with phone and event name |
| 85 | Privacy | summary 404 |
| 86 | Privacy | appointments 404 |
| 87 | Privacy | change 404 |
| 88 | Privacy | calendars 404 |
| 89 | Privacy | no tokens or links in the owner's own summary |
| 90 | Privacy | admin support action written to the activity log |
| 91 | Export & mobile | CSV has appointments with status |
| 92 | Export & mobile | appointments tab fits a phone |
| 93 | Export & mobile | clients tab fits a phone |
| 94 | Export & mobile | waitlist tab fits a phone |
| 95 | Export & mobile | calendars tab fits a phone |
| 96 | Export & mobile | reminders tab fits a phone |
| 97 | Export & mobile | business tab fits a phone |
| 98 | Browser | no page errors |

## Not covered by the e2e (check by hand once before launch)
- Real Google / Microsoft sign-in against the live apps (redirect URIs, consent screen, Google verification of `calendar.readonly`).
- Real WhatsApp templates `appointment_reminder` and `waitlist_offer` approved in the business's Meta account (Utility, 5 body variables: client, business, time, service, link).
- A real Calendly personal access token.
- Arabic reminder email / client page read by an Arabic speaker.
