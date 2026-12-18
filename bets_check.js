// Tests for the virtual Master-vs-Analysts bet ledger (bets.js).
// Run: node bets_check.js   (no network needed; the engine frame is simulated)
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const bets = require("./bets.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bets-"));
const TF_MS = 300000;
const T0 = Date.UTC(2026, 11, 19, 0, 0, 0);

/* إطار وهمي: يحاكي S.pending والشموع كما يراها المحرك */
function fakeFrame() {
  const f = { now: T0, price: 100, candles: [], pending: null, pre: null };
  f.run = (tf, expr) => {
    if (tf !== "5m") return null;
    const m = /k\.t >= (\d+)/.exec(expr), from = m ? +m[1] : 0;
    const p = f.pre, L = f.candles[f.candles.length - 1];
    return {
      now: f.now, per: TF_MS, price: f.price, lastMsg: f.now,
      pre: p ? { id: p.id, ad: p.ad || 0, aq: p.aq || 0, mp: typeof p.mp === "number" ? p.mp : null, p0: f.price } : null,
      lastT: L ? L.t : null,
      cs: f.candles.filter(k => k.t >= from).slice(-5).map(k => ({ t: k.t, o: k.o, c: k.c, ct: k.ct, x: !!k.x }))
    };
  };
  return f;
}
function setup(config, dir) {
  dir = dir || tmp();
  const f = fakeFrame();
  const b = bets.create({ dataDir: dir, runInFrame: f.run, hasFrame: tf => tf === "5m", now: () => f.now, config: config || bets.configFromEnv({}) });
  return { dir, f, b };
}
/* دورة واحدة: يقفل التوقع للشمعة i، ثم تجري الشمعة وتُغلق بنتيجة outcome (1 صعود، -1 هبوط، 0 دوجي) */
function lock(env, i, pred, lateMs = -2000) {   // الرهان يُوضع قبل بداية الشمعة بثانيتين
  const id = T0 + i * TF_MS;
  env.f.now = id + lateMs; env.f.pre = { id, ...pred };
  env.b.tick();
  return id;
}
function finish(env, id, outcome) {
  env.f.pre = null;
  const open = { t: id, o: 100, c: 100, ct: id + TF_MS - 1, x: false };
  env.f.candles.push(open); env.f.now = id + 60000; env.f.price = 100 + outcome * 0.5; open.c = env.f.price; env.b.tick();
  env.f.now = id + TF_MS + 500; open.x = true; env.f.pending = null; env.b.tick();
}
function cycle(env, i, pred, outcome) { finish(env, lock(env, i, pred), outcome); }
const W = env => env.b.payload().tfs["5m"];

