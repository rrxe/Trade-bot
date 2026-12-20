"use strict";
/*
 * رهان وهمي على الشمعة الجاية: الماستر مقابل المحللين.
 *  - لكل إطار زمني محفظتان وهميتان بـ 10$: «الماستر» و«المحللون» (بدون الماستر).
 *  - عند قفل توقع الشمعة الجاية في المحرك، يراهن كل طرف على اتجاهه (صعود/هبوط):
 *      رهان أعلى = 2$ (إشارة قوية)، متوسط = 1$ (أي إشارة أخرى).
 *  - كل 1$ يربح 0.92$ صافياً عند الفوز (يعود 1.92$)، ويخسر الرهان كاملاً عند الخطأ.
 *  - الدوجي (إغلاق = افتتاح) أو شمعة مفقودة: يُرد الرهان بلا ربح ولا خسارة.
 *  - وحدة مستقلة: لا تغيّر المحرك ولا التعلّم؛ تقرأ التوقع المقفل فقط (S.pending) وتحفظ دفترها في ملف خاص.
 * كل المبالغ تُحسب بالسنتات (أعداد صحيحة) لتجنب أخطاء الفاصلة العائمة.
 */
const fs = require("fs");
const path = require("path");

const TFLIST = ["5m", "15m"];     // الرهان على 5 و15 دقيقة فقط
const WHO = ["master", "analysts"];
const START_CENTS = 1000;          // 10$
const STAKE_HIGH = 2;              // دولار
const STAKE_MID = 1;               // دولار
const PAYOUT_PCT = 92;             // ربح صافٍ لكل 1$ = 0.92$
const SCHEMA = 1;
const LOG_MAX = 600;
const ROUNDS_MAX = 30;
const RECENT_MAX = 30;
const PRE_MS = 4000;               // الرهان يُوضع في آخر 4 ثوانٍ قبل بداية الشمعة (من قراءة الشمعة الجاية الحية)

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const clampNum = (v, d, lo, hi) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const dirName = d => (d > 0 ? "up" : "down");

function configFromEnv(env = process.env) {
  const cfg = {
    enabled: env.BET_ENABLED !== "0",
    masterHigh: clampNum(env.BET_MASTER_HIGH, 0.045, 0.001, 0.5),     // |p-0.5| للماستر ≥ هذا = رهان 2$
    masterMin: clampNum(env.BET_MASTER_MIN, 0, 0, 0.5),              // أقل ميل يراهن عنده الماستر (0 = دائماً)
    analystsHigh: clampNum(env.BET_ANALYSTS_HIGH, 0.40, 0.001, 1),   // قوة إجماع المحللين ≥ هذا = رهان 2$
    analystsMin: clampNum(env.BET_ANALYSTS_MIN, 0, 0, 1)             // أقل قوة يراهن عندها المحللون (فوق عتبة الاتجاه)
  };
  if (cfg.masterMin > cfg.masterHigh) cfg.masterMin = cfg.masterHigh;
  if (cfg.analystsMin > cfg.analystsHigh) cfg.analystsMin = cfg.analystsHigh;
  return cfg;
}

