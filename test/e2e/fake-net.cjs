// TEST-ONLY preload (node -r fake-net.cjs dist/main.js). Never committed.
// Answers the backend's outbound calls to OpenAI, Resend and Meta locally so
// the real backend code runs end to end without real accounts. Every call
// is appended to calls.jsonl for the Playwright test to assert on.
const fs = require('fs');
const path = require('path');
const LOG = path.join(__dirname, 'calls.jsonl');
const realFetch = global.fetch;

const log = (entry) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const STOP = new Set(['the','you','your','can','are','and','for','have','has','with','our','any','what','how','does','did','was','this','that','there','please','tell','about','near','from','my','fix','is','do','a','an','i']);
const words = (s) => (String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 2 && !STOP.has(w));

// Deterministic bag-of-words "embedding" so semantic search ranks sensibly.
function embed(text) {
  const v = new Array(64).fill(0);
  for (const w of words(text)) {
    let h = 0; for (const c of w.replace(/s$/, '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 64] += 1;
  }
  return v;
}

// A stand-in "model": answers from the knowledge snippets in the system
// prompt (the best word overlap with the guest's message), otherwise replies
// with the fallback message the prompt tells it to use. Good enough to prove
// the plumbing; says nothing about real model quality.
function fakeChat(body) {
  const msgs = body.messages || [];
  const system = msgs.find((m) => m.role === 'system')?.content || '';
  const user = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';

  if (body.response_format?.type === 'json_object') {
    // Only what the guest wrote — never the bot's own replies.
    const convo = msgs.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const phone = convo.match(/\+?\d[\d\s-]{7,}\d/)?.[0]?.replace(/[\s-]/g, '') || null;
    const email = convo.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0] || null;
    const name = convo.match(/(?:my name is|i am|i'm)\s+([A-Za-z]+)/i)?.[1] || null;
    return JSON.stringify({ name, phone, email });
  }

  // Translation of a fixed reply (fallback / contact request): echo it back.
  if (/^You translate a short customer-service message/.test(system)) return user.split('Message to send:\n')[1] || user;
  const fallback = system.match(/reply with exactly (\[\[NO_ANSWER\]\])/)?.[1] || system.match(/say: "([^"]*)"/)?.[1] || 'Sorry, I cannot help with that.';
  const q = new Set(words(user));
  const snippets = [...system.matchAll(/Q: (.*)\nA: (.*)/g)].map((m) => ({ text: m[1] + ' ' + m[2], answer: m[2] }));
  let best = null; let bestScore = 0;
  for (const s of snippets) {
    const score = words(s.text).filter((w) => q.has(w)).length;
    if (score > bestScore) { best = s; bestScore = score; }
  }
  if (/book|reserv|table/i.test(user)) {
    const link = system.match(/https?:\/\/\S*book\S*/i)?.[0];
    if (link) return `You can book a table here: ${link.replace(/[.,)]+$/, '')}`;
  }
  if (/branch|deliver|location/i.test(user) && /multiple locations/i.test(system)) {
    const area = [...q].find((w) => system.toLowerCase().includes(w) && w.length > 4 && !['branch', 'deliver', 'location'].includes(w));
    if (area) return `Yes — we have a location that covers ${area}.`;
  }
  // Like a real model: keep an entry's [[MEDIA:…]] tag, drop the note around it.
  if (best) return best.answer.replace(/\s—\s\([^()]*?:\s(\[\[MEDIA:[a-f0-9]+\]\])\)/, ' $1');
  return fallback;
}

global.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  let body = init.body;
  try { body = body ? JSON.parse(body) : undefined; } catch {}
  const auth = init.headers?.Authorization || init.headers?.authorization || init.headers?.['x-api-key'];

  // Model lists for the Overview → AI model picker (a realistic mix, so the
  // backend's chat-model filter is exercised too).
  if (url.startsWith('https://api.openai.com/v1/models')) {
    log({ kind: 'openai.models', auth });
    return json({ data: ['gpt-4o', 'gpt-4o-mini', 'o3-mini', 'text-embedding-3-small', 'whisper-1', 'dall-e-3', 'gpt-4o-realtime-preview', 'tts-1'].map((id) => ({ id })) });
  }
  if (url.startsWith('https://api.anthropic.com/v1/models')) {
    log({ kind: 'anthropic.models', auth });
    return json({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }, { id: 'claude-3-5-haiku-latest', display_name: 'Claude Haiku 3.5' }] });
  }
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    log({ kind: 'gemini.models' });
    return json({ models: [
      { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Text Embedding 004', supportedGenerationMethods: ['embedContent'] },
    ] });
  }
  if (url.startsWith('https://api.openai.com/v1/chat/completions')) {
    const content = fakeChat(body);
    log({ kind: 'openai.chat', auth, model: body.model, json: !!body.response_format, system: body.messages?.[0]?.content, reply: content });
    return json({ choices: [{ message: { role: 'assistant', content } }] });
  }
  if (url.startsWith('https://api.openai.com/v1/embeddings')) {
    log({ kind: 'openai.embed', auth });
    return json({ data: [{ embedding: embed(body.input) }] });
  }
  if (url.startsWith('https://api.anthropic.com/')) {
    const content = fakeChat({ messages: [{ role: 'system', content: body.system || '' }, ...(body.messages || [])] });
    log({ kind: 'anthropic.chat', auth, reply: content });
    return json({ content: [{ type: 'text', text: content }] });
  }
  if (url.startsWith('https://api.resend.com/emails')) {
    log({ kind: 'email', to: body.to, cc: body.cc, from: body.from, subject: body.subject, reply_to: body.reply_to, headers: body.headers,
      text: body.text ? String(body.text).slice(0, 3000) : undefined, rtl: /dir="rtl"/.test(body.html || ''), html: body.html ? String(body.html).slice(0, 20000) : undefined, attachments: (body.attachments || []).map((a) => ({ filename: a.filename, bytes: Buffer.from(a.content || '', 'base64').length })) });
    return json({ id: 'fake-email-id' });
  }
  // Appointment reminders: calendar sources. Fixtures are written by the test.
  const FIX = path.join(__dirname, 'fixtures');
  const fixture = (name, fallback) => { try { return fs.readFileSync(path.join(FIX, name), 'utf8'); } catch { return fallback; } };
  if (url.startsWith('https://calendar.e2e.test/')) {
    log({ kind: 'ics', url });
    if (url.includes('/missing')) return new Response('not found', { status: 404 });
    return new Response(fixture('appt-calendar.ics', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR'), { status: 200, headers: { 'content-type': 'text/calendar' } });
  }
  if (url.startsWith('https://oauth2.googleapis.com/token')) {
    log({ kind: 'google.token', body: String(init.body || '') });
    const idt = 'x.' + Buffer.from(JSON.stringify({ email: 'frontdesk@gmail.test' })).toString('base64url') + '.y';
    return json({ access_token: 'g-access', refresh_token: 'g-refresh', id_token: idt, expires_in: 3600 });
  }
  if (url.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList')) {
    log({ kind: 'google.calendars', auth });
    return json({ items: [{ id: 'primary@gmail.test', summary: 'Front desk', primary: true }, { id: 'dr-sara@group.calendar.google.com', summary: 'Dr Sara' }] });
  }
  if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/')) {
    log({ kind: 'google.events', url, auth });
    return json({ items: JSON.parse(fixture('google-events.json', '[]')) });
  }
  if (url.startsWith('https://login.microsoftonline.com/')) {
    log({ kind: 'ms.token', body: String(init.body || '') });
    return json({ access_token: 'ms-access', refresh_token: 'ms-refresh', expires_in: 3600 });
  }
  if (url.startsWith('https://graph.microsoft.com/v1.0/me/calendars?') || url === 'https://graph.microsoft.com/v1.0/me/calendars') {
    log({ kind: 'ms.calendars', auth });
    return json({ value: [{ id: 'AAMk-room1', name: 'Room 1', isDefaultCalendar: true }] });
  }
  if (url.startsWith('https://graph.microsoft.com/v1.0/me/calendars/')) {
    log({ kind: 'ms.events', url, auth, prefer: init.headers?.Prefer });
    return json({ value: JSON.parse(fixture('outlook-events.json', '[]')) });
  }
  if (url.startsWith('https://graph.microsoft.com/v1.0/me')) {
    log({ kind: 'ms.me', auth });
    return json({ mail: 'reception@clinic.test' });
  }
  if (url.startsWith('https://api.calendly.com/users/me')) {
    log({ kind: 'calendly.me', auth });
    if (auth !== 'Bearer calendly-e2e-token-0123456789abcdef') return json({ message: 'Unauthenticated' }, 401);
    return json({ resource: { uri: 'https://api.calendly.com/users/U1', email: 'owner@calendly.test' } });
  }
  if (url.startsWith('https://api.calendly.com/scheduled_events?')) {
    log({ kind: 'calendly.events', url });
    const all = JSON.parse(fixture('calendly-events.json', '[]'));
    const status = new URL(url).searchParams.get('status');
    return json({ collection: all.filter((e) => e.status === status).map((e) => ({ uri: e.uri, name: e.name, start_time: e.start_time, end_time: e.end_time, status: e.status })), pagination: {} });
  }
  if (url.startsWith('https://api.calendly.com/scheduled_events/')) {
    const all = JSON.parse(fixture('calendly-events.json', '[]'));
    const ev = all.find((e) => url.startsWith(e.uri));
    return json({ collection: ev ? [ev.invitee] : [] });
  }
  if (/^https:\/\/graph\.(facebook|instagram)\.com\//.test(url)) {
    log({ kind: 'meta', url, method: init.method, auth, body });
    return json({ messages: [{ id: 'wamid.fake' }], message_id: 'm.fake' });
  }
  return realFetch(input, init);
};
console.log('[fake-net] outbound OpenAI/Anthropic/Resend/Meta calls are faked; log:', LOG);
