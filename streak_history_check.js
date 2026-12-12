// Regression test for Binance streak-history pagination/closed-candle selection.
// Run: node tools/streak_history_check.js
const fs = require('fs');
const vm = require('vm');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const match = html.match(/function skSelectClosedHistory\(rows\)\{[\s\S]*?\n\}/);
if (!match) throw new Error('skSelectClosedHistory helper not found in index.html');

const SK_N = 17280;
const INTERVAL = 5 * 60 * 1000;
const now = Date.UTC(2026, 11, 8, 20, 0, 0);
const mkCandle = (k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], ct: +k[6], x: now > +k[6] });
const ctx = { SK_N, mkCandle, Map, Number };
vm.createContext(ctx);
vm.runInContext(match[0] + '\nthis.selectHistory = skSelectClosedHistory;', ctx);

function row(i, openTime, closeTime) {
  const price = 90000 + i;
  return [openTime, String(price), String(price + 2), String(price - 2), String(price + 1), '12', closeTime, '0', '0', '6', '0', '0'];
}

// Mimic the exact failure from the screenshot: the newest row is still open.
const raw = [];
for (let i = 0; i <= SK_N; i++) {
  const t = now - (SK_N - i) * INTERVAL;
  const closeTime = i === SK_N ? now + INTERVAL - 1 : t + INTERVAL - 1;
  raw.push(row(i, t, closeTime));
}
const oldOrder = raw.slice(-SK_N).map(mkCandle).filter(k => k.x);
if (oldOrder.length !== SK_N - 1) throw new Error(`Expected old logic to reproduce ${SK_N - 1}, got ${oldOrder.length}`);

// New order must ignore the open candle first, then select exactly 17,280 closed candles.
const selected = ctx.selectHistory(raw);
if (selected.length !== SK_N) throw new Error(`Expected ${SK_N} closed candles, got ${selected.length}`);
if (selected.some(k => !k.x)) throw new Error('Open candle leaked into history');
if (selected.some((k, i) => i && k.t <= selected[i - 1].t)) throw new Error('History is not strictly sorted');
if (selected.at(-1).t !== raw.at(-2)[0]) throw new Error('Newest selected candle should be the latest closed candle');

// Duplicate boundary row should be deduplicated without losing the target count when one extra old row exists.
const withDuplicate = raw.concat([raw[1234]]);
const deduped = ctx.selectHistory(withDuplicate);
if (deduped.length !== SK_N) throw new Error(`Duplicate handling changed selected count: ${deduped.length}`);
if (new Set(deduped.map(k => k.t)).size !== SK_N) throw new Error('Duplicate timestamps remain');

console.log(`PASS: old logic reproduced ${SK_N - 1}/${SK_N}; new logic selected ${selected.length} closed candles and deduplicated correctly.`);
