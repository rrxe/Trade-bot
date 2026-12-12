// Verifies the ntfy sender used by POST /api/ntfy-test without making a network request.
// Run: node tools/ntfy_test_check.js
const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(__dirname + '/../server.js', 'utf8');
const fn = source.match(/async function ntfySend\([\s\S]*?\n\}/);
if (!fn) throw new Error('ntfySend function missing');
let captured = null;
const ctx = {
  NTFY_TOPIC: 'test-topic',
  NTFY_SERVER: 'https://ntfy.sh',
  NTFY_TOKEN: 'token-123',
  NTFY_CLICK: 'https://example.test',
  ntfy: { sent: 0, lastSentAt: null, lastError: 'old-error' },
  fetch: async (url, options) => {
    captured = { url, options };
    return { ok: true, text: async () => '' };
  },
  AbortSignal,
  Date,
  JSON,
  Error
};
vm.createContext(ctx);
(async () => {
  vm.runInContext(fn[0] + '\nthis.send = ntfySend;', ctx);
  await ctx.send('✅ اختبار ntfy', 'رسالة اختبار', 3, ['white_check_mark']);
  if (!captured || captured.url !== 'https://ntfy.sh') throw new Error('Wrong ntfy server');
  if (captured.options.method !== 'POST') throw new Error('ntfy must use POST');
  if (captured.options.headers.Authorization !== 'Bearer token-123') throw new Error('Bearer token missing');
  const payload = JSON.parse(captured.options.body);
  if (payload.topic !== 'test-topic' || payload.title !== '✅ اختبار ntfy' || payload.message !== 'رسالة اختبار') {
    throw new Error('Test notification payload mismatch');
  }
  if (payload.click !== 'https://example.test') throw new Error('Configured click URL missing');
  if (ctx.ntfy.sent !== 1 || !ctx.ntfy.lastSentAt || ctx.ntfy.lastError !== null) throw new Error('Send status was not updated');
  if (!source.includes('url.pathname === "/api/ntfy-test"') || !source.includes('await ntfySend("✅ اختبار ntfy"')) {
    throw new Error('Test endpoint is not connected to the real ntfy sender');
  }
  console.log('PASS: ntfy test endpoint is wired to a real server-side POST with topic, auth, and status handling.');
})().catch(error => { console.error(error); process.exitCode = 1; });
