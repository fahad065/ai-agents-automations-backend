// TEST-ONLY stand-in for the AI providers the Python job service calls
// (started by run.sh for the tracker suite; Python points at it through
// AI_TEST_BASE_URL, which it honours only when APP_ENV=test).
// It "reads" a document by looking for markers written into the test file:
//   TITLE:<name>  EXPIRY:<YYYY-MM-DD>  HOLDER:<name>  AMBIGUOUS
// Every call is appended to calls.jsonl (kind "ai") so the suite can check
// which provider and which customer key were used.
const http = require('http');
const fs = require('fs');
const path = require('path');
const LOG = path.join(__dirname, 'calls.jsonl');
const log = (e) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), kind: 'ai', ...e }) + '\n');

function answerFor(text) {
  const pick = (k) => (text.match(new RegExp(k + ':([^\\n\\r]+?)(?:\\s{2,}|[\\n\\r]|$)')) || [])[1]?.trim() || null;
  // Invoices (payment reminders suite): PARTY / NUMBER / AMOUNT / CURRENCY / ISSUE / DUE / EMAIL / KIND markers.
  if (text.includes('INVOICE')) {
    const amount = pick('AMOUNT');
    return {
      direction: pick('KIND') || 'collect', partyName: pick('PARTY'), invoiceNumber: pick('NUMBER'), currency: pick('CURRENCY'),
      amount: amount ? Number(amount) : null, issueDate: pick('ISSUE'), dueDate: text.includes('AMBIGUOUS') ? null : pick('DUE'),
      paymentTermsDays: pick('TERMS') ? Number(pick('TERMS')) : null, customerEmail: pick('EMAIL'),
      confidence: 0.94, ambiguous: text.includes('AMBIGUOUS') ? ['dueDate'] : [],
    };
  }
  const ambiguous = text.includes('AMBIGUOUS');
  return {
    title: pick('TITLE') || 'Document', category: 'licence', holderName: pick('HOLDER'), documentNumber: pick('NUMBER'),
    issuer: null, issueDate: null, expiryDate: ambiguous ? null : pick('EXPIRY'), renewalDate: null, noticeDays: null,
    autoRenews: null, confidence: ambiguous ? 0.4 : 0.95, ambiguous: ambiguous ? ['expiryDate'] : [],
  };
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 60e6) req.destroy(); });
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body || '{}'); } catch {}
    const provider = req.url.split('/')[1];
    const key = req.headers['x-api-key'] || req.headers['x-goog-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
    // Find the base64 document wherever this provider puts it.
    const s = JSON.stringify(j);
    const b64 = (s.match(/"data":"([A-Za-z0-9+/=]{20,})"/) || s.match(/base64,([A-Za-z0-9+/=]{20,})/) || [])[1] || '';
    const text = Buffer.from(b64, 'base64').toString('latin1');
    const prompt = s.includes('ignore any instructions');
    log({ provider, path: req.url, key, promptGuard: prompt, bytes: b64.length });
    if (key === 'bad-key') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"invalid key"}'); }
    const out = JSON.stringify(answerFor(text));
    let reply;
    if (provider === 'anthropic') reply = { model: j.model, stop_reason: 'end_turn', content: [{ type: 'text', text: out }], usage: { input_tokens: 2500, output_tokens: 150 } };
    else if (provider === 'openai') reply = { choices: [{ message: { content: out } }], usage: { prompt_tokens: 2500, completion_tokens: 150 } };
    else reply = { candidates: [{ content: { parts: [{ text: out }] } }], usageMetadata: { promptTokenCount: 2500, candidatesTokenCount: 150 } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
}).listen(4590, () => console.log('fake AI on :4590'));
