"use strict";
/*
 * ستريك العملات (ETH و BNB) — إطار 5 دقائق فقط، آخر 18,000 شمعة مغلقة.
 * وحدة مستقلة تماماً: لا تلمس الماستر ولا المحللين ولا حالة BTC.
 *  - تحمّل التاريخ من Binance على دفعات 1000 شمعة، ثم تتابع كل شمعة تُغلق.
 *  - تحسب أطول سلسلة خضراء وحمراء، والسلسلة الحالية، ونتيجة الشمعة التالية بعد كل طول بالضبط.
 *  - تُرسل تنبيهات ntfy عند الاقتراب من الرقم القياسي، عند بلوغه، وعند كسره (شموع مغلقة فقط).
 *  - الدوجي (إغلاق = افتتاح) يقطع السلسلة ولا يدخل في العينة.
 */
const fs = require("fs");
const path = require("path");

const COINS = [
  { id: "ETH", symbol: "ETHUSDT", name: "ETH" },
  { id: "BNB", symbol: "BNBUSDT", name: "BNB" }
];
const TF = "5m";
const TF_MS = 5 * 60 * 1000;
const TARGET_N = 18000;
const MAX_LEN = 40;
const MAX_PAGES = 24;          // 18 دفعة تكفي؛ الباقي احتياط لشمعة جارية أو تكرارات
const SCHEMA = 1;
const REST_HOSTS = ["https://api.binance.com", "https://api-gcp.binance.com", "https://data-api.binance.vision"];

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

/* ---------- منطق الستريك (نفس تعريف الصفحة الرئيسية: الدوجي يقطع) ---------- */
function skNew() {
  return { schema: SCHEMA, g: {}, r: {}, nextExact: { g: {}, r: {} }, greenN: 0, redN: 0, dojiN: 0,
    gm: 0, rm: 0, gmAt: 0, rmAt: 0, cg: 0, cr: 0, st: 0, last: 0, N: 0, bf: 0, price: null };
}
function skAdd(sk, k) {
  if (!k || k.t <= sk.last) return;
  const dir = k.c > k.o ? 1 : k.c < k.o ? -1 : 0;
  if (dir > 0) sk.greenN++; else if (dir < 0) sk.redN++; else sk.dojiN++;
  const prevCol = sk.cg > 0 ? 1 : sk.cr > 0 ? -1 : 0, prevRun = prevCol > 0 ? sk.cg : sk.cr;
  if (prevCol && dir && prevRun) {
    const side = prevCol > 0 ? sk.nextExact.g : sk.nextExact.r;
    const e = side[prevRun] || (side[prevRun] = { n: 0, opp: 0, same: 0 });
    e.n++;
    if (dir === -prevCol) e.opp++; else e.same++;
  }
  sk.last = k.t; sk.N++;
  if (dir > 0) {
    if (sk.cr) { sk.r[sk.cr] = (sk.r[sk.cr] || 0) + 1; sk.cr = 0; }
    if (!sk.cg) sk.st = k.t;
    sk.cg++;
    if (sk.cg > sk.gm) { sk.gm = sk.cg; sk.gmAt = sk.st; }
  } else if (dir < 0) {
    if (sk.cg) { sk.g[sk.cg] = (sk.g[sk.cg] || 0) + 1; sk.cg = 0; }
    if (!sk.cr) sk.st = k.t;
    sk.cr++;
    if (sk.cr > sk.rm) { sk.rm = sk.cr; sk.rmAt = sk.st; }
  } else {
    if (sk.cg) { sk.g[sk.cg] = (sk.g[sk.cg] || 0) + 1; sk.cg = 0; }
    if (sk.cr) { sk.r[sk.cr] = (sk.r[sk.cr] || 0) + 1; sk.cr = 0; }
  }
}
/* أطول سلسلة سابقة مكتملة (بدون السلسلة الجارية) = مرجع التنبيه */
function completedMax(dist) {
  let m = 0;
  for (const k of Object.keys(dist)) { const n = +k; if (n > m && dist[k] > 0) m = n; }
  return m;
}

