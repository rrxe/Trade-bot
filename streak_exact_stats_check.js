// Regression test for exact-N streak continuation/reversal statistics only.
// Run: node tools/streak_exact_stats_check.js
const fs = require('fs');
const vm = require('vm');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const newMatch = html.match(/function skNew\(\)\{[\s\S]*?\n\}/);
const addMatch = html.match(/function skAdd\(sk,k\)\{[\s\S]*?\n\}/);
const statusMatch = html.match(/function skStatus\(m\)\{[\s\S]*?\n\}/);
if (!newMatch || !addMatch || !statusMatch) throw new Error('Streak model functions were not found');
const ctx = { SK_PAGES: 19, Math, Object };
vm.createContext(ctx);
vm.runInContext(newMatch[0] + '\n' + addMatch[0] + '\n' + statusMatch[0] + '\nthis.newSk=skNew;this.addSk=skAdd;this.statusSk=skStatus;', ctx);
const sk = ctx.newSk();
let t = 1;
function candle(dir) {
  const o = 100;
  const c = dir > 0 ? 101 : dir < 0 ? 99 : 100;
  ctx.addSk(sk, { x: true, t: t++, o, c });
}
function run(dir, n) { for (let i = 0; i < n; i++) candle(dir); }

// Exactly six green, then green: the seventh candle continues the run.
run(1, 6); candle(1);
// At exactly seven green, red reverses the run.
candle(-1);
// A second exactly-six green sequence reverses on the next candle.
candle(0); run(1, 6); candle(-1);
// Exactly seven red, then green: red run reverses.
candle(0); run(-1, 7); candle(1);
// Doji after an exact length must be excluded rather than counted as a reversal.
candle(0); run(1, 6); candle(0);

const green6 = sk.nextExact.g[6];
if (!green6 || green6.n !== 2 || green6.same !== 1 || green6.opp !== 1) {
  throw new Error(`Exact-6 green mismatch: ${JSON.stringify(green6)}`);
}
const green7 = sk.nextExact.g[7];
if (!green7 || green7.n !== 1 || green7.opp !== 1 || green7.same !== 0) {
  throw new Error(`Exact-7 green mismatch: ${JSON.stringify(green7)}`);
}
const red7 = sk.nextExact.r[7];
if (!red7 || red7.n !== 1 || red7.opp !== 1 || red7.same !== 0) {
  throw new Error(`Exact-7 red mismatch: ${JSON.stringify(red7)}`);
}
if (sk.next !== undefined) throw new Error('Legacy N-or-more buckets should not exist');
if (sk.nextExactVersion !== 3) throw new Error('Exact-only schema version should be 3');
if (sk.dojiN !== 4) throw new Error(`Expected 4 dojis, got ${sk.dojiN}`);
// Leave a live exact-six streak so skStatus can expose its exact-six history.
run(1, 6);

sk.N = 200; // bypass the production minimum-history guard for this focused unit test
const live = ctx.statusSk({ sk, n1: {} });
if (!live || live.exactN !== 2 || live.exactSameCount !== 1 || live.exactOppCount !== 1) {
  throw new Error(`Current exact-length stats mismatch: ${JSON.stringify(live)}`);
}
if (Math.abs(live.exactSame - 0.5) > 1e-9 || Math.abs(live.exactOpp - 0.5) > 1e-9) {
  throw new Error(`Exact-length percentages mismatch: ${JSON.stringify(live)}`);
}
console.log('PASS: exact-N continuation, exact-N reversal, doji exclusion, and no aggregated buckets.');
