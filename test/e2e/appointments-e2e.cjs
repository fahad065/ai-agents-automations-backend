// End-to-end: the Appointment Reminders & Waitlist Automation, against the
// REAL backend + frontend + MongoDB. Faked (fake-net.cjs): Resend (emails are
// recorded, none sent), Meta WhatsApp, the calendar link host, Google,
// Microsoft and Calendly APIs. Cases: docs/test-cases/appointment-reminders.md
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FE = 'http://localhost:3410';
const API = 'http://localhost:4000/api/v1';
const E = __dirname;
const SHOTS = path.join(E, 'shots');
const FIX = path.join(E, 'fixtures');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(FIX, { recursive: true });
const CRON_SECRET = 'e2e-cron-secret';
const stamp = Date.now();
const OWNER = { name: 'Glow Owner', email: `owner.${stamp}@glow.test`, password: 'Owner@12345' };
const ADMIN = { name: 'Admin Tester', email: `admin.${stamp}@logicmate.test`, password: 'Admin@12345' };
const OTHER = { name: 'Other Customer', email: `other.${stamp}@glow.test`, password: 'Other@12345' };
const SARA = `sara.${stamp}@client.test`;
const LINA = `lina.${stamp}@client.test`;
const NADIA = `nadia.${stamp}@client.test`;
const REPLY = `bookings.${stamp}@glowclinic.test`;

