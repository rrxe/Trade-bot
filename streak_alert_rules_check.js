// Regression tests for independent green/red streak alert targets.
// Run: node tools/streak_alert_rules_check.js
const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(__dirname + '/../server.js', 'utf8');
const start = source.indexOf('const STREAK_DEFAULTS =');
const end = source.indexOf('function loadStreakSettings()', start);
if (start < 0 || end < 0) throw new Error('Streak rule helpers were not found in server.js');
const ctx = {
  STREAK_TFS: ['5m', '15m'],
  isObject: value => value !== null && typeof value === 'object' && !Array.isArray(value),
  Math, Number
};
vm.createContext(ctx);
vm.runInContext(source.slice(start, end) + '\nthis.normalizeStreakSettings = normalizeStreakSettings; this.streakRuleLevel = streakRuleLevel;', ctx);

const rule = { enabled: true, target: 8, lead: 2, notifyNear: true, notifyTarget: true };
for (const [run, expected] of [[5, 0], [6, 1], [7, 1], [8, 2], [9, 2]]) {
  const got = ctx.streakRuleLevel(run, rule);
  if (got !== expected) throw new Error(`run ${run}: expected level ${expected}, got ${got}`);
}
if (ctx.streakRuleLevel(6, { ...rule, notifyNear: false }) !== 0) throw new Error('near toggle was ignored');
if (ctx.streakRuleLevel(8, { ...rule, notifyTarget: false }) !== 0) throw new Error('target toggle was ignored');
if (ctx.streakRuleLevel(6, { ...rule, enabled: false }) !== 0) throw new Error('disabled rule still fired');
if (ctx.streakRuleLevel(7, { ...rule, lead: 0 }) !== 0) throw new Error('lead=0 must disable early alert');

const saved = ctx.normalizeStreakSettings({
  enabled: true,
  timeframes: ['5m'],
  greenRule: { enabled: true, target: 8, lead: 2, notifyNear: true, notifyTarget: true },
  redRule: { enabled: false, target: 10, lead: 3, notifyNear: false, notifyTarget: true }
});
if (saved.greenRule.target !== 8 || saved.redRule.target !== 10 || saved.redRule.enabled !== false) {
  throw new Error('green/red rule settings were not preserved independently');
}
const migrated = ctx.normalizeStreakSettings({ colors: ['green'], near: 3, minLen: 4 });
if (!migrated.greenRule.enabled || migrated.redRule.enabled) throw new Error('legacy colors were not migrated');
const clamped = ctx.normalizeStreakSettings({ greenRule: { target: 3, lead: 9 } });
if (clamped.greenRule.lead !== 2) throw new Error('lead should never reach or exceed the target');

console.log('PASS: near/target alerts, independent colors, switches, zero lead, and legacy migration.');