/* 1) رهان متوسط 1$ يربح 0.92 صافياً (يعود 1.92) لكل من الماستر والمحللين */
{
  const env = setup();
  cycle(env, 0, { mp: 0.53, ad: 1, aq: 0.12 }, 1);
  const t = W(env);
  assert.strictEqual(t.master.balance, 10.92);
  assert.strictEqual(t.analysts.balance, 10.92);
  assert.strictEqual(t.master.wins, 1);
  assert.strictEqual(t.leader, "tie");
}
/* 2) رهان أعلى 2$: ماستر يخسر 2$، محللون يربحون 1.84$ */
{
  const env = setup();
  cycle(env, 0, { mp: 0.60, ad: -1, aq: 0.45 }, -1);   // الماستر ↑ (خسر)، المحللون ↓ (فازوا)
  const t = W(env);
  assert.strictEqual(t.master.balance, 8, "master loses its $2");
  assert.strictEqual(t.analysts.balance, 11.84, "analysts win 2*0.92");
  assert.strictEqual(t.leader, "analysts");
  assert.strictEqual(env.b.payload().total.leader, "analysts");
}
/* 3) الحجز: الرصيد ينقص عند وضع الرهان ويُسوّى عند الإغلاق */
{
  const env = setup();
  const id = lock(env, 0, { mp: 0.60, ad: 1, aq: 0.30 });
  let t = W(env);
  assert.strictEqual(t.master.balance, 8, "stake is held while the candle runs");
  assert.ok(t.open && t.open.master.stake === 2 && t.open.master.dir === "up" && t.open.master.tier === "high");
  finish(env, id, 1);
  t = W(env);
  assert.strictEqual(t.master.balance, 11.84);
  assert.strictEqual(t.open, null);
}
/* 4) لا يُراهَن مرتين على نفس الشمعة حتى لو تكرر الـ tick */
{
  const env = setup();
  lock(env, 0, { mp: 0.53, ad: 1, aq: 0.12 });
  for (let i = 0; i < 5; i++) env.b.tick();
  const t = W(env);
  assert.strictEqual(t.master.bets, 1);
  assert.strictEqual(t.master.balance, 9);
}
/* 5) دوجي: يُرَدّ الرهان */
{
  const env = setup();
  cycle(env, 0, { mp: 0.60, ad: 1, aq: 0.30 }, 0);
  const t = W(env);
  assert.strictEqual(t.master.balance, 10);
  assert.strictEqual(t.master.pushes, 1);
  assert.strictEqual(t.master.wins + t.master.losses, 0);
}
/* 6) الماستر صامت (mp=null) أو المحللون بلا اتجاه: لا رهان */
{
  const env = setup();
  cycle(env, 0, { mp: null, ad: 0, aq: 0.02 }, 1);
  const t = W(env);
  assert.strictEqual(t.master.bets, 0);
  assert.strictEqual(t.analysts.bets, 0);
  assert.strictEqual(t.master.skipped, 1);
  assert.strictEqual(t.master.balance, 10);
}
/* 7) رهان أعلى يُخفَّض إلى 1$ إذا بقي أقل من 2$، ويتوقف عند الإفلاس (< 1$) */
{
  const env = setup();
  let i = 0;
  // ماستر يخسر دائماً بالرهان الأعلى: 10 → 8 → 6 → 4 → 2 → 0
  while (i < 12) { cycle(env, i++, { mp: 0.70, ad: 0, aq: 0 }, -1); }
  const t = W(env);
  assert.strictEqual(t.master.balance, 0);
  assert.strictEqual(t.master.bets, 5, "five $2 bets then busted");
  assert.strictEqual(t.master.busted, true);
  assert.ok(t.master.skipped >= 7, "no more bets once busted");
}
{
  const env = setup();
  const w = env.b.getState().tfs["5m"].master;
  w.cents = 150;                                      // 1.50$
  cycle(env, 0, { mp: 0.70, ad: 0, aq: 0 }, 1);       // إشارة قوية لكن الرصيد يسمح بـ 1$ فقط
  const t = W(env);
  assert.strictEqual(t.master.balance, 2.42, "1.50 - 1 + 1.92");
}
/* 8) فاتت نافذة الرهان (إعادة تشغيل منتصف الشمعة): لا رهان، ويُراهَن على التالية */
{
  const env = setup();
  lock(env, 0, { mp: 0.53, ad: 1, aq: 0.2 }, 120000);   // بعد دقيقتين من بداية شمعة 5m
  assert.strictEqual(W(env).master.bets, 0, "too late to bet");
  env.f.pending = null;
  cycle(env, 1, { mp: 0.53, ad: 1, aq: 0.2 }, 1);
  assert.strictEqual(W(env).master.bets, 1, "next candle is bettable");
}
/* 9) إعادة تشغيل السيرفر والرهان مفتوح: يُحمَّل الدفتر ويُسوّى ولا يتكرر الرهان */
{
  const env = setup();
  const id = lock(env, 0, { mp: 0.53, ad: 1, aq: 0.2 });
  const env2 = setup(null, env.dir);                    // نفس مجلد البيانات = إعادة تشغيل
  env2.f.now = env.f.now; env2.f.pre = env.f.pre;
  env2.b.tick();
  assert.strictEqual(env2.b.payload().tfs["5m"].master.bets, 1, "ledger restored, no double bet");
  assert.strictEqual(env2.b.payload().tfs["5m"].master.balance, 9);
  finish(env2, id, 1);
  assert.strictEqual(env2.b.payload().tfs["5m"].master.balance, 10.92);
}
/* 10) شمعة مفقودة: يُرَدّ الرهان (void) */
{
  const env = setup();
  const id = lock(env, 0, { mp: 0.53, ad: 1, aq: 0.2 });
  env.f.pending = null;
  env.f.now = id + 3 * TF_MS;
  env.f.candles.push({ t: id + 2 * TF_MS, o: 100, c: 101, ct: id + 3 * TF_MS - 1, x: false });
  env.b.tick();
  const t = W(env);
  assert.strictEqual(t.master.balance, 10, "refunded");
  assert.strictEqual(t.open, null);
}
/* 11) العتبات: رهان أعلى فقط عند تجاوز الحد، والحد الأدنى للمراهنة */
{
  const cfg = bets.configFromEnv({ BET_MASTER_HIGH: "0.08", BET_MASTER_MIN: "0.02", BET_ANALYSTS_HIGH: "0.3" });
  assert.strictEqual(bets.decide("master", { mp: 0.51 }, cfg), null, "below master min");
  assert.strictEqual(bets.decide("master", { mp: 0.54 }, cfg).tier, "mid");
  assert.strictEqual(bets.decide("master", { mp: 0.42 }, cfg).tier, "high");
  assert.strictEqual(bets.decide("master", { mp: 0.42 }, cfg).dir, -1);
  assert.strictEqual(bets.decide("analysts", { ad: 1, aq: 0.29 }, cfg).tier, "mid");
  assert.strictEqual(bets.decide("analysts", { ad: -1, aq: 0.31 }, cfg).tier, "high");
  assert.strictEqual(bets.decide("analysts", { ad: 0, aq: 0.5 }, cfg), null);
}
/* 12) جولة جديدة: تؤرشف وتعيد 10$ ولا تراهن على الشمعة الجارية */
{
  const env = setup();
  cycle(env, 0, { mp: 0.60, ad: -1, aq: 0.30 }, -1);
  const id = lock(env, 1, { mp: 0.60, ad: 1, aq: 0.30 });
  const round = env.b.reset();
  assert.strictEqual(round.leader, "analysts");
  let p = env.b.payload();
  assert.strictEqual(p.tfs["5m"].master.balance, 10);
  assert.strictEqual(p.tfs["5m"].open, null);
  assert.strictEqual(p.rounds.length, 1);
  env.b.tick();                                            // نفس التوقع المقفل: لا رهان جديد عليه
  assert.strictEqual(W(env).master.bets, 0);
  finish(env, id, 1);
  assert.strictEqual(W(env).master.balance, 10, "cancelled bet cannot settle");
  cycle(env, 2, { mp: 0.60, ad: 1, aq: 0.30 }, 1);
  assert.strictEqual(W(env).master.balance, 11.84);
}
/* 13) سجل الحفظ على القرص سليم وصالح للاستعادة */
{
  const env = setup();
  cycle(env, 0, { mp: 0.53, ad: 1, aq: 0.2 }, 1);
  const raw = JSON.parse(fs.readFileSync(env.b.FILE, "utf8"));
  assert.strictEqual(raw.tfs["5m"].master.cents, 1092);
  assert.ok(Number.isInteger(raw.tfs["5m"].master.cents), "balances are integer cents");
  const again = bets.normState(raw);
  assert.strictEqual(again.tfs["5m"].master.cents, 1092);
}
/* 13b) تداخل: الرهان التالي يُحجز قبل بداية شمعته بينما رهان الشمعة الجارية لم يُسوَّ بعد */
{
  const env = setup();
  const id0 = lock(env, 0, { mp: 0.60, ad: 1, aq: 0.5 });                    // 2$ على الشمعة 0 (قبل بدايتها)
  assert.ok(env.f.now < id0, "bet is placed before the candle opens");
  env.f.pre = null;
  const c0 = { t: id0, o: 100, c: 101, ct: id0 + TF_MS - 1, x: false }; env.f.candles.push(c0);
  env.f.now = id0 + TF_MS - 2000;                                             // آخر ثانيتين من الشمعة 0
  env.f.pre = { id: id0 + TF_MS, mp: 0.47, ad: -1, aq: 0.1 };                 // قراءة الشمعة 1
  env.b.tick();
  let t = W(env);
  assert.strictEqual(t.master.balance, 7, "both $2 (candle 0) and $1 (candle 1) stakes held");
  assert.strictEqual(t.open.id, id0, "candle 0 bet still the running one");
  env.f.now = id0 + TF_MS + 300; c0.x = true; env.f.pre = null; env.b.tick();   // الشمعة 0 أُغلقت صعوداً
  t = W(env);
  assert.strictEqual(t.master.balance, 10.84, "candle 0 settled (+1.84 profit, stake back)");
  assert.strictEqual(t.open.id, id0 + TF_MS, "candle 1 bet promoted to running");
  assert.strictEqual(t.open.master.dir, "down");
}
/* 14) مباراة طويلة: المجموع النقدي ثابت المنطق (لا تسرب سنتات) */
{
  const env = setup();
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  let expM = 1000, expA = 1000;
  for (let i = 0; i < 300; i++) {
    const mp = 0.5 + (rnd() - 0.5) * 0.2, ad = rnd() < 0.2 ? 0 : (rnd() < 0.5 ? 1 : -1), aq = rnd() * 0.4;
    const out = rnd() < 0.05 ? 0 : (rnd() < 0.5 ? 1 : -1);
    const cfg = bets.configFromEnv({});
    const dm = bets.decide("master", { mp }, cfg), da = bets.decide("analysts", { ad, aq }, cfg);
    const apply = (cents, d) => {
      if (!d) return cents;
      const room = Math.floor(cents / 100); if (room < 1) return cents;
      const stake = Math.min(d.tier === "high" ? 2 : 1, room);
      if (out === 0) return cents;
      return d.dir === out ? cents + stake * 92 : cents - stake * 100;
    };
    expM = apply(expM, dm); expA = apply(expA, da);
    cycle(env, i, { mp, ad, aq }, out);
  }
  const t = W(env);
  assert.strictEqual(Math.round(t.master.balance * 100), expM);
  assert.strictEqual(Math.round(t.analysts.balance * 100), expA);
}
console.log("PASS: stakes 2$/1$, +0.92 per $1, held stake, doji/void refunds, bust, restart, window, reset, thresholds, 300-candle replay.");