const results = [];
let section = '';
const ok = (name, cond, extra = '') => { results.push(`${cond ? 'PASS' : 'FAIL'} [${section}] ${name}${extra ? ' — ' + extra : ''}`); return cond; };
const mongo = (js) => execFileSync('docker', ['exec', 'lm-mongo', 'mongosh', '--quiet', '--eval', 'db=db.getSiblingDB("lm_e2e");' + js]).toString().trim();
const q = (coll, filter = '{}') => JSON.parse(mongo(`JSON.stringify(db.${coll}.find(${filter}).toArray())`));
const calls = () => { try { return fs.readFileSync(path.join(E, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const emails = () => calls().filter((c) => c.kind === 'email');
const metas = () => calls().filter((c) => c.kind === 'meta');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Dubai is UTC+4 all year: local date/time of an instant.
const dubai = (ms) => { const d = new Date(Math.floor(ms / 60000) * 60000 + 4 * 3600e3); return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) }; };
const icsStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
async function api(token, method, p, body, headers = {}) {
  const res = await fetch(API + p, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data: data?.data !== undefined && !Array.isArray(data?.data) && data?.success !== undefined ? data.data : data, location: res.headers.get('location') };
}
async function step(name, fn, page) {
  try { await fn(); } catch (e) {
    ok(name + ' (step crashed)', false, e.message.split('\n')[0]);
    if (page) await page.screenshot({ path: path.join(SHOTS, `appt-crash-${name.replace(/\W+/g, '_')}.png`) }).catch(() => {});
  }
}
async function login(page, who) {
  await page.goto(`${FE}/auth/login`, { waitUntil: 'networkidle' });
  await page.locator('input[type=email]').fill(who.email);
  await page.locator('input[type=password]').fill(who.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/dashboard/, { timeout: 20000 });
}
async function waitFor(fn, ms = 20000) { for (let t = 0; t < ms; t += 500) { const v = await fn(); if (v) return v; await sleep(500); } return null; }

(async () => {
  for (const u of [OWNER, ADMIN, OTHER]) await api(null, 'POST', '/auth/register', u);
  mongo(`db.users.updateMany({email:{$in:["${OWNER.email}","${ADMIN.email}","${OTHER.email}"]}},{$set:{"auth.isEmailVerified":true}})`);
  mongo(`db.users.updateOne({email:"${ADMIN.email}"},{$set:{role:"admin"}})`);
  const tok = async (u) => (await api(null, 'POST', '/auth/login', { email: u.email, password: u.password })).data.accessToken;
  const adminTok = await tok(ADMIN), ownerTok = await tok(OWNER), otherTok = await tok(OTHER);

  const created = await api(adminTok, 'POST', '/services', {
    name: 'Appointment Reminders & Waitlist Automation', slug: 'appointment-reminders-waitlist', type: 'automation', status: 'active', nicheSlug: 'business_operations',
    content: { tagline: 'Fewer no-shows', description: 'Appointment reminders.' }, display: { icon: '📅', color: '#6366f1' },
    pipeline: { pipelineType: 'appointment_reminders', pipelineCategory: 'standalone', requiredApiKeys: [] },
    pricing: { monthly: 49, annual: 39, features: ['300 appointments a month'], tiers: [
      { key: 'basic', monthly: 49, annual: 39, features: ['300 appointments a month'] }, { key: 'pro', monthly: 99, annual: 79, features: ['3,000 appointments a month'] },
    ], hasCustomPlan: true },
  });
  if (created.status !== 201) console.log('could not create the service', created.status, JSON.stringify(created.data));
  const svcId = mongo('db.services.findOne({slug:"appointment-reminders-waitlist"})._id.toString()');

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, timezoneId: 'Asia/Dubai' });
  await ctx.route('https://wa.me/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'whatsapp' }));
  await ctx.addInitScript(() => localStorage.setItem('lm_cookie_consent', JSON.stringify({ analytics: false, version: 1, decidedAt: 'x' })));
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  let id;
  const P = (p) => `/appointment-reminders/${id}${p}`;
  const appts = (filter = '') => q('appointments', `{userserviceId:ObjectId("${id}")${filter ? ',' + filter : ''}}`);
  const runCron = () => api(adminTok, 'POST', '/userservices/cron/trigger', { secret: CRON_SECRET, job: 'appointment-reminders' });
  const goTab = (t) => page.goto(`${FE}/dashboard/modules/${id}?tab=${t}`, { waitUntil: 'networkidle' });
  const tomorrow = dubai(Date.now() + 864e5).date;

  section = 'Subscribe';
  await step('subscribe on Basic', async () => {
    const r = await api(ownerTok, 'POST', '/userservices/subscribe', { moduleId: svcId, tier: 'basic' });
    const s = r.data?.data || r.data;
    id = String(s._id || '');
    ok('30-day trial on Basic at $49', r.status === 201 && s.plan?.tier === 'basic' && s.plan?.monthlyFee === 49, `${r.status} ${s.plan?.monthlyFee}`);
    const run = await api(ownerTok, 'POST', `/userservices/${id}/run`);
    ok('"Run now" refused — it works on its own', run.status === 400 && /Appointments tab/.test(JSON.stringify(run.data)));
  });

  section = 'Service page';
  await step('tabs, no AI, time zone', async () => {
    await login(page, OWNER);
    await goTab('appointments');
    const tabs = ['appointments', 'clients', 'waitlist', 'calendars', 'import', 'reminders', 'business', 'billing'];
    ok('Appointments / Clients / Waitlist / Calendars / Import / Reminders / Business details / Billing tabs', (await Promise.all(tabs.map((t) => page.getByTestId(`tab-${t}`).isVisible()))).every(Boolean));
    ok('no File reading tab, no Settings, no Run now', (await page.getByTestId('tab-runs').count()) === 0 && (await page.getByTestId('tab-settings').count()) === 0);
    await page.getByTestId('appt-empty').waitFor({ timeout: 10000 });
    ok('usage shows Basic limits (300 appointments, 1,000 emails)', /0\s*\/\s*300[\s\S]*0\s*\/\s*1,000/.test(await page.getByTestId('appt-usage').innerText()));
    const tz = await waitFor(() => mongo(`db.userservices.findOne({_id:ObjectId("${id}")}).config.appointments?.timezone`) === 'Asia/Dubai' || null, 8000);
    ok('first visit sets the browser time zone', !!tz);
    await goTab('overview');
    const ov = await page.locator('main').last().innerText();
    ok('Overview has no AI key card and no AI cost (nothing uses AI)', !/AI key/.test(ov) && !/AI cost/.test(ov));
  }, page);

  section = 'Business details';
  await step('business details; own reply-to only', async () => {
    const bad = await api(ownerTok, 'PATCH', P('/business'), { replyToEmail: 'reminders@notify.logicmate.io' });
    ok('a logicmate.io reply-to is refused', bad.status === 400 && /own business email/.test(JSON.stringify(bad.data)));
    await goTab('business');
    await page.getByTestId('appt-b-name').fill('Glow Clinic');
    await page.getByTestId('appt-b-reply').fill(REPLY);
    await page.getByTestId('appt-business-save').click();
    const b = await waitFor(() => { const x = JSON.parse(mongo(`JSON.stringify(db.userservices.findOne({_id:ObjectId("${id}")}).config.appointments.business||{})`)); return x.businessName === 'Glow Clinic' ? x : null; }, 6000);
    ok('saved from the Business details tab', b?.replyToEmail === REPLY);
    await api(ownerTok, 'PATCH', P('/business'), { address: 'Jumeirah 1, Dubai', phone: '+971 4 123 4567' });
  }, page);

  section = 'Add by hand';
  await step('add an appointment in the dialog', async () => {
    await goTab('appointments');
    await page.getByTestId('appt-add').click();
    const dlg = page.getByRole('dialog').filter({ hasText: 'Add an appointment' });
    await dlg.getByTestId('appt-f-client').fill('Sara Ahmed');
    await dlg.getByTestId('appt-f-email').fill(SARA);
    await dlg.getByTestId('appt-f-phone').fill('+971 50 111 2222');
    await dlg.getByTestId('appt-f-service').fill('Haircut');
    await dlg.getByTestId('appt-f-date').fill(tomorrow);
    await dlg.getByTestId('appt-f-time').fill('16:00');
    await dlg.getByTestId('appt-f-save').click();
    await dlg.waitFor({ state: 'hidden' });
    const a = appts('clientName:"Sara Ahmed"')[0];
    ok('stored at 16:00 Dubai = 12:00 UTC', a && a.startAt.startsWith(`${tomorrow}T12:00:00`), a?.startAt);
    const c = q('apptclients', `{userserviceId:ObjectId("${id}"),name:"Sara Ahmed"}`)[0];
    ok('client created with email and phone', c?.email === SARA && c?.phone === '+971501112222');
    ok('listed as Not confirmed', /Sara Ahmed[\s\S]*Not confirmed/.test(await page.getByTestId('appt-row').first().innerText()));
  }, page);

  section = 'Import';
  await step('spreadsheet import: all or nothing', async () => {
    await goTab('import');
    const d1 = tomorrow.split('-').reverse().join('/');
    const bad = `Client,Email,Phone,Service,Date,Time\nRania,rania.${stamp}@client.test,,Colour,${d1},11:00\nNo Time,x@y.test,,Cut,${d1},\n`;
    await page.getByTestId('appt-import-input').setInputFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from(bad) });
    await page.getByTestId('appt-import-go').click();
    await page.getByTestId('appt-import-problems').waitFor({ timeout: 8000 });
    ok('a bad row: nothing imported, problem listed', appts('source:"import"').length === 0 && /Row 2/.test(await page.getByTestId('appt-import-problems').innerText()));
    const good = `Client,Email,Phone,Service,Date,Time\nRania,rania.${stamp}@client.test,,Colour,${d1},11:00\nMona,,+971 50 999 0000,Nails,${d1},4:30 PM\n`;
    await page.getByTestId('appt-import-input').setInputFiles({ name: 'good.csv', mimeType: 'text/csv', buffer: Buffer.from(good) });
    await page.getByTestId('appt-import-go').click();
    const rows = await waitFor(() => { const r = appts('source:"import"'); return r.length === 2 ? r : null; }, 8000) || [];
    ok('2 rows imported; 4:30 PM read as 16:30', rows.length === 2 && rows.some((r) => r.clientName === 'Mona' && r.startAt.startsWith(`${tomorrow}T12:30:00`)));
  }, page);

  section = 'Calendar link (Basic)';
  const omarStart = Date.parse(`${dubai(Date.now() + 2 * 864e5).date}T07:00:00Z`); // 11:00 Dubai
  const writeIcs = (withOmar) => fs.writeFileSync(path.join(FIX, 'appt-calendar.ics'), [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    ...(withOmar ? ['BEGIN:VEVENT', 'UID:omar@e2e', `DTSTART:${icsStamp(omarStart)}`, `DTEND:${icsStamp(omarStart + 1800e3)}`, 'SUMMARY:Omar Khalid', 'DESCRIPTION:Phone: +971 50 333 4444', 'END:VEVENT'] : []),
    'BEGIN:VEVENT', 'UID:gone@e2e', `DTSTART:${icsStamp(omarStart + 7200e3)}`, `DTEND:${icsStamp(omarStart + 9000e3)}`, 'SUMMARY:Cancelled booking', 'STATUS:CANCELLED', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:weekly@e2e', `DTSTART;TZID=Asia/Dubai:${tomorrow.replace(/-/g, '')}T090000`, `DTEND;TZID=Asia/Dubai:${tomorrow.replace(/-/g, '')}T093000`,
    'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Weekly check-in', `ATTENDEE;CN=Huda Saleh:mailto:huda.${stamp}@client.test`, 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:allday@e2e', `DTSTART;VALUE=DATE:${tomorrow.replace(/-/g, '')}`, 'SUMMARY:Public holiday', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'));
  await step('link a calendar; entries become appointments', async () => {
    writeIcs(true);
    await goTab('calendars');
    ok('Google / Outlook / Calendly sign-in are Pro on Basic', await page.getByTestId('cal-google').isDisabled() && await page.getByTestId('cal-calendly').isDisabled());
    await page.getByTestId('cal-add-ics').click();
    const dlg = page.getByRole('dialog').filter({ hasText: 'Add a calendar link' });
    await dlg.getByTestId('cal-f-url').fill('webcal://calendar.e2e.test/clinic.ics');
    await dlg.getByTestId('cal-f-label').fill('Front desk');
    await dlg.getByTestId('cal-f-save').click();
    await dlg.waitFor({ state: 'hidden', timeout: 15000 });
    const cal = await waitFor(() => { const r = appts('source:"calendar"'); return r.length >= 4 ? r : null; }, 15000) || appts('source:"calendar"');
    const omar = cal.find((a) => a.clientName === 'Omar Khalid');
    ok('timed entry imported, phone read from its notes', !!omar && new Date(omar.startAt).getTime() === omarStart && q('apptclients', `{_id:ObjectId("${omar?.clientId}")}`)[0]?.phone === '+971503334444');
    ok('recurring entry expanded (3 weekly), guest name + email used', cal.filter((a) => a.clientName === 'Huda Saleh').length === 3 && !!q('apptclients', `{userserviceId:ObjectId("${id}"),name:"Huda Saleh"}`)[0]?.email);
    ok('cancelled and all-day entries skipped', !cal.some((a) => /Cancelled booking|Public holiday/.test(a.clientName)));
    const stored = mongo(`db.userservices.findOne({_id:ObjectId("${id}")}).config.appointments.calendars[0].url`);
    ok('calendar link stored encrypted', !!stored && !stored.includes('calendar.e2e.test'));
    const second = await api(ownerTok, 'POST', P('/calendars/ics'), { url: 'https://calendar.e2e.test/second.ics' });
    ok('a second calendar is refused on Basic', second.status === 400 && /Basic includes 1/.test(JSON.stringify(second.data)));
    const priv = await api(ownerTok, 'PATCH', P('/settings'), {});
    const ssrf = await api(ownerTok, 'POST', P('/calendars/ics'), { url: 'https://127.0.0.1/x.ics' });
    ok('private-address calendar links refused', ssrf.status === 400 && priv.status === 200);
    const google = await api(ownerTok, 'POST', P('/calendars/connect/google'));
    ok('Google sign-in refused on Basic', google.status === 400);
  }, page);
  await step('an entry deleted from the calendar cancels the appointment', async () => {
    writeIcs(false);
    const r = await api(ownerTok, 'POST', P('/calendars/sync'));
    const omar = appts('clientName:"Omar Khalid"')[0];
    ok('cancelled by the calendar', r.status === 201 && omar?.status === 'cancelled' && omar?.cancelledBy === 'calendar', `${r.status} ${omar?.status}`);
    const again = await api(ownerTok, 'POST', P('/calendars/sync'));
    ok('"Check now" at most once a minute', again.status === 400);
  });

  section = 'Reminders (email)';
  let linaAppt;
  await step('the reminder goes out once, by email', async () => {
    const at = dubai(Date.now() + (23 * 60 + 50) * 60000);
    const r = await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Lina Haddad', email: LINA, phone: '+971 50 222 3333', service: 'Facial', date: at.date, time: at.time });
    linaAppt = r.data;
    ok('added', r.status === 201, `${r.status}`);
    const before = emails().length;
    await runCron();
    const m = await waitFor(() => emails().slice(before).find((x) => JSON.stringify(x.to).includes(LINA)), 10000);
    ok('reminder email sent to the client', !!m);
    ok('from "Glow Clinic via LogicMate" <reminders@notify.logicmate.io>, replies to the business', m?.from === '"Glow Clinic via LogicMate" <reminders@notify.logicmate.io>' && m?.reply_to === REPLY, `${m?.from} ${m?.reply_to}`);
    ok('one-click unsubscribe header', /\/appt\/[A-Za-z0-9_-]+\/unsubscribe/.test(m?.headers?.['List-Unsubscribe'] || ''));
    ok('says when, the service and the address — and has Confirm / can\'t come links', /Facial/.test(m?.text || '') && /Jumeirah/.test(m?.text || '') && /\/a\/[A-Za-z0-9_-]+\?do=confirm/.test(m?.text || ''));
    ok('no WhatsApp on Basic', !metas().length);
    const a = appts(`_id:ObjectId("${linaAppt._id}")`)[0];
    ok('stage recorded (day before)', a.remindersSent.includes('r:1440') && a.lastChannel === 'email');
    const n = emails().length;
    await runCron(); await sleep(1500);
    ok('not sent twice', !emails().slice(n).some((x) => JSON.stringify(x.to).includes(LINA)));
  });

  section = 'Client page';
  const cctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await step('client confirms in one tap', async () => {
    const m = emails().find((x) => JSON.stringify(x.to).includes(LINA));
    const link = (m.text.match(/http\S+\/a\/[A-Za-z0-9_-]+\?do=confirm/) || [])[0];
    const cp = await cctx.newPage();
    await cp.goto(link, { waitUntil: 'networkidle' });
    const text = await cp.locator('body').innerText();
    ok('page shows the business, time and service — no cookie banner', /Glow Clinic/.test(text) && /Facial/.test(text) && !/cookies/i.test(text));
    ok('nothing changes until the client taps (mail scanners)', appts(`_id:ObjectId("${linaAppt._id}")`)[0].status === 'scheduled');
    await cp.getByTestId('appt-page-confirm').click();
    await cp.getByTestId('appt-page-state').waitFor({ timeout: 8000 });
    ok('confirmed', appts(`_id:ObjectId("${linaAppt._id}")`)[0].status === 'confirmed');
    const o = await cp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    ok('fits a phone (390px)', o <= 0, `${o}px`);
    await cp.screenshot({ path: path.join(SHOTS, 'appt-client-page.png') });
    await cp.close();
  });
  await step('client can\'t come: owner told, slot freed (no waitlist on Basic)', async () => {
    const sara = appts('clientName:"Sara Ahmed"')[0];
    const before = emails().length;
    const cp = await cctx.newPage();
    await cp.goto(`${FE}/a/${sara.token}?do=cancel`, { waitUntil: 'networkidle' });
    await cp.getByTestId('appt-page-message').fill('Sorry, I am travelling');
    await cp.getByTestId('appt-page-send').click();
    await cp.getByTestId('appt-page-state').waitFor({ timeout: 8000 });
    await cp.close();
    const s2 = appts('clientName:"Sara Ahmed"')[0];
    ok('cancelled by the client, message kept', s2.status === 'cancelled' && s2.cancelledBy === 'client' && /travelling/.test(s2.clientMessage));
    const alert = await waitFor(() => emails().slice(before).find((x) => JSON.stringify(x.to).includes(OWNER.email) && /can't come/.test(x.subject)), 8000);
    const owner = mongo(`db.users.findOne({email:"${OWNER.email}"})._id.toString()`);
    ok('owner alerted by email + notification', !!alert && q('notifications', `{userId:ObjectId("${owner}"),"metadata.kind":"appointment_alert"}`).length >= 1);
    ok('no waitlist offer on Basic', q('slotoffers', `{userserviceId:ObjectId("${id}")}`).length === 0);
    const bogus = await api(null, 'GET', '/appt/not-a-real-token-xxxxxxxxxxxxxxxxxx');
    ok('a wrong link shows nothing', bogus.status === 404);
  });

  section = 'Morning email';
  await step('owner gets today\'s appointments', async () => {
    const today = dubai(Date.now()).date;
    await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Walk-in Ali', email: `ali.${stamp}@client.test`, service: 'Check-up', date: today, time: '23:59' });
    await api(ownerTok, 'PATCH', P('/settings'), { morningHour: 0, morningMinute: 0 });
    mongo(`db.userservices.updateOne({_id:ObjectId("${id}")},{$unset:{"config.appointments.lastMorningDate":1}})`);
    const before = emails().length;
    await runCron();
    const m = await waitFor(() => emails().slice(before).find((x) => JSON.stringify(x.to).includes(OWNER.email) && /today/.test(x.subject)), 8000);
    ok('morning email with today\'s appointments', !!m && /Walk-in Ali/.test(m.html || ''), m?.subject);
    const n = emails().length;
    await runCron(); await sleep(1000);
    ok('once a day', !emails().slice(n).some((x) => /today/.test(x.subject || '')));
  });

  section = 'Attendance';
  await step('mark a no-show; it counts', async () => {
    const past = dubai(Date.now() - 3 * 3600e3);
    const r = await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Sara Ahmed', service: 'Haircut', date: past.date, time: past.time });
    ok('a past appointment can be recorded', r.status === 201, `${r.status}`);
    await goTab('appointments');
    await page.getByTestId('appt-filter-needs_mark').click();
    await page.getByTestId('appt-noshow').first().click();
    const c = await waitFor(() => { const x = q('apptclients', `{userserviceId:ObjectId("${id}"),name:"Sara Ahmed"}`)[0]; return x?.noShows === 1 ? x : null; }, 6000);
    ok('marked no-show from the list; client\'s count goes up', !!c && appts(`_id:ObjectId("${r.data._id}")`)[0].status === 'no_show');
    const st = await api(ownerTok, 'GET', P('/stats'));
    ok('monthly report counts it', (Array.isArray(st.data) ? st.data : st.data?.data || []).some((m) => m.noShows >= 1));
    const early = await api(ownerTok, 'POST', P(`/appointments/${linaAppt._id}/status`), { status: 'no_show' });
    ok('can\'t mark a future appointment as a no-show', early.status === 400);
  }, page);

  section = 'Unsubscribe';
  await step('a client who unsubscribes gets no more reminders', async () => {
    const cp = await cctx.newPage();
    await cp.goto(`${FE}/a/${appts(`_id:ObjectId("${linaAppt._id}")`)[0].token}?do=unsubscribe`, { waitUntil: 'networkidle' });
    await cp.getByTestId('appt-page-unsub').click();
    await cp.getByTestId('appt-page-unsubscribed').waitFor({ timeout: 8000 });
    await cp.close();
    ok('client marked unsubscribed', q('apptclients', `{userserviceId:ObjectId("${id}"),email:"${LINA}"}`)[0]?.optedOut === true);
    const at = dubai(Date.now() + (23 * 60 + 55) * 60000);
    await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Lina Haddad', service: 'Facial', date: at.date, time: at.time });
    const before = emails().length;
    await runCron(); await sleep(1500);
    ok('no reminder to them', !emails().slice(before).some((x) => JSON.stringify(x.to).includes(LINA)));
  });

  section = 'Plan rules (Basic)';
  await step('Pro-only options refused on Basic', async () => {
    ok('no wording edits', (await api(ownerTok, 'PATCH', P('/wording'), { en: { reminder: { subject: 'x', body: 'y' } } })).status === 400);
    ok('no WhatsApp', (await api(ownerTok, 'PATCH', P('/whatsapp'), { phoneNumberId: '109876543210' })).status === 400);
    ok('no waitlist', (await api(ownerTok, 'POST', P('/waitlist'), { name: 'X', email: 'x@y.test' })).status === 400);
  });

  section = 'WhatsApp (Pro)';
  await step('Pro: reminders by WhatsApp from the business\'s own number', async () => {
    mongo(`db.userservices.updateOne({_id:ObjectId("${id}")},{$set:{"plan.tier":"pro"}})`);
    const noToken = await api(ownerTok, 'PATCH', P('/whatsapp'), { phoneNumberId: '109876543210', enabled: true });
    ok('can\'t switch on without a token', noToken.status === 400);
    const on = await api(ownerTok, 'PATCH', P('/whatsapp'), { phoneNumberId: '109876543210', accessToken: 'EAAG-e2e-whatsapp-token-1234567890', enabled: true });
    ok('connected', on.status === 200 && on.data.enabled === true && on.data.hasToken === true);
    const stored = mongo(`db.userservices.findOne({_id:ObjectId("${id}")}).config.appointments.whatsapp.accessToken`);
    ok('token stored encrypted', !!stored && !stored.includes('EAAG-e2e'));
    const at = dubai(Date.now() + (23 * 60 + 50) * 60000);
    const r = await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Karim Nasser', phone: '+971 50 555 6666', service: 'Massage', date: at.date, time: at.time });
    const before = metas().length; const eBefore = emails().length;
    await runCron();
    const m = await waitFor(() => metas().slice(before).find((x) => /109876543210\/messages/.test(x.url)), 8000);
    const params = m?.body?.template?.components?.[0]?.parameters?.map((p) => p.text) || [];
    ok('approved template "appointment_reminder" to the client\'s number', m?.body?.type === 'template' && m.body.template.name === 'appointment_reminder' && m.body.to === '971505556666');
    ok('template carries name, business, time, service and the private link', params[0] === 'Karim Nasser' && params[1] === 'Glow Clinic' && params[3] === 'Massage' && /\/a\/[A-Za-z0-9_-]+$/.test(params[4] || ''), JSON.stringify(params));
    ok('sent with the business\'s own token', m?.auth === 'Bearer EAAG-e2e-whatsapp-token-1234567890');
    ok('no email when WhatsApp went out', !emails().slice(eBefore).some((x) => /Karim/.test(x.text || '')));
    ok('recorded as WhatsApp', appts(`_id:ObjectId("${r.data._id}")`)[0].lastChannel === 'whatsapp');
    const w = await api(ownerTok, 'PATCH', P('/wording'), { en: { reminder: { subject: 'See you soon at {business}', body: 'Hi {client}!' } } });
    ok('Pro can edit the wording', w.status === 200 && w.data.en.reminder.subject === 'See you soon at {business}');
  });

  section = 'Waitlist (Pro)';
  await step('a cancelled slot goes to the waitlist; first tap wins', async () => {
    await goTab('waitlist');
    await page.getByTestId('wait-add').click();
    const dlg = page.getByRole('dialog').filter({ hasText: 'Add to the waitlist' });
    await dlg.getByTestId('wait-f-name').fill('Nadia Omar');
    await dlg.getByTestId('wait-f-email').fill(NADIA);
    await dlg.getByTestId('wait-f-service').fill('Facial');
    await dlg.getByTestId('wait-f-save').click();
    await dlg.waitFor({ state: 'hidden' });
    await api(ownerTok, 'POST', P('/waitlist'), { name: 'Yousef Ali', phone: '+971 50 777 8888', service: 'Facial' });
    await api(ownerTok, 'POST', P('/waitlist'), { name: 'Not Matching', email: `nm.${stamp}@client.test`, service: 'Haircut' });
    ok('3 people waiting', q('waitlistentries', `{userserviceId:ObjectId("${id}"),status:"waiting"}`).length === 3);
    const slot = dubai(Date.now() + 3 * 864e5);
    const hana = (await api(ownerTok, 'POST', P('/appointments'), { clientName: 'Hana', email: `hana.${stamp}@client.test`, service: 'Facial', date: slot.date, time: '15:00' })).data;
    const before = emails().length; const mBefore = metas().length;
    await goTab('appointments');
    const row = page.getByTestId('appt-row').filter({ hasText: 'Hana' });
    await row.getByTestId('appt-menu').click();
    await page.getByTestId('appt-cancel').click();
    const offer = await waitFor(() => q('slotoffers', `{userserviceId:ObjectId("${id}")}`)[0], 8000);
    ok('offer made to the 2 matching people only', offer?.candidates?.length === 2 && offer.status === 'open');
    const mail = await waitFor(() => emails().slice(before).find((x) => JSON.stringify(x.to).includes(NADIA)), 8000);
    ok('Nadia offered by email', !!mail && /slot/i.test(mail.subject));
    const wa = metas().slice(mBefore).find((x) => x.body?.template?.name === 'waitlist_offer');
    ok('Yousef offered by WhatsApp (template waitlist_offer)', wa?.body?.to === '971507778888');
    const nadiaLink = (mail.text.match(/http\S+\/a\/offer\/[A-Za-z0-9_-]+/) || [])[0];
    const cp = await cctx.newPage();
    await cp.goto(nadiaLink, { waitUntil: 'networkidle' });
    await cp.getByTestId('offer-take').click();
    await cp.getByTestId('offer-state').waitFor({ timeout: 8000 });
    ok('Nadia takes it: "It\'s yours"', /yours/i.test(await cp.getByTestId('offer-state').innerText()));
    const yToken = q('slotoffers', `{_id:ObjectId("${offer._id}")}`)[0].candidates.find((c) => c.channel === 'whatsapp')?.token;
    await cp.goto(`${FE}/a/offer/${yToken}`, { waitUntil: 'networkidle' });
    ok('Yousef is told it\'s gone', /took this slot/i.test(await cp.getByTestId('offer-state').innerText()));
    const take2 = await api(null, 'POST', `/appt/offer/${yToken}/take`);
    ok('a second take can\'t book it', take2.data?.state === 'taken' || take2.data?.data?.state === 'taken');
    await cp.close();
    const booked = appts('source:"waitlist"');
    ok('one new confirmed appointment for Nadia at the freed time', booked.length === 1 && booked[0].clientName === 'Nadia Omar' && booked[0].status === 'confirmed' && booked[0].startAt === hana.startAt);
    ok('Nadia leaves the waitlist (booked)', q('waitlistentries', `{userserviceId:ObjectId("${id}"),name:"Nadia Omar"}`)[0].status === 'booked');
    const alert = await waitFor(() => emails().slice(before).find((x) => JSON.stringify(x.to).includes(OWNER.email) && /Waitlist slot taken/.test(x.subject)), 8000);
    ok('owner told who\'s coming', !!alert);
    await goTab('waitlist');
    ok('Recent offers shows "Taken"', /Taken/.test(await page.getByTestId('wait-offers').innerText()));
  }, page);

  section = 'Google & Outlook (Pro)';
  await step('Google Calendar sign-in, pick a calendar, read events', async () => {
    const gStart = Date.parse(`${dubai(Date.now() + 4 * 864e5).date}T05:00:00Z`);
    fs.writeFileSync(path.join(FIX, 'google-events.json'), JSON.stringify([
      { id: 'g1', status: 'confirmed', summary: 'Check-up', start: { dateTime: new Date(gStart).toISOString() }, end: { dateTime: new Date(gStart + 1800e3).toISOString() },
        attendees: [{ email: 'frontdesk@gmail.test', self: true }, { email: `guest.${stamp}@client.test`, displayName: 'Guest Patient' }] },
      { id: 'g2', status: 'confirmed', summary: 'All day', start: { date: '2027-01-01' }, end: { date: '2027-01-02' } },
    ]));
    mongo(`db.userservices.updateOne({_id:ObjectId("${id}")},{$set:{"config.appointments.calendars":[]}})`);
    const c = await api(ownerTok, 'POST', P('/calendars/connect/google'));
    const url = new URL(c.data.url);
    ok('Google sign-in asks only to read calendars, offline', url.host === 'accounts.google.com' && /calendar\.readonly/.test(url.searchParams.get('scope')) && url.searchParams.get('access_type') === 'offline');
    const bad = await api(null, 'GET', `/appointment-reminders/oauth/google/callback?code=x&state=forged.sig`);
    ok('a forged sign-in state is ignored', bad.status === 302 && !/pick=/.test(bad.location || ''));
    const cb = await api(null, 'GET', `/appointment-reminders/oauth/google/callback?code=e2e-code&state=${encodeURIComponent(url.searchParams.get('state'))}`);
    ok('callback returns to the Calendars tab to pick', cb.status === 302 && /tab=calendars&pick=google/.test(cb.location || ''), cb.location);
    await page.goto(cb.location, { waitUntil: 'networkidle' });
    const dlg = page.getByRole('dialog').filter({ hasText: 'Choose calendars' });
    await dlg.waitFor({ timeout: 10000 });
    ok('lists the account\'s calendars', /Front desk/.test(await dlg.innerText()) && /Dr Sara/.test(await dlg.innerText()));
    await dlg.locator('div').filter({ hasText: /^Dr Sara/ }).getByRole('button', { name: 'Connect' }).click();
    await dlg.getByText('Connected').waitFor({ timeout: 8000 });
    await dlg.getByRole('button', { name: 'Done' }).click();
    const g = await waitFor(() => appts('clientName:"Guest Patient"')[0], 10000);
    ok('event read: guest name and email, timed only', !!g && new Date(g.startAt).getTime() === gStart && !appts('clientName:"All day"').length);
    const cal = JSON.parse(mongo(`JSON.stringify(db.userservices.findOne({_id:ObjectId("${id}")}).config.appointments.calendars)`));
    ok('refresh token stored encrypted, calendar id kept', cal.length === 1 && cal[0].kind === 'google' && cal[0].remoteId === 'dr-sara@group.calendar.google.com' && !String(cal[0].refreshToken).includes('g-refresh'));
  }, page);
  await step('Outlook sign-in and Calendly token', async () => {
    const oStart = Date.parse(`${dubai(Date.now() + 5 * 864e5).date}T06:00:00Z`);
    fs.writeFileSync(path.join(FIX, 'outlook-events.json'), JSON.stringify([
      { id: 'o1', subject: 'Physio', isCancelled: false, isAllDay: false, start: { dateTime: new Date(oStart).toISOString().slice(0, 19) + '.0000000' }, end: { dateTime: new Date(oStart + 2700e3).toISOString().slice(0, 19) + '.0000000' },
        attendees: [{ type: 'required', emailAddress: { name: 'Room Guest', address: `roomguest.${stamp}@client.test` } }] },
    ]));
    const c = await api(ownerTok, 'POST', P('/calendars/connect/outlook'));
    const url = new URL(c.data.url);
    ok('Microsoft sign-in asks only Calendars.Read (+ offline)', url.host === 'login.microsoftonline.com' && /Calendars\.Read/.test(url.searchParams.get('scope')) && !/ReadWrite/.test(url.searchParams.get('scope')));
    const cb = await api(null, 'GET', `/appointment-reminders/oauth/outlook/callback?code=e2e&state=${encodeURIComponent(url.searchParams.get('state'))}`);
    ok('callback ok', /pick=outlook/.test(cb.location || ''));
    const list = await api(ownerTok, 'GET', P('/calendars/remote'));
    ok('lists Outlook calendars', list.data?.calendars?.[0]?.id === 'AAMk-room1');
    await api(ownerTok, 'POST', P('/calendars/remote'), { remoteId: 'AAMk-room1', label: 'Room 1' });
    const o = await waitFor(() => appts('clientName:"Room Guest"')[0], 10000);
    ok('Outlook event read in UTC', !!o && new Date(o.startAt).getTime() === oStart);
    const cStart = Date.parse(`${dubai(Date.now() + 6 * 864e5).date}T08:00:00Z`);
    fs.writeFileSync(path.join(FIX, 'calendly-events.json'), JSON.stringify([
      { uri: 'https://api.calendly.com/scheduled_events/EV1', name: 'Intro call', status: 'active', start_time: new Date(cStart).toISOString(), end_time: new Date(cStart + 1800e3).toISOString(),
        invitee: { name: 'Calendly Guest', email: `cg.${stamp}@client.test`, text_reminder_number: '+971 50 444 5555', questions_and_answers: [] } },
    ]));
    const badTok = await api(ownerTok, 'POST', P('/calendars/calendly'), { token: 'wrong-token-0123456789abcdef' });
    ok('a wrong Calendly token is refused', badTok.status === 400);
    const good = await api(ownerTok, 'POST', P('/calendars/calendly'), { token: 'calendly-e2e-token-0123456789abcdef', label: 'Calendly' });
    ok('Calendly connected', good.status === 201);
    const cg = await waitFor(() => appts('clientName:"Calendly Guest"')[0], 10000);
    ok('Calendly booking read with phone and event name', !!cg && cg.service === 'Intro call' && q('apptclients', `{_id:ObjectId("${cg?.clientId}")}`)[0]?.phone === '+971504445555');
  });

  section = 'Privacy';
  await step('another customer can\'t see or change anything', async () => {
    ok('summary 404', (await api(otherTok, 'GET', P('/summary'))).status === 404);
    ok('appointments 404', (await api(otherTok, 'GET', P('/appointments'))).status === 404);
    ok('change 404', (await api(otherTok, 'PATCH', P(`/appointments/${linaAppt._id}`), { service: 'x' })).status === 404);
    ok('calendars 404', (await api(otherTok, 'POST', P('/calendars/ics'), { url: 'https://calendar.e2e.test/a.ics' })).status === 404);
    const s = await api(ownerTok, 'GET', P('/summary'));
    ok('no tokens or links in the owner\'s own summary', !/EAAG-e2e|calendar\.e2e\.test\/clinic|g-refresh|calendly-e2e-token/.test(JSON.stringify(s.data)));
    const adm = await api(adminTok, 'PATCH', P('/settings'), { defaultDuration: 45 });
    const owner = mongo(`db.users.findOne({email:"${OWNER.email}"})._id.toString()`);
    ok('admin support action written to the activity log', adm.status === 200 && q('activitylogs', `{userId:ObjectId("${owner}"),entityType:"appointment"}`).length >= 1);
  });

  section = 'Export & mobile';
  await step('CSV and phone layout', async () => {
    const res = await fetch(`${API}${P('/export.csv')}`, { headers: { authorization: `Bearer ${ownerTok}` } });
    const csv = await res.text();
    ok('CSV has appointments with status', res.status === 200 && /Sara Ahmed/.test(csv) && /no_show/.test(csv));
    await page.setViewportSize({ width: 390, height: 844 });
    for (const tab of ['appointments', 'clients', 'waitlist', 'calendars', 'reminders', 'business']) {
      await goTab(tab);
      await sleep(400);
      const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      ok(`${tab} tab fits a phone`, o <= 0, `overflow ${o}px`);
    }
    await goTab('appointments');
    await page.screenshot({ path: path.join(SHOTS, 'appt-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1360, height: 900 });
    await goTab('reminders');
    await page.screenshot({ path: path.join(SHOTS, 'appt-reminders.png'), fullPage: true });
  }, page);

  section = 'Browser';
  ok('no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

  await cctx.close();
  await browser.close();
  const passed = results.filter((r) => r.startsWith('PASS')).length;
  console.log(results.join('\n'));
  console.log(`\n${passed}/${results.length} passed`);
  fs.writeFileSync(path.join(E, 'results-appointments.txt'), results.join('\n') + `\n\n${passed}/${results.length} passed\n`);
})().catch((e) => { console.error(e); process.exit(1); });