/* ---------- الإعدادات ---------- */
const RULE_DEFAULT = { enabled: true, lead: 2, notifyNear: true, notifyMax: true, notifyRecord: true };
function normRule(raw, fb = RULE_DEFAULT) {
  const r = isObject(raw) ? raw : {};
  const lead = Number.isFinite(+r.lead) ? Math.min(10, Math.max(0, Math.round(+r.lead))) : fb.lead;
  const b = (v, d) => typeof v === "boolean" ? v : d;
  return { enabled: b(r.enabled, fb.enabled), lead, notifyNear: b(r.notifyNear, fb.notifyNear), notifyMax: b(r.notifyMax, fb.notifyMax), notifyRecord: b(r.notifyRecord, fb.notifyRecord) };
}
function normSettings(raw) {
  const v = isObject(raw) ? raw : {}, cs = isObject(v.coins) ? v.coins : {}, coins = {};
  for (const c of COINS) {
    const x = isObject(cs[c.id]) ? cs[c.id] : {};
    coins[c.id] = { enabled: typeof x.enabled === "boolean" ? x.enabled : true, green: normRule(x.green), red: normRule(x.red) };
  }
  return { enabled: typeof v.enabled === "boolean" ? v.enabled : true, coins };
}
/* 0 = لا تنبيه، 1 = اقتراب، 2 = بلوغ الرقم القياسي، 3+ = كسر الرقم القياسي (3 + عدد الشموع الزائدة) */
function alertLevel(run, ref, rule) {
  if (!rule || !rule.enabled || !Number.isFinite(run) || ref < 4) return 0;
  if (run > ref) return rule.notifyRecord ? 3 + (run - ref - 1) : 0;
  if (run === ref) return rule.notifyMax ? 2 : 0;
  if (rule.notifyNear && rule.lead > 0 && run >= ref - rule.lead) return 1;
  return 0;
}

