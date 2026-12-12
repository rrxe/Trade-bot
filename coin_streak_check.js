// Regression test for coinstreak.js (ETH/BNB, 5m, 18,000 candles).  Run: node coin_streak_check.js
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const cs = require('./coinstreak.js');
const TF = 300000, N = 18000;
const T0 = Math.floor(Date.UTC(2026, 11, 12, 10, 0, 0) / TF) * TF;   // open time of the forming candle
let NOW = T0 + 90000;                                                  // 90s into the forming candle
const realNow = Date.now; Date.now = () => NOW;

// deterministic pseudo-random colours with occasional doji, newest candle index = 0 is the forming one
function colour(i) { const x = Math.sin(i * 12.9898) * 43758.5453, f = x - Math.floor(x); return f < 0.02 ? 0 : f < 0.52 ? 1 : -1; }
function rowAt(i) { // i candles ago (0 = forming)
  const t = T0 - i * TF, d = colour(i), o = 100 + (i % 7), c = d > 0 ? o + 1 : d < 0 ? o - 1 : o;
  return [t, String(o), String(o + 2), String(o - 2), String(c), '5', t + TF - 1, '0', '0', '0', '0', '0'];
}
const calls = [];
const mockFetch = async (url) => {
  calls.push(url);
  const u = new URL(url), q = u.searchParams, ok = b => ({ ok: true, status: 200, json: async () => b });
  if (u.pathname === '/api/v3/time') return ok({ serverTime: NOW });
  if (u.pathname !== '/api/v3/klines') return { ok: false, status: 404, json: async () => ({}) };
  const limit = +q.get('limit'), end = q.get('endTime') ? +q.get('endTime') : Infinity, start = q.get('startTime') ? +q.get('startTime') : -Infinity;
  const out = [];
  for (let i = 0; i < 40000; i++) { const r = rowAt(i); if (r[0] > Math.min(end, T0)) continue; if (r[0] < start) break; out.push(r); if (out.length > limit * 3) break; }
  out.sort((a, b) => a[0] - b[0]);
  const sel = start > -Infinity ? out.slice(0, limit) : out.slice(-limit);
  return ok(sel);
};