function walletNew() {
  return { cents: START_CENTS, bets: 0, wins: 0, losses: 0, pushes: 0, skipped: 0, stakedC: 0, pnlC: 0, peakC: START_CENTS, lowC: START_CENTS, streak: 0, recent: "" };
}
function tfNew() { return { master: walletNew(), analysts: walletNew(), open: null, next: null, lastId: 0 }; }
function stateNew(now = Date.now()) {
  const tfs = {};
  for (const tf of TFLIST) tfs[tf] = tfNew();
  return { schema: SCHEMA, startedAt: now, tfs, log: [], rounds: [] };
}
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function normWallet(raw) {
  const w = walletNew(), r = isObject(raw) ? raw : {};
  for (const k of ["cents", "bets", "wins", "losses", "pushes", "skipped", "stakedC", "pnlC", "peakC", "lowC", "streak"]) w[k] = Math.round(num(r[k], w[k]));
  w.recent = typeof r.recent === "string" ? r.recent.replace(/[^WLPV]/g, "").slice(-RECENT_MAX) : "";
  return w;
}
function normBet(raw) {
  if (!isObject(raw)) return null;
  const dir = Number(raw.dir) > 0 ? 1 : Number(raw.dir) < 0 ? -1 : 0, stake = Math.round(num(raw.stake));
  if (!dir || stake < 1) return null;
  return { dir, stake, tier: raw.tier === "high" ? "high" : "mid", edge: num(raw.edge), p0: Number.isFinite(+raw.p0) ? +raw.p0 : null };
}
function normState(raw) {
  const s = stateNew(), r = isObject(raw) ? raw : {};
  s.startedAt = num(r.startedAt, s.startedAt) || s.startedAt;
  for (const tf of TFLIST) {
    const t = isObject(r.tfs) && isObject(r.tfs[tf]) ? r.tfs[tf] : {};
    s.tfs[tf].master = normWallet(t.master);
    s.tfs[tf].analysts = normWallet(t.analysts);
    s.tfs[tf].lastId = Math.round(num(t.lastId));
    for (const slot of ["open", "next"]) {
      const o = isObject(t[slot]) ? t[slot] : null;
      if (o && Number.isFinite(+o.id) && +o.id > 0) {
        s.tfs[tf][slot] = { id: +o.id, at: num(o.at), master: normBet(o.master), analysts: normBet(o.analysts) };
      }
    }
  }
  s.log = Array.isArray(r.log) ? r.log.filter(isObject).slice(-LOG_MAX) : [];
  s.rounds = Array.isArray(r.rounds) ? r.rounds.filter(isObject).slice(-ROUNDS_MAX) : [];
  return s;
}

/* ---------- قرار كل طرف من التوقع المقفل ---------- */
function decide(who, p, cfg) {
  if (!p) return null;
  if (who === "master") {
    const mp = p.mp;
    if (typeof mp !== "number" || !Number.isFinite(mp)) return null;      // الماستر ما زال يتعلّم أو صامت
    const dir = mp > 0.5 ? 1 : mp < 0.5 ? -1 : 0;
    const edge = Math.abs(mp - 0.5);
    if (!dir || edge < cfg.masterMin) return null;
    return { dir, edge, tier: edge >= cfg.masterHigh ? "high" : "mid" };
  }
  const dir = Number(p.ad) > 0 ? 1 : Number(p.ad) < 0 ? -1 : 0;           // ad = اتجاه إجماع المحللين (يتطلب قوة > 0.08)
  const edge = Math.abs(Number(p.aq) || 0);
  if (!dir || edge < cfg.analystsMin) return null;
  return { dir, edge, tier: edge >= cfg.analystsHigh ? "high" : "mid" };
}

