// End-to-end: an AI agent as a `userservices` row, against the REAL backend +
// frontend + MongoDB + Python job service (run.sh starts it for this suite).
// The agent is a "Self-test Agent" catalog entry whose pipeline type is the
// Python `selftest` job — no AI calls, it proves the whole run round trip:
// backend → Python (shared secret, customer's keys) → progress + completion
// back to the backend → owner notified.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FE = 'http://localhost:3410';
const API = 'http://localhost:4000/api/v1';
const E = __dirname;
const SHOTS = path.join(E, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const PIPELINE_SECRET = 'e2e-pipeline-secret';
const OWNER = { name: 'Aisha Creator', email: `creator.${Date.now()}@agent.test`, password: 'Owner@12345' };
const ADMIN = { name: 'Admin Tester', email: `admin.${Date.now()}@logicmate.test`, password: 'Admin@12345' };
const OTHER = { name: 'Other Customer', email: `other.${Date.now()}@agent.test`, password: 'Other@12345' };

const results = [];
let section = '';
const ok = (name, cond, extra = '') => { results.push(`${cond ? 'PASS' : 'FAIL'} [${section}] ${name}${extra ? ' — ' + extra : ''}`); return cond; };
const mongo = (js) => execFileSync('docker', ['exec', 'lm-mongo', 'mongosh', '--quiet', '--eval', 'db=db.getSiblingDB("lm_e2e");' + js]).toString().trim();
const row = (id) => JSON.parse(mongo(`JSON.stringify(db.userservices.findOne({_id:ObjectId("${id}")}))`));
async function api(token, method, p, body, headers = {}) {
  const res = await fetch(API + p, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: body && JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
async function step(name, fn, page) {
  try { await fn(); } catch (e) {
    ok(name + ' (step crashed)', false, e.message.split('\n')[0]);
    if (page) await page.screenshot({ path: path.join(SHOTS, `agent-crash-${name.replace(/\W+/g, '_')}.png`) }).catch(() => {});
  }
}
async function login(page, who) {
  await page.goto(`${FE}/auth/login`, { waitUntil: 'networkidle' });
  await page.locator('input[type=email]').fill(who.email);
  await page.locator('input[type=password]').fill(who.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/dashboard/, { timeout: 20000 });
  return page.evaluate(() => JSON.parse(localStorage.getItem('kt-auth')).state.accessToken);
}

(async () => {
  for (const u of [OWNER, ADMIN, OTHER]) await api(null, 'POST', '/auth/register', u);
  mongo(`db.users.updateMany({email:{$in:["${OWNER.email}","${ADMIN.email}","${OTHER.email}"]}},{$set:{"auth.isEmailVerified":true}})`);
  mongo(`db.users.updateOne({email:"${ADMIN.email}"},{$set:{role:"admin"}})`);
  // Agents are added by hand in the Service Catalog — create one as admin.
  const adminTok = (await api(null, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password })).data.accessToken;
  const created = await api(adminTok, 'POST', '/services', {
    name: 'Self-test Agent', slug: 'selftest-agent', type: 'agent', status: 'active', nicheSlug: 'internal_copilot',
    content: { tagline: 'Checks the job service', description: 'Runs the Python self-test job.' },
    display: { icon: '🧪', color: '#7c3aed' },
    pipeline: { pipelineType: 'selftest', pipelineCategory: 'standalone', requiredApiKeys: ['openai'] },
    pricing: { monthly: 29, annual: 23, features: ['One self-test'] },
  });
  if (created.status !== 201) console.log('could not create the agent service', created.status, JSON.stringify(created.data));

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  await ctx.addInitScript(() => localStorage.setItem('lm_cookie_consent', JSON.stringify({ analytics: false, version: 1, decidedAt: 'x' })));
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  let token; let id;

  section = 'Subscribe';
  await step('subscribe from Browse Services', async () => {
    token = await login(page, OWNER);
    await page.getByRole('link', { name: 'Browse Services' }).first().click();
    await page.waitForURL(/\/dashboard\/services/);
    await page.waitForTimeout(800);
    const card = page.locator('[data-testid="service-card"]', { hasText: 'Self-test Agent' });
    ok('Self-test Agent listed in Browse Services', (await card.count()) === 1);
    await card.getByRole('button', { name: 'Start free trial' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByRole('button', { name: /Set Up Service/ }).click();
    await page.screenshot({ path: path.join(SHOTS, 'agent-subscribe.png') });
    await dlg.getByRole('button', { name: /Start Free Trial/ }).click();
    await page.waitForURL(/\/dashboard\/modules/, { timeout: 15000 });
    const r = JSON.parse(mongo(`JSON.stringify(db.userservices.findOne({type:"agent"}))`));
    id = String(r._id);
    const svc = mongo('db.services.findOne({slug:"selftest-agent"})._id.toString()');
    ok('stored in userservices as an agent linked to its catalog service', r.type === 'agent' && String(r.serviceId) === svc, `${r.type} ${r.serviceId}`);
    ok('30-day trial, basic plan priced from the catalog', r.status === 'trial' && Math.round((new Date(r.trialEndDate) - Date.now()) / 864e5) === 30 && r.plan.tier === 'basic' && r.plan.monthlyFee > 0, `fee=${r.plan.monthlyFee}`);
    ok('pipeline settings in config', r.config.pipelineType === 'selftest' && r.config.paused === false && r.config.schedule.frequency, JSON.stringify(r.config).slice(0, 160));
    ok('no usermodules collection written', mongo('db.getCollectionNames().includes("usermodules") ? db.usermodules.countDocuments() : 0') === '0');
    ok('trial-started email sent', fs.readFileSync(path.join(E, 'calls.jsonl'), 'utf8').includes('trial'));
  }, page);

  await step('duplicate subscribe refused', async () => {
    const svc = mongo('db.services.findOne({slug:"selftest-agent"})._id.toString()');
    const r = await api(token, 'POST', '/userservices/subscribe', { moduleId: svc, niche: 'x' });
    ok('subscribing twice to the same agent is refused', r.status === 400, `${r.status} ${JSON.stringify(r.data).slice(0, 80)}`);
    const bot = mongo('db.services.findOne({slug:"gym-chatbot"})._id.toString()');
    const r2 = await api(token, 'POST', '/userservices/subscribe', { moduleId: bot });
    ok('a chatbot cannot be subscribed through the agent route', r2.status === 400);
  });

  section = 'My Services';
  await step('card + pause/resume', async () => {
    await api(token, 'POST', '/chatbots', { moduleSlug: 'gym-chatbot', name: 'My Gym Bot' });
    await page.goto(`${FE}/dashboard/modules`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const text = await page.locator('main').last().innerText();
    ok('My Services lists the agent and the chatbot together', text.includes('Self-test Agent') && text.includes('My Gym Bot'));
    const my = await api(token, 'GET', '/userservices/my');
    ok('/userservices/my returns agents/automations only (chatbots have their own routes)', my.data.total === 1 && my.data.data[0].moduleType === 'agent' && my.data.data[0].moduleId.name === 'Self-test Agent');
    await page.getByTitle('Pause').first().click();
    await page.waitForTimeout(1000);
    ok('pause sets config.paused, status stays trial', row(id).config.paused === true && row(id).status === 'trial');
    ok('card shows paused', (await page.locator('main').last().innerText()).includes('paused'));
    await page.screenshot({ path: path.join(SHOTS, 'agent-my-services.png') });
    await page.getByTitle('Resume').first().click();
    await page.waitForTimeout(1000);
    ok('resume clears it', row(id).config.paused === false);
  }, page);

  section = 'Settings';
  await step('schedule + prompt', async () => {
    const s = await api(token, 'PATCH', `/userservices/${id}/schedule`, { scheduleFrequency: 'daily', scheduleTime: '10:30' });
    ok('schedule saved under config.schedule', s.status === 200 && row(id).config.schedule.frequency === 'daily' && row(id).config.schedule.time === '10:30');
    const bad = await api(token, 'PATCH', `/userservices/${id}/schedule`, { scheduleFrequency: 'hourly', scheduleTime: '10:30' });
    ok('an unknown schedule is rejected', bad.status === 400);
    await api(token, 'PATCH', `/userservices/${id}/prompt`, { customPrompt: 'Short recipes', useCustomPrompt: true });
    ok('custom prompt saved', row(id).config.customPrompt === 'Short recipes' && row(id).config.useCustomPrompt === true);
    const other = await api(null, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password });
    const adminToken = other.data.accessToken;
    const foreign = await api(adminToken, 'PATCH', `/userservices/${id}`, { name: 'hijack' });
    ok('another account cannot edit it', foreign.status === 404 && row(id).name !== 'hijack');
  });

  section = 'Runs';
  await step('run through the Python job service', async () => {
    const noKey = await api(token, 'POST', `/userservices/${id}/run`);
    ok('no run without the customer\'s own key (BYOK)', noKey.status === 400 && /openai key/i.test(noKey.data.message) && mongo('db.pipelineruns.countDocuments()') === '0', noKey.data.message);
    await api(token, 'POST', '/api-keys', { provider: 'openai', label: 'OpenAI', key: 'sk-e2e-customer-key' });
    const r = await api(token, 'POST', `/userservices/${id}/run`);
    ok('run accepted by the Python service', r.status === 201 && /^selftest_/.test(r.data.runId), JSON.stringify(r.data).slice(0, 120));
    ok('pipeline run record linked to this service', mongo(`db.pipelineruns.countDocuments({agentId:ObjectId("${id}")})`) === '1');
    ok('run counted', row(id).config.totalRuns === 1 && !!row(id).config.lastRunAt);
    let run = {};
    for (let i = 0; i < 40; i++) {
      run = JSON.parse(mongo(`JSON.stringify(db.pipelineruns.findOne({runId:"${r.data.runId}"}))`));
      if (run.status === 'complete') break;
      await new Promise((res) => setTimeout(res, 250));
    }
    ok('Python reported steps, logs and completion back', run.status === 'complete' && run.currentStep === 2 && run.currentStepLabel === 'Reported back to the backend' && run.logs.length === 2 && run.title === 'Self-test passed', JSON.stringify({ s: run.status, step: run.currentStep, logs: (run.logs || []).length }));
    await new Promise((res) => setTimeout(res, 600));
    ok('owner notified that it finished', mongo(`db.notifications.countDocuments({type:"pipeline_complete", title:/Self-test Agent finished/})`) === '1');
    const st = await api(token, 'GET', `/userservices/${id}/run-status`);
    ok('run status is this service\'s own latest run', st.status === 200 && st.data.runId === r.data.runId && st.data.status === 'complete');
    const badSecret = await api(null, 'PATCH', `/pipeline-runs/${r.data.runId}/status`, { status: 'failed', errorMessage: 'x' }, { 'x-pipeline-secret': 'wrong' });
    ok('run updates need the right pipeline secret', badSecret.status === 401, `${badSecret.status}`);
    const noSecret = await api(null, 'PATCH', `/userservices/${id}/record-run`, { cost: 1.5 });
    ok('record-run needs the pipeline secret', noSecret.status === 401 || noSecret.status === 403, `${noSecret.status}`);
    await api(null, 'PATCH', `/userservices/${id}/record-run`, { cost: 1.5 }, { 'x-pipeline-secret': PIPELINE_SECRET });
    const oldRoute = await api(null, 'PATCH', `/usermodules/${id}/record-run`, { cost: 0.5 }, { 'x-pipeline-secret': PIPELINE_SECRET });
    ok('old /usermodules route is gone', oldRoute.status === 404, `${oldRoute.status}`);
    ok('cost report lands', row(id).config.totalCost === 1.5, `cost=${row(id).config.totalCost}`);
  });

  section = 'Service page';
  await step('My Services → the service → Runs tab', async () => {
    await page.goto(`${FE}/dashboard/modules`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const side = await page.locator('[data-sidebar="sidebar"]').first().innerText().catch(() => '');
    ok('no separate Run History item in the sidebar', !/Run History/.test(side), side.slice(0, 80));
    await page.locator('div.rounded-xl', { hasText: 'Self-test Agent' }).getByTestId('open-service').last().click();
    await page.waitForURL(new RegExp(`/dashboard/modules/${id}`), { timeout: 15000 });
    await page.getByRole('heading', { name: 'Self-test Agent' }).waitFor({ timeout: 10000 });
    ok('service page opens from My Services', /\/dashboard\/modules\/[a-f0-9]{24}$/.test(page.url()));
    await page.getByTestId('tab-runs').click();
    await page.getByTestId('runs-list').waitFor({ timeout: 10000 });
    ok('Runs tab lists the run', /Self-test passed/.test(await page.getByTestId('runs-list').innerText()));
    await page.getByTestId('runs-list').getByRole('button').first().click();
    await page.getByTestId('run-log').waitFor();
    await page.waitForTimeout(800);
    const log = await page.getByTestId('run-log').innerText();
    ok('run log shown inside the service page', log.split('\n').filter(Boolean).length === 2, log.slice(0, 120));
    await page.screenshot({ path: path.join(SHOTS, 'agent-service-runs.png') });
    await page.getByTestId('tab-billing').click();
    await page.getByTestId('subscription-billing').waitFor({ timeout: 10000 });
    const bill = await page.getByTestId('subscription-billing').innerText();
    ok('Billing tab shows the plan and status', /Basic plan/i.test(bill) && /USD 29\/mo/.test(bill), bill.slice(0, 120));
    await page.goto(`${FE}/dashboard/pipeline-logs`);
    await page.waitForURL(/\/dashboard\/modules$/, { timeout: 15000 });
    ok('old Run History address opens My Services', /\/dashboard\/modules$/.test(page.url()), page.url());
  }, page);

  await step('privacy: another customer sees nothing', async () => {
    const otherTok = (await api(null, 'POST', '/auth/login', { email: OTHER.email, password: OTHER.password })).data.accessToken;
    const svc = await api(otherTok, 'GET', `/userservices/${id}`);
    ok('cannot open someone else\'s service', svc.status === 404, `${svc.status}`);
    const runs = await api(otherTok, 'GET', `/pipeline-runs?userserviceId=${id}`);
    ok('cannot list someone else\'s runs', runs.status === 200 && runs.data.total === 0, JSON.stringify(runs.data).slice(0, 80));
    const runId = mongo(`db.pipelineruns.findOne({agentId:ObjectId("${id}")}).runId`);
    const one = await api(otherTok, 'GET', `/pipeline-runs/${runId}`);
    ok('cannot read someone else\'s run log', one.status === 404 || one.status === 403, `${one.status}`);
    const bill = await api(otherTok, 'GET', `/userservices/${id}/billing`);
    ok('cannot read someone else\'s billing', bill.status === 404, `${bill.status}`);
    const pay = await api(otherTok, 'POST', `/userservices/${id}/notify-payment`, { kind: 'monthly', transactionRef: 'X' });
    ok('cannot file a payment on someone else\'s service', pay.status === 404, `${pay.status}`);
    const big = await api(token, 'GET', `/pipeline-runs?userserviceId=${id}&limit=100000`);
    ok('run list page size is capped', big.status === 200 && big.data.limit === 100, `${big.data.limit}`);
    const bad = await api(token, 'GET', `/pipeline-runs?userserviceId=not-an-id`);
    ok('a malformed service id returns nothing', bad.status === 200 && bad.data.total === 0);
  });

  section = 'Billing';
  await step('bank-transfer payment, same as chatbots', async () => {
    const b = await api(token, 'GET', `/userservices/${id}/billing`);
    ok('billing: plan, price and empty history', b.status === 200 && b.data.billing.tier === 'basic' && b.data.billing.monthlyFee === 29 && b.data.history.length === 0 && b.data.billing.notes === undefined, JSON.stringify(b.data).slice(0, 140));
    const noRef = await api(token, 'POST', `/userservices/${id}/notify-payment`, { kind: 'monthly', transactionRef: ' ' });
    ok('a payment needs a reference', noRef.status === 400);
    const n = await api(token, 'POST', `/userservices/${id}/notify-payment`, { kind: 'monthly', transactionRef: 'TX-AGENT-1' });
    ok('customer files "I\'ve paid" → pending row + admin alert', n.status === 201 && mongo(`db.billings.countDocuments({userserviceId:ObjectId("${id}"),status:"pending",kind:"monthly",transactionRef:"TX-AGENT-1"})`) === '1');
    const selfConfirm = await api(token, 'POST', `/userservices/${id}/confirm-payment`, { kind: 'monthly' });
    ok('a customer cannot confirm their own payment', selfConfirm.status === 403);
    const selfPrice = await api(token, 'PATCH', `/userservices/${id}/pricing`, { monthlyFee: 1 });
    ok('a customer cannot change their price', selfPrice.status === 403 && row(id).plan.monthlyFee === 29);
    const adminToken = (await api(null, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password })).data.accessToken;
    const c = await api(adminToken, 'POST', `/userservices/${id}/confirm-payment`, { kind: 'monthly' });
    await new Promise((res) => setTimeout(res, 1200));
    const paid = JSON.parse(mongo(`JSON.stringify(db.billings.findOne({userserviceId:ObjectId("${id}"),kind:"monthly"}))`));
    ok('admin confirms → active, next renewal in 30 days', c.status === 201 && row(id).status === 'active' && Math.round((new Date(row(id).nextRenewalDate) - Date.now()) / 864e5) === 30);
    ok('the pending row becomes PAID with an invoice number', paid.status === 'paid' && /^LM-\d{4}-\d{4}$/.test(paid.invoiceNumber || ''), `${paid.status} ${paid.invoiceNumber}`);
    ok('invoice emailed to the owner with the PDF attached', /Your LogicMate invoice LM-\d{4}-\d{4}.*LogicMate-Invoice-LM-/.test(fs.readFileSync(path.join(E, 'calls.jsonl'), 'utf8')));
    const inv = await fetch(`${API}/billing/${paid._id.$oid || paid._id}/invoice`, { headers: { authorization: `Bearer ${token}` } });
    ok('customer downloads the invoice PDF', inv.status === 200 && (inv.headers.get('content-type') || '').includes('pdf'), `${inv.status}`);
    const pr = await api(adminToken, 'PATCH', `/userservices/${id}/pricing`, { monthlyFee: 35, notes: 'deal' });
    ok('admin sets a price by hand', pr.status === 200 && row(id).plan.monthlyFee === 35 && row(id).adminNotes === 'deal');
    const cb = await api(token, 'GET', `/userservices/${id}/billing`);
    ok('deal notes never shown to the customer', cb.data.billing.notes === undefined);
  });

  section = 'Runs';
  await step('unpaid service', async () => {
    mongo(`db.userservices.updateOne({_id:ObjectId("${id}")},{$set:{status:"past_due"}})`);
    const blocked = await api(token, 'POST', `/userservices/${id}/run`);
    ok('an unpaid (past_due) service cannot run', blocked.status === 400 && /trial has ended/i.test(blocked.data.message), blocked.data.message);
    const mine = await api(token, 'GET', `/userservices/${id}`);
    ok('shown as expired on the dashboard', mine.data.status === 'expired');
  });

  section = 'Admin';
  await step('admin tools', async () => {
    const adminToken = (await api(null, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password })).data.accessToken;
    const all = await api(adminToken, 'GET', '/userservices');
    ok('admin sees every customer\'s agents', all.data.total >= 1 && all.data.data.some((d) => String(d._id) === id));
    const ext = await api(adminToken, 'PATCH', `/userservices/${id}/extend-trial`, { days: 7 });
    ok('admin extends the trial → back on trial', ext.status === 200 && row(id).status === 'trial');
    const cust = await api(token, 'PATCH', `/userservices/${id}/extend-trial`, { days: 7 });
    ok('a customer cannot extend their own trial', cust.status === 403);
    const usage = await api(adminToken, 'GET', '/admin/usage');
    ok('admin usage counts the agent', usage.status === 200 && JSON.stringify(usage.data).includes('trial'));
    const custCancel = await api(token, 'PATCH', `/userservices/${id}/cancel`);
    ok('a customer cannot use the admin cancel', custCancel.status === 403);
    const cancel = await api(adminToken, 'PATCH', `/userservices/${id}/cancel`);
    const c = row(id);
    ok('admin cancel → cancelled, row kept', cancel.status === 200 && c.status === 'cancelled' && !!c.cancelledAt && c.isDeleted === false);
    await api(adminToken, 'PATCH', `/userservices/${id}/extend-trial`, { days: 7 });
    ok('extending the trial reopens it', row(id).status === 'trial');

    // One Customer Services page for every type (no separate chatbots /
    // subscriptions pages).
    const actx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    await actx.addInitScript(() => localStorage.setItem('lm_cookie_consent', JSON.stringify({ analytics: false, version: 1, decidedAt: 'x' })));
    const ap = await actx.newPage();
    await login(ap, ADMIN);
    await ap.goto(`${FE}/dashboard/subscriptions`, { waitUntil: 'networkidle' });
    await ap.waitForURL(/customer-services/, { timeout: 10000 }).catch(() => {});
    ok('old Subscriptions URL opens Customer Services', /\/dashboard\/customer-services/.test(ap.url()), ap.url());
    await ap.waitForTimeout(1000);
    const side = await ap.locator('[data-sidebar="sidebar"]').first().innerText();
    ok('admin sidebar: one Customer Services item', /Customer Services/.test(side) && !/Customer Chatbots|Customer Subscriptions/.test(side));
    const agentRow = ap.locator('[data-testid="customer-service-row"][data-kind="agent"]', { hasText: OWNER.name });
    ok('agent listed on Customer Services', (await agentRow.count()) === 1 && /Trial/.test(await agentRow.innerText()));
    await agentRow.getByRole('button', { name: 'Manage' }).click();
    await ap.getByRole('dialog').getByRole('button', { name: /Grant free forever/ }).click();
    await ap.waitForTimeout(1200);
    ok('Manage → free forever from the page', row(id).isFreeForever === true && row(id).status === 'active');
    await ap.screenshot({ path: path.join(SHOTS, 'agent-customer-services.png') });
    await actx.close();
  });

  section = 'Remove';
  await step('remove from My Services', async () => {
    await page.goto(`${FE}/dashboard/modules`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const card = page.locator('div.rounded-xl', { hasText: 'Self-test Agent' }).filter({ has: page.getByTitle('Remove') }).last();
    await card.getByTitle('Remove').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await page.waitForTimeout(1200);
    const r = row(id);
    ok('removed = cancelled + soft-deleted, kept for history', r.isDeleted === true && r.status === 'cancelled' && !!r.cancelledAt);
    ok('gone from My Services', !(await page.locator('main').last().innerText()).includes('Self-test Agent'));
  }, page);

  ok('no browser errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  fs.writeFileSync(path.join(E, 'results-agent.txt'), results.join('\n'));
  console.log(results.join('\n'));
  console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} passed`);
  await browser.close();
})();
