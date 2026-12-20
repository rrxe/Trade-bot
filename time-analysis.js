"use strict";

/*
 * Standalone intraday candle-time analysis.
 * Intentionally isolated from the trading engine, alerts, bets, and bot state.
 */
const fs = require("fs");
const path = require("path");

const INTERVALS = [
  { id: "5m", ms: 5 * 60 * 1000, minutes: 5 },
  { id: "15m", ms: 15 * 60 * 1000, minutes: 15 }
];
const DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const BINANCE_HOSTS = [
  "https://api.binance.com",
  "https://api-gcp.binance.com",
  "https://data-api.binance.vision"
];

function validTimeZone(value) {
  const tz = String(value || "Asia/Baghdad").trim();
  try { new Intl.DateTimeFormat("en", { timeZone: tz }).format(0); return tz; }
  catch (_) { throw new Error("invalid_timezone"); }
}
function validSymbol(value) {
  const symbol = String(value || "BTCUSDT").trim().toUpperCase();
  if (!/^[A-Z0-9]{5,20}$/.test(symbol)) throw new Error("invalid_symbol");
  return symbol;
}
function threeMonthsAgo(timestamp) {
  const d = new Date(timestamp);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 3);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function fetchKlinePage(symbol, interval, startTime, endTime) {
  let lastError = null;
  for (const host of BINANCE_HOSTS) {
    const url = `${host}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${startTime}&endTime=${endTime}&limit=1000`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          const error = new Error(`binance_http_${response.status}${detail ? `_${detail.slice(0, 80)}` : ""}`);
          if (response.status === 429 || response.status >= 500) {
            lastError = error;
            if (attempt === 0) { await delay(1200); continue; }
          }
          throw error;
        }
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error("binance_invalid_response");
        return rows;
      } catch (error) {
        lastError = error;
        if (attempt === 0 && !String(error.message).includes("binance_http_4")) { await delay(350); continue; }
        break;
      }
    }
  }
  throw lastError || new Error("binance_unavailable");
}

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function fetchHistory(symbol, interval, from, to, onProgress) {
  const meta = INTERVALS.find(x => x.id === interval);
  const alignedStart = Math.floor(from / meta.ms) * meta.ms;
  const pageSpan = meta.ms * 1000;
  const pages = Math.ceil((to - alignedStart + 1) / pageSpan);
  const jobs = Array.from({ length: pages }, (_, index) => {
    const start = alignedStart + index * pageSpan;
    return { start, end: Math.min(to, start + pageSpan - 1) };
  });
  let completed = 0;
  const pageRows = await mapLimit(jobs, 4, async page => {
    const rows = await fetchKlinePage(symbol, interval, page.start, page.end);
    completed++;
    if (onProgress) onProgress(completed, jobs.length);
    return rows;
  });
  const byOpen = new Map();
  for (const rows of pageRows) {
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 7) continue;
      const openTime = Number(row[0]), closeTime = Number(row[6]);
      if (!Number.isFinite(openTime) || !Number.isFinite(closeTime)) continue;
      if (openTime < from || closeTime >= to) continue; // only fully closed candles inside the 3-month window
      byOpen.set(openTime, {
        t: openTime,
        closeTime,
        open: Number(row[1]),
        close: Number(row[4])
      });
    }
  }
  const candles = [...byOpen.values()].sort((a, b) => a.t - b.t);
  if (candles.length < 1000) throw new Error(`history_too_short_${interval}_${candles.length}`);
  return candles;
}

function binomialUpperTail(k, n, p) {
  if (n <= 0 || k <= 0) return 1;
  if (k > n) return 0;
  p = Math.max(1e-9, Math.min(1 - 1e-9, p));
  let term = Math.exp(n * Math.log1p(-p));
  let sum = k === 0 ? term : 0;
  for (let i = 1; i <= n; i++) {
    term *= ((n - i + 1) / i) * (p / (1 - p));
    if (i >= k) sum += term;
  }
  return Math.max(0, Math.min(1, sum));
}
function adjustBH(tests) {
  const sorted = tests.slice().sort((a, b) => a.p - b.p);
  let q = 1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    q = Math.min(q, sorted[i].p * sorted.length / (i + 1));
    sorted[i].q = Math.max(0, Math.min(1, q));
  }
}
function timeFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
}
function localParts(formatter, timestamp) {
  const parts = formatter.formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(values.weekday);
  const hour = Number(values.hour), minute = Number(values.minute);
  return { weekday: weekday < 0 ? 0 : weekday, slot: hour * 60 + minute };
}
function emptyBucket() { return { n: 0, green: 0, red: 0, doji: 0 }; }
function scoreBucket(bucket, baseGreen, baseRed, prior = 12) {
  const n = bucket.green + bucket.red;
  const smoothedGreen = (bucket.green + baseGreen * prior) / Math.max(1, n + prior);
  const smoothedRed = (bucket.red + baseRed * prior) / Math.max(1, n + prior);
  const greenLift = smoothedGreen - baseGreen;
  const redLift = smoothedRed - baseRed;
  const direction = greenLift >= redLift ? "green" : "red";
  const lift = direction === "green" ? greenLift : redLift;
  const rawRate = direction === "green" ? (n ? bucket.green / n : null) : (n ? bucket.red / n : null);
  return { direction, lift, rawRate, greenRate: bucket.green / Math.max(1, n), redRate: bucket.red / Math.max(1, n), n };
}
function round(value, digits = 4) { return Number.isFinite(value) ? Number(value.toFixed(digits)) : null; }