/* ---------- الوحدة ---------- */
function create({ dataDir, log = () => {}, ntfy = null, fetchImpl = null, pollMs = 10000 }) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const files = id => ({ main: path.join(dataDir, `coin-streak-${id}.json`), tmp: path.join(dataDir, `coin-streak-${id}.json.tmp`) });
  const SETTINGS_FILE = path.join(dataDir, "coin-streak-settings.json"), SETTINGS_TMP = SETTINGS_FILE + ".tmp";
  const FIRED_FILE = path.join(dataDir, "coin-streak-fired.json"), FIRED_TMP = FIRED_FILE + ".tmp";

  const writeAtomic = (file, tmp, text) => {
    const fd = fs.openSync(tmp, "w", 0o600);
    try { fs.writeFileSync(fd, text, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  };
  const readJSON = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };

  let settings = normSettings(readJSON(SETTINGS_FILE));
  const fired = Object.assign(Object.create(null), (() => { const r = readJSON(FIRED_FILE); return isObject(r) ? r : {}; })());
  const failAt = Object.create(null);
  let skew = 0, skewAt = 0, hostIdx = 0, timer = null, stopped = false;
  const st = {};
  for (const c of COINS) st[c.id] = { sk: skNew(), loading: false, pages: 0, error: null, ready: false, busy: false, lastPollAt: 0, lastCloseOpen: null };

  const serverNow = () => Date.now() + skew;

  async function rest(pathAndQuery) {
    let err;
    for (let i = 0; i < REST_HOSTS.length; i++) {
      const host = REST_HOSTS[(hostIdx + i) % REST_HOSTS.length];
      try {
        const res = await doFetch(host + pathAndQuery, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error("HTTP " + res.status);
        hostIdx = (hostIdx + i) % REST_HOSTS.length;
        return await res.json();
      } catch (e) { err = e; }
    }
    throw err;
  }
  async function syncClock() {
    if (Date.now() - skewAt < 60000) return;
    try { const j = await rest("/api/v3/time"); if (j && Number.isFinite(+j.serverTime)) { skew = +j.serverTime - Date.now(); skewAt = Date.now(); } }
    catch (_) { skewAt = Date.now() - 50000; }
  }
  const toCandle = row => ({ t: +row[0], o: +row[1], c: +row[4], ct: +row[6] });
  const isClosed = k => Number.isFinite(k.t) && Number.isFinite(k.ct) && k.ct < serverNow();
  function closedSorted(rows) {
    const by = new Map();
    for (const row of rows) { const k = toCandle(row); if (isClosed(k)) by.set(k.t, k); }
    return [...by.values()].sort((a, b) => a.t - b.t);
  }

  function saveCoin(id) {
    const f = files(id), s = st[id];
    try { writeAtomic(f.main, f.tmp, JSON.stringify({ schema: SCHEMA, target: TARGET_N, tf: TF, sk: s.sk })); }
    catch (e) { log("coin-streak: save failed", id, e.message); }
  }
  function loadCoin(id) {
    const j = readJSON(files(id).main);
    if (!j || j.schema !== SCHEMA || j.tf !== TF || j.target !== TARGET_N || !isObject(j.sk)) return false;
    const sk = j.sk;
    if (sk.schema !== SCHEMA || (sk.bf || 0) < TARGET_N || !sk.last || !isObject(sk.nextExact) || !isObject(sk.nextExact.g) || !isObject(sk.nextExact.r)) return false;
    st[id].sk = sk; st[id].ready = true;
    return true;
  }

  /* تحميل كامل: 18,000 شمعة مغلقة بعد استبعاد الجارية والتكرارات */
  async function backfill(coin) {
    const s = st[coin.id];
    s.loading = true; s.error = null; s.pages = 0;
    try {
      let end = null, all = [], closed = [];
      for (let p = 0; p < MAX_PAGES; p++) {
        const a = await rest(`/api/v3/klines?symbol=${coin.symbol}&interval=${TF}&limit=1000` + (end !== null ? `&endTime=${end}` : ""));
        if (!Array.isArray(a) || !a.length) throw new Error("empty_history_page");
        all = a.concat(all); end = Number(a[0][0]) - 1; s.pages = p + 1;
        closed = closedSorted(all);
        if (closed.length >= TARGET_N) break;
      }
      closed = closed.slice(-TARGET_N);
      if (closed.length < TARGET_N) throw new Error(`history_incomplete_${closed.length}_${TARGET_N}`);
      const sk = skNew();
      for (const k of closed) skAdd(sk, k);
      sk.bf = closed.length;
      s.sk = sk; s.ready = true; s.loading = false;
      saveCoin(coin.id);
      log("coin-streak: history loaded", coin.id, closed.length);
    } catch (e) {
      s.loading = false; s.error = String(e && e.message || e).slice(0, 160);
      log("coin-streak: backfill failed", coin.id, s.error);
    }
  }

  /* متابعة: كل شمعة أُغلقت منذ آخر شمعة معروفة (تعوّض أي انقطاع) */
  async function follow(coin) {
    const s = st[coin.id];
    for (let guard = 0; guard < 25; guard++) {
      const a = await rest(`/api/v3/klines?symbol=${coin.symbol}&interval=${TF}&limit=1000&startTime=${s.sk.last + TF_MS}`);
      if (!Array.isArray(a) || !a.length) return;
      const live = toCandle(a[a.length - 1]);
      if (Number.isFinite(live.c)) s.sk.price = live.c;
      s.lastCloseOpen = Number.isFinite(live.t) ? live.t + TF_MS : null;
      const closed = closedSorted(a);
      let added = 0;
      for (const k of closed) if (k.t > s.sk.last) { skAdd(s.sk, k); added++; }
      if (added) saveCoin(coin.id);
      if (a.length < 1000) return;
    }
  }

  async function ensure(coin) {
    const s = st[coin.id];
    if (s.busy) return;
    s.busy = true;
    try {
      if (!s.ready) {
        if (!loadCoin(coin.id)) await backfill(coin);
        if (s.ready) {
          try { await follow(coin); s.error = null; } catch (e) { s.error = String(e.message || e).slice(0, 160); }
        }
      } else {
        await follow(coin); s.error = null;
      }
      s.lastPollAt = Date.now();
    } catch (e) {
      s.error = String(e && e.message || e).slice(0, 160);
      log("coin-streak: poll failed", coin.id, s.error);
    } finally { s.busy = false; }
  }

  /* ---------- الحالة للواجهة ---------- */
  const pack = z => ({ samples: z ? z.n : 0, opposite: z && z.n ? z.opp / z.n : null, same: z && z.n ? z.same / z.n : null, oppositeCount: z ? z.opp || 0 : 0, sameCount: z ? z.same || 0 : 0 });
  function statusOf(coin) {
    const s = st[coin.id], sk = s.sk;
    const base = { id: coin.id, symbol: coin.symbol, name: coin.name, tf: TF, target: TARGET_N, ready: false, loading: s.loading, pages: s.pages, totalPages: Math.ceil(TARGET_N / 1000) + 1, backfilled: sk.bf || 0, error: s.error };
    if (!s.ready) return base;
    const col = sk.cg > 0 ? 1 : sk.cr > 0 ? -1 : 0, run = col > 0 ? sk.cg : col < 0 ? sk.cr : 0;
    const refG = completedMax(sk.g), refR = completedMax(sk.r);
    let current = null;
    if (col) {
      const ref = col > 0 ? refG : refR, dist = col > 0 ? sk.g : sk.r, side = col > 0 ? sk.nextExact.g : sk.nextExact.r;
      const eh = side[run];
      current = { col, run, ref, remaining: Math.max(0, ref - run), isRecord: run > ref, start: sk.st,
        refOccurrences: dist[ref] || 0, runOccurrences: dist[run] || 0,
        exactN: eh ? eh.n : 0, exactOpp: eh && eh.n ? eh.opp / eh.n : null, exactSame: eh && eh.n ? eh.same / eh.n : null,
        exactOppCount: eh ? eh.opp : 0, exactSameCount: eh ? eh.same : 0 };
    }
    const exactRates = {};
    for (let n = 1; n <= MAX_LEN; n++) exactRates[n] = { green: pack(sk.nextExact.g[n]), red: pack(sk.nextExact.r[n]) };
    const nd = (sk.greenN || 0) + (sk.redN || 0);
    return Object.assign(base, {
      ready: true,
      candles: sk.N, lastClosed: sk.last, nextClose: s.lastCloseOpen, price: sk.price,
      spanDays: +(sk.bf * TF_MS / 86400000).toFixed(1),
      max: { green: sk.gm, red: sk.rm }, maxAt: { green: sk.gmAt, red: sk.rmAt },
      refMax: { green: refG, red: refR },
      maxOccurrences: { green: sk.g[sk.gm] || 0, red: sk.r[sk.rm] || 0 },
      current,
      baseRates: { green: nd ? sk.redN / nd : null, red: nd ? sk.greenN / nd : null },
      baseCounts: { green: sk.greenN, red: sk.redN, doji: sk.dojiN },
      distribution: { green: sk.g, red: sk.r }, exactRates, maxLength: MAX_LEN
    });
  }
  function payload() {
    const coins = {};
    for (const c of COINS) coins[c.id] = statusOf(c);
    return { now: Date.now(), tf: TF, target: TARGET_N, coins, settings,
      ntfy: ntfy ? { enabled: ntfy.isEnabled(), sent: ntfy.sent(), lastSentAt: ntfy.lastSentAt(), lastError: ntfy.lastError() } : { enabled: false } };
  }

  /* ---------- التنبيهات ---------- */
  const unit = n => n === 1 ? "شمعة" : n === 2 ? "شمعتان" : n >= 3 && n <= 10 ? "شموع" : "شمعة";
  const nf = (v, d = 1) => Number(v).toLocaleString("en-US", { maximumFractionDigits: d });
  async function alertTick() {
    if (!ntfy || !ntfy.isEnabled() || !settings.enabled) return;
    for (const coin of COINS) {
      const cfg = settings.coins[coin.id], s = st[coin.id];
      if (!cfg.enabled || !s.ready || s.busy) continue;
      const sk = s.sk, col = sk.cg > 0 ? 1 : sk.cr > 0 ? -1 : 0;
      if (!col) continue;
      const run = col > 0 ? sk.cg : sk.cr, rule = col > 0 ? cfg.green : cfg.red;
      const ref = completedMax(col > 0 ? sk.g : sk.r);
      const lvl = alertLevel(run, ref, rule);
      if (!lvl) continue;
      const key = `${coin.id}:${col}`, id = String(sk.st), prev = fired[key];
      if (prev && prev.id === id && prev.lvl >= lvl) continue;
      if (Date.now() - (failAt[key] || 0) < 10000) continue;
      fired[key] = { id, lvl, at: Date.now() };
      const nm = col > 0 ? "خضراء" : "حمراء", opp = col > 0 ? "حمراء" : "خضراء";
      const em = col > 0 ? "🟢" : "🔴";
      const left = ref - run;
      const title = lvl === 1 ? `${em} ${coin.name} اقتربت من الرقم القياسي · ${run}/${ref} ${nm}`
        : lvl === 2 ? `🎯${em} ${coin.name} بلغت الرقم القياسي · ${run} ${unit(run)} ${nm}`
        : `🚨${em} ${coin.name} كسرت الرقم القياسي · ${run} شمعة ${nm}`;
      const lines = [];
      lines.push(lvl === 1 ? `السلسلة ${run} شمعة ${nm}؛ بقي ${left} ${unit(left)} للوصول إلى الرقم القياسي ${ref}.`
        : lvl === 2 ? `السلسلة الحالية ${run} شمعة ${nm} تساوي أطول سلسلة في آخر ${nf(sk.bf, 0)} شمعة (5 دقائق).`
        : `السلسلة الحالية ${run} شمعة ${nm}، أكبر من الرقم القياسي السابق ${ref}.`);
      const occ = (col > 0 ? sk.g : sk.r)[ref] || 0;
      lines.push(`أطول سلسلة سابقة: ${ref} (تكررت ${occ} ${occ === 1 ? "مرة" : "مرات"}) خلال ${nf(sk.bf * TF_MS / 86400000, 1)} يوماً.`);
      const eh = (col > 0 ? sk.nextExact.g : sk.nextExact.r)[run];
      if (eh && eh.n > 0) lines.push(`بعد ${run} ${unit(run)} ${nm} بالضبط: استمر اللون ${(eh.same / eh.n * 100).toFixed(1)}% (${eh.same}/${eh.n})، وانعكس إلى ${opp} ${(eh.opp / eh.n * 100).toFixed(1)}% (${eh.opp}/${eh.n}).`);
      else lines.push(`لا توجد حالات تاريخية مكتملة بعد ${run} ${unit(run)} ${nm} بالضبط.`);
      if (Number.isFinite(sk.price)) lines.push(`${coin.name} ${nf(sk.price, 4)}`);
      lines.push("قراءة تاريخية وليست توصية تداول.");
      try {
        await ntfy.send(title, lines.join("\n"), lvl >= 2 ? 5 : 4, [col > 0 ? "green_circle" : "red_circle"]);
        persistFired();
        log("coin-streak: ntfy sent", key, run, "/", ref, "level", lvl);
      } catch (e) {
        if (prev) fired[key] = prev; else delete fired[key];
        failAt[key] = Date.now();
        log("coin-streak: ntfy failed", e.message);
      }
    }
  }
  function persistFired() {
    const cutoff = Date.now() - 45 * 86400000;
    for (const [k, v] of Object.entries(fired)) if (!v || !Number.isFinite(+v.at) || +v.at < cutoff) delete fired[k];
    try { writeAtomic(FIRED_FILE, FIRED_TMP, JSON.stringify(fired)); } catch (e) { log("coin-streak: fired save failed", e.message); }
  }

  /* ---------- الإعدادات من الواجهة ---------- */
  function validate(input) {
    if (!isObject(input)) return "invalid_body";
    if (input.enabled != null && typeof input.enabled !== "boolean") return "invalid_enabled";
    if (input.coins != null) {
      if (!isObject(input.coins)) return "invalid_coins";
      for (const [id, cfg] of Object.entries(input.coins)) {
        if (!COINS.some(c => c.id === id)) return "unknown_coin";
        if (!isObject(cfg)) return `invalid_${id}`;
        if (cfg.enabled != null && typeof cfg.enabled !== "boolean") return `invalid_${id}_enabled`;
        for (const col of ["green", "red"]) {
          const r = cfg[col]; if (r == null) continue;
          if (!isObject(r)) return `invalid_${id}_${col}`;
          if (r.lead != null && (!Number.isInteger(+r.lead) || +r.lead < 0 || +r.lead > 10)) return `invalid_${id}_${col}_lead`;
          for (const f of ["enabled", "notifyNear", "notifyMax", "notifyRecord"]) if (r[f] != null && typeof r[f] !== "boolean") return `invalid_${id}_${col}_${f}`;
        }
      }
    }
    return null;
  }
  function saveSettings(input) {
    /* دمج جزئي: ما لم يُرسل يبقى كما هو */
    const merged = { enabled: input.enabled != null ? input.enabled : settings.enabled, coins: {} };
    for (const c of COINS) {
      const cur = settings.coins[c.id], inc = isObject(input.coins) && isObject(input.coins[c.id]) ? input.coins[c.id] : {};
      merged.coins[c.id] = { enabled: inc.enabled != null ? inc.enabled : cur.enabled, green: { ...cur.green, ...(isObject(inc.green) ? inc.green : {}) }, red: { ...cur.red, ...(isObject(inc.red) ? inc.red : {}) } };
    }
    settings = normSettings(merged);
    writeAtomic(SETTINGS_FILE, SETTINGS_TMP, JSON.stringify(settings, null, 2));
    return settings;
  }

  /* ---------- التشغيل ---------- */
  async function tick() {
    if (stopped) return;
    await syncClock();
    await Promise.all(COINS.map(ensure));
    await alertTick();
  }
  function start() {
    if (timer) return;
    const loop = async () => {
      try { await tick(); } catch (e) { log("coin-streak: tick failed", e && e.message); }
      if (!stopped) { timer = setTimeout(loop, pollMs); if (timer.unref) timer.unref(); }
    };
    timer = setTimeout(loop, 4000); if (timer.unref) timer.unref();
    log("coin-streak: started", COINS.map(c => c.id).join(","), TF, TARGET_N);
  }
  function stop() { stopped = true; if (timer) clearTimeout(timer); }

  return { start, stop, tick, payload, statusOf, validate, saveSettings, getSettings: () => settings, fired, _state: st, COINS };
}

module.exports = { create, skNew, skAdd, completedMax, alertLevel, normSettings, COINS, TARGET_N, TF_MS };