function create({ dataDir, log = () => {}, runInFrame, hasFrame = () => true, config = configFromEnv(), now = () => Date.now(), onSave = null } = {}) {
  const FILE = path.join(dataDir, "bets.json");
  const TMP = path.join(dataDir, "bets.json.tmp");
  const BAK = path.join(dataDir, "bets.json.bak");
  const cfg = config;

  function readFile(file) { try { return normState(JSON.parse(fs.readFileSync(file, "utf8"))); } catch (_) { return null; } }
  let st = readFile(FILE) || readFile(BAK) || stateNew(now());
  const live = Object.create(null);     // لقطات حية غير محفوظة: سعر افتتاح الشمعة والسعر الحالي
  const meta = { lastTickAt: 0, lastError: null };
  let saveTimer = null;

  function writeNow() {
    try {
      const data = JSON.stringify(st);
      const fd = fs.openSync(TMP, "w", 0o600);
      try { fs.writeFileSync(fd, data, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try { if (fs.existsSync(FILE)) fs.copyFileSync(FILE, BAK); } catch (_) {}
      fs.renameSync(TMP, FILE);
      if (onSave) { try { onSave(st); } catch (_) {} }
    } catch (error) {
      meta.lastError = error.message;
      log("bets: save failed:", error.message);
      try { if (fs.existsSync(TMP)) fs.unlinkSync(TMP); } catch (_) {}
    }
  }
  function save(immediate) {
    if (immediate) { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } writeNow(); return; }
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; writeNow(); }, 500);
    if (saveTimer.unref) saveTimer.unref();
  }
  function replaceState(raw) { st = normState(raw); writeNow(); }

  /* ---------- لقطة من محرك الإطار ---------- */
  function snapExpr(fromT) {
    return `(() => {
      const cs = S.candles, L = cs[cs.length - 1];
      /* قراءة الشمعة الجاية الحية في آخر ${PRE_MS / 1000} ثوانٍ قبل إغلاق الشمعة الجارية، أي قبل بداية الشمعة التي نراهن عليها */
      let pre = null;
      if (L && !L.x) {
        const left = L.ct - NOW();
        if (left > 0 && left <= ${PRE_MS}) {
          try {
            const r = runCouncil(), mm = r && r.master;
            if (r) pre = { id: L.ct + 1, ad: r.ad || 0, aq: +r.aq || 0, mp: (mm && mm.st !== "learn" && typeof mm.pUp1 === "number") ? mm.pUp1 : null, p0: S.price };
          } catch (e) {}
        }
      }
      return {
        now: NOW(), per: (TFS[S.tf] || 0) * 1000, price: S.price, lastMsg: S.lastMsg || 0,
        pre,
        lastT: L ? L.t : null,
        cs: cs.filter(k => k.t >= ${Math.max(0, Math.round(Number(fromT) || 0))}).slice(-5).map(k => ({ t: k.t, o: k.o, c: k.c, ct: k.ct, x: !!k.x }))
      };
    })()`;
  }

  /* ---------- التسوية ---------- */
  function bump(w, result, pnl, stake) {
    w.recent = (w.recent + result).slice(-RECENT_MAX);
    if (result === "W") { w.wins++; w.streak = w.streak > 0 ? w.streak + 1 : 1; }
    else if (result === "L") { w.losses++; w.streak = w.streak < 0 ? w.streak - 1 : -1; }
    else w.pushes++;
    if (result === "W" || result === "L") { w.stakedC += stake * 100; w.pnlC += pnl; }
    if (w.cents > w.peakC) w.peakC = w.cents;
    if (w.cents < w.lowC) w.lowC = w.cents;
  }
  /* actual: 1 صعود، -1 هبوط، 0 دوجي، null شمعة مفقودة */
  function settle(tf, actual, k) {
    const T = st.tfs[tf], open = T.open;
    if (!open) return;
    for (const who of WHO) {
      const bet = open[who];
      if (!bet) continue;
      const w = T[who];
      let result, pnl = 0;
      if (actual === null || actual === 0) {
        w.cents += bet.stake * 100;
        result = actual === null ? "V" : "P";
      } else if (bet.dir === actual) {
        pnl = bet.stake * PAYOUT_PCT;
        w.cents += bet.stake * 100 + pnl;
        result = "W";
      } else {
        pnl = -bet.stake * 100;
        result = "L";
      }
      bump(w, result === "V" ? "P" : result, pnl, bet.stake);
      st.log.push({ tf, id: open.id, who, dir: bet.dir, stake: bet.stake, tier: bet.tier, edge: +bet.edge.toFixed(4), result, pnlC: pnl, balC: w.cents, o: k ? k.o : null, c: k ? k.c : null, at: now() });
    }
    if (st.log.length > LOG_MAX) st.log.splice(0, st.log.length - LOG_MAX);
    T.open = null;
    save(true);
  }

  /* ---------- وضع الرهان ---------- */
  function place(tf, p, snap) {
    const T = st.tfs[tf];
    const open = { id: p.id, at: snap.now, master: null, analysts: null };
    for (const who of WHO) {
      const w = T[who], d = decide(who, p, cfg);
      if (!d) { w.skipped++; continue; }
      const room = Math.floor(w.cents / 100);                          // رهانات بالدولار الكامل فقط
      if (room < STAKE_MID) { w.skipped++; continue; }                 // أفلس: لا يكفي رصيده لرهان 1$
      const stake = Math.min(d.tier === "high" ? STAKE_HIGH : STAKE_MID, room);
      w.cents -= stake * 100;
      w.bets++;
      open[who] = { dir: d.dir, stake, tier: stake >= STAKE_HIGH ? "high" : "mid", edge: d.edge, p0: p.p0 };
    }
    T.next = open;
    T.lastId = p.id;
    save(true);
  }

    function handle(tf, snap) {
    const T = st.tfs[tf], open = T.open, p = snap.pre, per = snap.per || 60000;
    /* 1) تسوية الرهان المفتوح عند إغلاق شمعته */
    if (open) {
      const k = snap.cs.find(q => q.t === open.id);
      if (k && k.x) {
        settle(tf, k.c > k.o ? 1 : k.c < k.o ? -1 : 0, k);
      } else if (!k) {
        const gone = (snap.lastT != null && snap.lastT > open.id) || snap.now > open.id + per * 2 + 60000;
        if (gone) settle(tf, null, null);
      } else if (snap.now > k.ct + 120000) {                           // شمعة بقيت غير مغلقة بعد وقتها بوقت طويل
        settle(tf, null, k);
      }
    }
    /* 2) رهان جديد قبل بداية الشمعة (يُحجز رصيده فوراً، ويصير «الحالي» عند تسوية السابق) */
    const cur = st.tfs[tf];
    if (!cur.next && p && Number.isFinite(+p.id) && p.id > cur.lastId) {
      const late = snap.now - p.id;                                     // سالب = قبل البداية
      if (late <= 0 && late >= -(PRE_MS + 3000)) place(tf, p, snap);
      else { cur.lastId = p.id; save(false); }                           // خارج النافذة: لا رهان بعد بداية الشمعة
    }
    if (!cur.open && cur.next) { cur.open = cur.next; cur.next = null; save(true); }
    /* 3) لقطة حية للواجهة */
    const o2 = st.tfs[tf].open;
    const kc = o2 ? snap.cs.find(q => q.t === o2.id) : null;
    live[tf] = { price: snap.price, o: kc ? kc.o : null, ct: kc ? kc.ct : (o2 ? o2.id + per - 1 : null), id: o2 ? o2.id : null, per };
  }

  function tick() {
    if (!cfg.enabled) return;
    meta.lastTickAt = now();
    for (const tf of TFLIST) {
      if (!hasFrame(tf)) continue;
      let snap = null;
      try { snap = runInFrame(tf, snapExpr(st.tfs[tf].open ? st.tfs[tf].open.id : 0)); }
      catch (error) { meta.lastError = error.message; continue; }
      if (!snap || !Array.isArray(snap.cs)) continue;
      try { handle(tf, snap); } catch (error) { meta.lastError = error.message; log("bets: tick failed", tf, error.message); }
    }
  }

  /* ---------- العرض ---------- */
  const usd = c => Math.round(c) / 100;
  function walletView(w) {
    const decided = w.wins + w.losses;
    return {
      balance: usd(w.cents), start: usd(START_CENTS), pnl: usd(w.cents - START_CENTS), realizedPnl: usd(w.pnlC),
      bets: w.bets, wins: w.wins, losses: w.losses, pushes: w.pushes, skipped: w.skipped,
      winRate: decided ? w.wins / decided : null, staked: usd(w.stakedC), roi: w.stakedC ? w.pnlC / w.stakedC : null,
      peak: usd(w.peakC), low: usd(w.lowC), streak: w.streak, recent: w.recent,
      busted: w.cents < STAKE_MID * 100
    };
  }
  function leaderOf(m, a) {
    const diff = Math.round((m.balance - a.balance) * 100);
    return diff > 0 ? "master" : diff < 0 ? "analysts" : "tie";
  }
  function payload() {
    const tfs = {}, tot = { master: { cents: 0, bets: 0, wins: 0, losses: 0, pushes: 0, stakedC: 0, pnlC: 0 }, analysts: { cents: 0, bets: 0, wins: 0, losses: 0, pushes: 0, stakedC: 0, pnlC: 0 } };
    for (const tf of TFLIST) {
      const T = st.tfs[tf], m = walletView(T.master), a = walletView(T.analysts), lv = live[tf] || null, o = T.open;
      for (const who of WHO) { const w = T[who], t = tot[who]; t.cents += w.cents; t.bets += w.bets; t.wins += w.wins; t.losses += w.losses; t.pushes += w.pushes; t.stakedC += w.stakedC; t.pnlC += w.pnlC; }
      const betView = b => b ? { dir: dirName(b.dir), stake: b.stake, tier: b.tier, edge: +b.edge.toFixed(4) } : null;
      tfs[tf] = {
        master: m, analysts: a, leader: leaderOf(m, a),
        open: o ? { id: o.id, master: betView(o.master), analysts: betView(o.analysts), price: lv ? lv.price : null, candleOpen: lv ? lv.o : null, closeAt: lv ? lv.ct : null } : null
      };
    }
    const nTf = TFLIST.length;
    const totView = who => {
      const t = tot[who], decided = t.wins + t.losses;
      return { balance: usd(t.cents), start: usd(START_CENTS * nTf), pnl: usd(t.cents - START_CENTS * nTf), bets: t.bets, wins: t.wins, losses: t.losses, pushes: t.pushes, winRate: decided ? t.wins / decided : null, roi: t.stakedC ? t.pnlC / t.stakedC : null };
    };
    const total = { master: totView("master"), analysts: totView("analysts") };
    total.leader = leaderOf(total.master, total.analysts);
    const recent = st.log.slice(-60).reverse().map(r => ({ tf: r.tf, id: r.id, who: r.who, dir: dirName(r.dir), stake: r.stake, tier: r.tier, result: r.result, pnl: usd(r.pnlC), balance: usd(r.balC), at: r.at }));
    return {
      now: now(), enabled: cfg.enabled, startedAt: st.startedAt,
      rules: { start: usd(START_CENTS), high: STAKE_HIGH, mid: STAKE_MID, payoutPct: PAYOUT_PCT, returnPerDollar: 1 + PAYOUT_PCT / 100, breakEven: 1 / (1 + PAYOUT_PCT / 100), masterHigh: cfg.masterHigh, masterMin: cfg.masterMin, analystsHigh: cfg.analystsHigh, analystsMin: cfg.analystsMin },
      tfs, total, recent,
      rounds: st.rounds.slice(-10).reverse(),
      meta: { lastTickAt: meta.lastTickAt, lastError: meta.lastError }
    };
  }

  /* جولة جديدة: تُؤرشف نتيجة الجولة الحالية ثم تُعاد المحفظتان إلى 10$ لكل إطار. الرهان المفتوح يُلغى. */
  function reset() {
    const pay = payload();
    const round = { startedAt: st.startedAt, endedAt: now(), leader: pay.total.leader, master: pay.total.master, analysts: pay.total.analysts, tfs: {} };
    for (const tf of TFLIST) round.tfs[tf] = { master: pay.tfs[tf].master.balance, analysts: pay.tfs[tf].analysts.balance, leader: pay.tfs[tf].leader };
    const fresh = stateNew(now());
    for (const tf of TFLIST) fresh.tfs[tf].lastId = st.tfs[tf].lastId;     // لا نراهن على الشمعة الجارية
    fresh.log = [];                                          // الرهانات المحجوزة (open/next) تُلغى
    fresh.rounds = [...st.rounds, round].slice(-ROUNDS_MAX);
    st = fresh;
    save(true);
    return round;
  }

  function stop() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; writeNow(); } }

  return { tick, payload, reset, stop, replaceState, getState: () => st, config: cfg, FILE };
}

module.exports = { create, decide, configFromEnv, normState, stateNew, TFLIST, START_CENTS, PAYOUT_PCT, STAKE_HIGH, STAKE_MID };