function analyzeInterval(candles, interval, timeZone, from, to) {
  const meta = INTERVALS.find(x => x.id === interval);
  const slots = 1440 / meta.minutes;
  const all = Array.from({ length: slots }, emptyBucket);
  const byDay = Array.from({ length: 7 }, () => Array.from({ length: slots }, emptyBucket));
  const totals = { green: 0, red: 0, doji: 0, total: 0 };
  const fmt = timeFormatter(timeZone);

  for (const candle of candles) {
    const parts = localParts(fmt, candle.t);
    const slot = Math.floor(parts.slot / meta.minutes);
    const bucket = all[slot], dayBucket = byDay[parts.weekday][slot];
    const direction = candle.close > candle.open ? "green" : candle.close < candle.open ? "red" : "doji";
    bucket.n++; dayBucket.n++; totals.total++;
    if (direction === "green") { bucket.green++; dayBucket.green++; totals.green++; }
    else if (direction === "red") { bucket.red++; dayBucket.red++; totals.red++; }
    else { bucket.doji++; dayBucket.doji++; totals.doji++; }
  }

  const directional = totals.green + totals.red;
  const baseGreen = directional ? totals.green / directional : 0.5;
  const baseRed = directional ? totals.red / directional : 0.5;
  const tests = [];
  const allSummary = all.map((bucket, slot) => {
    const scored = scoreBucket(bucket, baseGreen, baseRed, 12);
    let testIndex = -1;
    if (scored.n >= 8) {
      const p = scored.direction === "green"
        ? (scored.greenRate > baseGreen ? Math.min(1, 2 * binomialUpperTail(bucket.green, scored.n, baseGreen)) : 1)
        : (scored.redRate > baseRed ? Math.min(1, 2 * binomialUpperTail(bucket.red, scored.n, baseRed)) : 1);
      testIndex = tests.length;
      tests.push({ p, slot, direction: scored.direction, lift: scored.lift, n: scored.n });
    }
    return {
      slot,
      time: `${String(Math.floor(slot * meta.minutes / 60)).padStart(2, "0")}:${String(slot * meta.minutes % 60).padStart(2, "0")}`,
      total: bucket.n, green: bucket.green, red: bucket.red, doji: bucket.doji,
      greenRate: round(bucket.green / Math.max(1, bucket.green + bucket.red)),
      redRate: round(bucket.red / Math.max(1, bucket.green + bucket.red)),
      direction: scored.direction, lift: round(scored.lift), rawRate: round(scored.rawRate),
      testIndex
    };
  });
  adjustBH(tests);
  for (const test of tests) {
    const target = allSummary[test.slot];
    target.pValue = round(test.p, 6);
    target.qValue = round(test.q, 6);
    target.confidence = test.q <= 0.10 && test.n >= 25 && test.lift >= 0.05 ? "strong" : test.p <= 0.05 && test.n >= 20 && test.lift >= 0.04 ? "possible" : "weak";
  }
  const enrichFinding = x => ({
    ...x,
    edgePct: round(x.lift * 100, 1),
    ratePct: round(x.rawRate * 100, 1),
    basePct: round((x.direction === "green" ? baseGreen : baseRed) * 100, 1)
  });
  const findings = allSummary
    .filter(x => x.total >= 25 && x.confidence === "strong")
    .sort((a, b) => (a.qValue ?? 1) - (b.qValue ?? 1) || b.lift - a.lift)
    .slice(0, 20)
    .map(enrichFinding);
  const ranked = allSummary
    .filter(x => x.total >= 25 && x.lift > 0.015)
    .sort((a, b) => (a.qValue ?? 1) - (b.qValue ?? 1) || b.lift - a.lift || b.total - a.total)
    .slice(0, 15)
    .map(enrichFinding);

  const days = byDay.map((row, day) => row.map((bucket, slot) => {
    const scored = scoreBucket(bucket, baseGreen, baseRed, 8);
    return {
      slot, total: bucket.n, green: bucket.green, red: bucket.red, doji: bucket.doji,
      direction: scored.direction,
      rate: round(scored.rawRate), lift: round(scored.lift),
      confidence: bucket.green + bucket.red >= 8 ? "sample" : "low"
    };
  }));

  const hours = Array.from({ length: 24 }, (_, hour) => {
    const start = Math.floor(hour * 60 / meta.minutes), count = 60 / meta.minutes;
    const bucket = emptyBucket();
    for (let i = start; i < start + count; i++) {
      const b = all[i]; bucket.n += b.n; bucket.green += b.green; bucket.red += b.red; bucket.doji += b.doji;
    }
    const scored = scoreBucket(bucket, baseGreen, baseRed, 12);
    return {
      hour, label: `${String(hour).padStart(2, "0")}:00`, total: bucket.n,
      green: bucket.green, red: bucket.red, doji: bucket.doji,
      greenRate: round(bucket.green / Math.max(1, bucket.green + bucket.red)),
      redRate: round(bucket.red / Math.max(1, bucket.green + bucket.red)),
      direction: scored.direction, rate: round(scored.rawRate), lift: round(scored.lift)
    };
  });

  return {
    interval,
    candleCount: candles.length,
    from, to,
    base: { green: round(baseGreen), red: round(baseRed), dojiRate: round(totals.doji / Math.max(1, totals.total)) },
    totals,
    slots: allSummary.map(({ testIndex, ...entry }) => entry),
    days,
    dayNames: DAYS,
    hours,
    findings,
    ranked
  };
}