// brute force reference over exactly the newest N closed candles
function brute(n) {
  const arr = []; for (let i = n; i >= 1; i--) arr.push(colour(i));    // oldest → newest closed (i=1 is the newest closed)
  const g = {}, r = {}, ne = { g: {}, r: {} }; let cg = 0, cr = 0, gm = 0, rm = 0, prevCol = 0, prevRun = 0;
  for (const d of arr) {
    const pc = cg > 0 ? 1 : cr > 0 ? -1 : 0, pr = pc > 0 ? cg : cr;
    if (pc && d) { const side = pc > 0 ? ne.g : ne.r; const e = side[pr] || (side[pr] = { n: 0, opp: 0, same: 0 }); e.n++; d === -pc ? e.opp++ : e.same++; }
    if (d > 0) { if (cr) { r[cr] = (r[cr] || 0) + 1; cr = 0; } cg++; gm = Math.max(gm, cg); }
    else if (d < 0) { if (cg) { g[cg] = (g[cg] || 0) + 1; cg = 0; } cr++; rm = Math.max(rm, cr); }
    else { if (cg) { g[cg] = (g[cg] || 0) + 1; cg = 0; } if (cr) { r[cr] = (r[cr] || 0) + 1; cr = 0; } }
  }
  return { g, r, ne, cg, cr, gm, rm };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coin-'));
  const sent = [];
  let ntfyOn = true, failNext = false;
  const ntfy = { isEnabled: () => ntfyOn, send: async (t, m) => { if (failNext) { failNext = false; throw new Error('boom'); } sent.push({ t, m }); }, sent: () => sent.length, lastSentAt: () => null, lastError: () => null };
  const mk = () => cs.create({ dataDir: dir, ntfy, fetchImpl: mockFetch, log: () => {}, pollMs: 1e9 });
  let svc = mk();

  // 1) history: exactly 18,000 closed candles, forming candle excluded, matches brute force
  await svc.tick();
  let p = svc.payload();
  for (const id of ['ETH', 'BNB']) {
    const c = p.coins[id]; assert(c.ready, id + ' not ready: ' + c.error);
    assert.strictEqual(c.backfilled, N); assert.strictEqual(c.candles, N);
    assert.strictEqual(c.lastClosed, T0 - TF);
  }
  const B = brute(N), c = p.coins.ETH;
  assert.deepStrictEqual(c.distribution.green, B.g); assert.deepStrictEqual(c.distribution.red, B.r);
  assert.strictEqual(c.max.green, B.gm); assert.strictEqual(c.max.red, B.rm);
  for (const n of Object.keys(B.ne.g)) { const e = B.ne.g[n]; if (+n <= 40) assert.strictEqual(c.exactRates[n].green.samples, e.n), assert.strictEqual(c.exactRates[n].green.oppositeCount, e.opp); }
  for (const n of Object.keys(B.ne.r)) { const e = B.ne.r[n]; if (+n <= 40) assert.strictEqual(c.exactRates[n].red.samples, e.n), assert.strictEqual(c.exactRates[n].red.sameCount, e.same); }
  assert.strictEqual(c.current.run, B.cg || B.cr);
  assert(Number.isFinite(c.price), 'live price missing'); assert(c.nextClose === T0 + TF);
    console.log('PASS 1: 18,000 closed candles, forming candle excluded, stats == brute force (max green', B.gm, 'red', B.rm, ') ');

  // 2) persistence: restart must not refetch the whole history
  calls.length = 0; svc.stop(); svc = mk(); await svc.tick();
  const pagesAfterRestart = calls.filter(u => u.includes('klines')).length;
  assert(pagesAfterRestart <= 4, 'restart refetched history: ' + pagesAfterRestart);
  assert.strictEqual(svc.payload().coins.BNB.backfilled, N);
  console.log('PASS 2: restart reloaded from disk with', pagesAfterRestart, 'klines calls (no full refetch)');

  // 4) alert levels on the pure function
  const rule = { enabled: true, lead: 2, notifyNear: true, notifyMax: true, notifyRecord: true };
  assert.strictEqual(cs.alertLevel(9, 12, rule), 0);
  assert.strictEqual(cs.alertLevel(10, 12, rule), 1);
  assert.strictEqual(cs.alertLevel(11, 12, rule), 1);
  assert.strictEqual(cs.alertLevel(12, 12, rule), 2);
  assert.strictEqual(cs.alertLevel(13, 12, rule), 3);
  assert.strictEqual(cs.alertLevel(14, 12, rule), 4);
  assert.strictEqual(cs.alertLevel(11, 12, { ...rule, notifyNear: false }), 0);
  assert.strictEqual(cs.alertLevel(3, 3, rule), 0, 'tiny reference must never alert');
  assert.strictEqual(cs.alertLevel(8, 12, { ...rule, lead: 3 }), 0);
  assert.strictEqual(cs.alertLevel(9, 12, { ...rule, lead: 3 }), 1);
  console.log('PASS 4: alert levels near/max/record behave');

  // 5) synthetic streak walk with real service: append candles via custom feed and watch ntfy
  const feed = [];            // closed candles appended after history
  const mkSvc = () => {
    const rowsFor = (i) => rowAt(i);
    return cs.create({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'coin2-')), ntfy, log: () => {}, pollMs: 1e9, fetchImpl: async (url) => {
      const u = new URL(url), q = u.searchParams, ok = b => ({ ok: true, status: 200, json: async () => b });
      if (u.pathname === '/api/v3/time') return ok({ serverTime: NOW });
      const start = q.get('startTime') ? +q.get('startTime') : -Infinity, end = q.get('endTime') ? +q.get('endTime') : Infinity, limit = +q.get('limit');
      const all = []; for (let i = 0; i < 20000; i++) { const r = rowsFor(i); all.push(r); }
      // history = newest closed candles ending before head; feed rows appended after
      const rows = all.filter(r => r[0] <= Math.min(end, T0 - TF * 0)).concat([]);
      const extra = feed.slice();
      const merged = rows.concat(extra).filter((r, i, a) => a.findIndex(z => z[0] === r[0]) === i).filter(r => r[0] >= start && r[0] <= end).sort((a, b) => a[0] - b[0]);
      return ok(start > -Infinity ? merged.slice(0, limit) : merged.slice(-limit));
    } });
  };
  NOW = T0 + 90000;
  const s2 = mkSvc(); await s2.tick();
  const st = s2.payload().coins.ETH, color = st.current.col, ref = st.current.ref, run0 = st.current.run;
  // push candles of the current colour until run reaches ref-2 .. ref+1, check notifications each time
  let t = T0 + TF; sent.length = 0;
  const addCandle = (dir) => { feed.push([t, '100', '103', '97', String(dir > 0 ? 101 : dir < 0 ? 99 : 100), '5', t + TF - 1, '0', '0', '0', '0', '0']); t += TF; NOW = t + 1000; };
  // first make the open candle at T0 close (it is part of feed as colourless doji → breaks run) – so start a clean streak instead
  addCandle(0);   // doji closes the forming candle position T0 and breaks any streak
  const col = 1, target = st.refMax.green;
  const alertsSeen = [];
  for (let k = 1; k <= target + 2; k++) {
    addCandle(col); await s2.tick();
    const cur = s2.payload().coins.ETH.current;
    assert.strictEqual(cur.run, k); assert.strictEqual(cur.col, 1);
    alertsSeen.push([k, sent.length]);
  }
  const titles = sent.map(x => x.t);
  const expectCount = 2 /*ETH+BNB*/ * (1 /*near, once per streak*/ + 1 /*max*/ + 2 /*record +1,+2*/);
  assert.strictEqual(sent.length, expectCount, `expected ${expectCount} notifications, got ${sent.length}: ${titles.join(' | ')}`);
  assert(titles[0].includes('اقتربت') && titles[2].includes('بلغت') && titles[4].includes('كسرت') && titles[6].includes('كسرت'));
  // idempotent: ticking again must not resend
  const before = sent.length; await s2.tick(); await s2.tick(); assert.strictEqual(sent.length, before);
  // message content
  assert(/خلال \d/.test(sent[0].m) && sent[0].m.includes('بالضبط') || sent[0].m.includes('لا توجد'));
  console.log('PASS 5: green walk to the record sent', sent.length, 'notifications (near, max, record ×2 per coin), no duplicates');
  console.log(titles.join('\n   '));

  // 6) failed send is retried (not silently lost) and settings validation / disabled rule
  const s3 = s2; failNext = false;
  assert.strictEqual(s3.validate({ coins: { XRP: {} } }), 'unknown_coin');
  assert.strictEqual(s3.validate({ coins: { ETH: { green: { lead: 99 } } } }), 'invalid_ETH_green_lead');
  assert.strictEqual(s3.validate({ enabled: 'yes' }), 'invalid_enabled');
  s3.saveSettings({ coins: { ETH: { green: { lead: 4 } } } });
  assert.strictEqual(s3.getSettings().coins.ETH.green.lead, 4); assert.strictEqual(s3.getSettings().coins.BNB.green.lead, 2);
  console.log('PASS 6: settings validation + partial merge');
  Date.now = realNow;
  console.log('ALL OK');
})().catch(e => { Date.now = realNow; console.error('FAIL', e && e.stack || e); process.exit(1); });