function createTimeAnalysis({ dataDir }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const cacheFile = path.join(dataDir, "time-analysis-cache.json");
  let result = null;
  let job = { running: false, progress: 0, message: "لم يبدأ التحليل بعد", error: null, startedAt: null, completedAt: null, symbol: null, timeZone: null };
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (cached && cached.data && cached.savedAt) result = cached;
  } catch (_) {}

  function status() {
    return {
      job: { ...job },
      dataReady: !!(result && result.data),
      cachedAt: result ? result.savedAt : null,
      cachedSymbol: result && result.data ? result.data.symbol : null,
      cachedTimeZone: result && result.data ? result.data.timeZone : null,
      cachedAgeMs: result ? Date.now() - result.savedAt : null
    };
  }
  function getData() { return result ? result.data : null; }
  function start(input = {}) {
    const symbol = validSymbol(input.symbol);
    const timeZone = validTimeZone(input.timeZone);
    if (job.running) return status();
    const startedAt = Date.now();
    job = { running: true, progress: 0, message: "تهيئة جلب بيانات Binance…", error: null, startedAt, completedAt: null, symbol, timeZone };
    setImmediate(async () => {
      try {
        const to = Date.now(), from = threeMonthsAgo(to);
        const outputs = {};
        for (let index = 0; index < INTERVALS.length; index++) {
          const interval = INTERVALS[index];
          job.message = `تحميل شموع ${interval.id} من Binance…`;
          const candles = await fetchHistory(symbol, interval.id, from, to, (done, total) => {
            job.progress = Math.min(92, Math.round(((index + done / total) / INTERVALS.length) * 92));
          });
          job.message = `تحليل الأنماط الزمنية لإطار ${interval.id}…`;
          outputs[interval.id] = analyzeInterval(candles, interval.id, timeZone, from, to);
          job.progress = Math.round(((index + 1) / INTERVALS.length) * 96);
        }
        const data = {
          symbol, timeZone, generatedAt: Date.now(), from, to,
          windowDays: (to - from) / 86400000,
          source: "Binance Spot public klines",
          method: "مقارنة كل خانة زمنية بخط الأساس العام، مع تنعيم احتمالي واختبار ثنائي الحدين وتصحيح تعدد الاختبارات (Benjamini–Hochberg).",
          timeframes: outputs
        };
        const payload = { savedAt: Date.now(), data };
        const temp = `${cacheFile}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(payload), "utf8");
        fs.renameSync(temp, cacheFile);
        result = payload;
        job = { ...job, running: false, progress: 100, message: "اكتمل التحليل", error: null, completedAt: Date.now() };
      } catch (error) {
        job = { ...job, running: false, message: "تعذّر إكمال التحليل", error: String(error && error.message || error).slice(0, 220), completedAt: Date.now() };
      }
    });
    return status();
  }
  return { status, getData, start };
}

module.exports = { createTimeAnalysis, analyzeInterval, binomialUpperTail, threeMonthsAgo };
