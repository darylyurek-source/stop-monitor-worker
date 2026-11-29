// migrationSelfTest.js — the checks that must pass before any account is switched.
//
// Covers the three rules added for the live cutover (protective arming, the 16:00 ET
// session close, and the arming write that a hold carries) plus the management rules
// they sit beside: the press ladder, both stops, the price trail, a Vector exit, a
// partial sale, and the closed-position guard that prevents a double exit.
//
// Deterministic: no clock, no network, no database. Run with:
//   node render-worker/migrationSelfTest.js
// It prints one line per case and exits non-zero when any case diverges.

import { decideTick, SESSION_CLOSE_MINUTE, etMinuteOfDay } from "./tickDecisionCore.js";
import { assessProtectiveTrigger } from "./protectiveTrigger.js";
import { r2, unrealized, press1Threshold, systemStop, protectivePolicy, partialProfitPolicy, systemCloseMinute, trailGivebackFor } from "./tickRules.js";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok, actual, expected });
  return ok;
}

// A synthetic series: closes walk from `from` to `to` over `n` bars, each bar's
// high/low straddling its close by `wick`.
function series(from, to, n, wick = 0.05, startMs = Date.parse("2026-10-30T13:30:00Z")) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const close = from + ((to - from) * i) / (n - 1);
    out.push({
      t: startMs + i * 60000,
      open: i === 0 ? from : from + ((to - from) * (i - 1)) / (n - 1),
      high: close + wick,
      low: close - wick,
      close,
      volume: 1000,
    });
  }
  return out;
}

function pos(over) {
  return {
    symbol: "TEST", side: "long", status: "open",
    entry_price: 50, shares: 400, tcb: 20000,
    pressed_1r: false, pressed_2r: false, pressed_3r: false,
    presses: [], commission_fees: 0, peak_pl: 0, ...over,
  };
}

// --- 1. protective arming ----------------------------------------------------
// A long that has turned down hard must arm: the stock Vector scores the reversal.
{
  const bars = series(60, 52, 30);
  const p = pos({ entry_price: 60, shares: 500, tcb: 30000 });
  const a = assessProtectiveTrigger({
    system: "B", position: p, nowIso: "2026-10-30T15:00:00Z", candles: bars, price: 52,
  });
  check("arming: deteriorating long arms", a.action, "activate");
  check("arming: threshold used is B's 55", a.stock_threshold, 55);
  check("arming: high-water taken from the bar high, not the close",
    a.patch.protective_high_water_pl, r2((bars[bars.length - 1].high - 60) * 500));
  check("arming: patch carries the armed flag", a.patch.protective_stop_active, true);
}
// A calm long must not arm.
{
  const bars = series(50, 50.4, 30);
  const a = assessProtectiveTrigger({
    system: "B", position: pos({}), nowIso: "2026-10-30T15:00:00Z", candles: bars, price: 50.4,
  });
  check("arming: calm position does not arm", a.action, "hold");
}
// No candles and no score: never arm on an absent feed.
{
  const a = assessProtectiveTrigger({ system: "B", position: pos({}), nowIso: "2026-10-30T15:00:00Z", candles: null });
  check("arming: no feed never arms", a.action, "no_candles");
}
// An already-armed position is never re-armed.
{
  const a = assessProtectiveTrigger({
    system: "B", position: pos({ protective_stop_active: true, protective_high_water_pl: 400 }),
    nowIso: "2026-10-30T15:00:00Z", candles: series(60, 52, 30),
  });
  check("arming: already armed is skipped", a.action, "skipped");
}

// --- 2. the giveback the arming enables --------------------------------------
{
  // Armed at +$400 of high-water: the $350 buffer means it closes at +$50.
  const armed = pos({ protective_stop_active: true, protective_high_water_pl: 400 });
  const exit = decideTick({
    system: "B", position: armed, price: 50 + 50 / 400, nowIso: "2026-10-30T15:30:00Z", vectorScore: 10,
  });
  check("giveback: excused at the $350 buffer", exit.action, "exit");
  check("giveback: reason is protective_stop", exit.exit_reason, "protective_stop");

  // Ladder complete, so nothing but the giveback can act here.
  const armedFull = { ...armed, pressed_1r: true, pressed_2r: true, pressed_3r: true };
  const hold = decideTick({
    system: "B", position: armedFull, price: 50 + 349 / 400, nowIso: "2026-10-30T15:30:00Z", vectorScore: 10,
  });
  check("giveback: holds inside the buffer", hold.action, "hold");
}

// --- 3. the session close, on each account's own minute -----------------------
// From the 2026-11-25 session A, B and C close at 15:30 ET and record close_1530;
// D closes at the official 16:00 ET from 2026-11-27 and records close_1600.
// SESSION_CLOSE_MINUTE stays the shared 16:00 fallback for an account with no row of its own.
check("close: session end is 15:30 ET, D the official 16:00", [systemCloseMinute("B"), systemCloseMinute("C"), systemCloseMinute("ANEW"), systemCloseMinute("D")], [930, 930, 930, 960]);
check("close: 2026-10-29 19:30Z is 15:30 EDT", etMinuteOfDay("2026-10-29T19:30:00Z"), 930);
{
  const atMark = decideTick({
    system: "B", position: pos({}), price: 51, nowIso: "2026-10-29T19:30:00Z", vectorScore: 5,
  });
  check("close: an open position closes at 15:30 ET", atMark.exit_reason, "close_1530");
  const before = decideTick({
    system: "B", position: pos({}), price: 51, nowIso: "2026-10-29T19:29:00Z", vectorScore: 5,
  });
  check("close: not before 15:30 ET", before.action !== "exit", true);
}

// --- 4. the press ladder ------------------------------------------------------
{
  const lvl = press1Threshold("B");
  check("press: B's Press 1 level", lvl, 200);
  const p1 = decideTick({ system: "B", position: pos({}), price: 50 + lvl / 400 + 0.01, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("press: Press 1 fires at its level", p1.action, "press");
  check("press: Press 1 size is $40,000 of stock", p1.press_level, "1R");
  check("press: shares added", p1.shares_added, Math.floor(40000 / (50 + lvl / 400 + 0.01)));

  const p2 = decideTick({ system: "B", position: pos({ pressed_1r: true }), price: 50 + 400 / 400 + 0.01, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("press: Press 2 at +$400", p2.press_level, "2R");
  // DEFERRED FAILURE (Stage 1, owner's Option A): the original share-price percentage trail
  // check, preserved exactly as written. No live account runs that trail, so this is NOT working
  // live functionality; it is expected to fail until the shared configurable engine decides it.
  check("press: Press 2 activates the price trail", p2.patch.price_trail_active, true);
  check("press: B's $100 trail arms at +$400 in prior_patches",
    (p2.prior_patches || []).some((p) => p.price_trail_active === true), true);
  check("press: Press 2 itself arms no trail", p2.patch.price_trail_active ?? null, null);

  // Press 3 is +$1,100 from 2026-11-18, above the +$900 upside grid, so the grid is handed
  // in already standing at +$1,100 and the press is the next rule to act.
  const gridAt1100 = { profit_grid_active: true, last_profit_level: 1100, next_up_profit_level: 1200, next_down_profit_level: 1000 };
  const p3 = decideTick({ system: "B", position: pos({ pressed_1r: true, pressed_2r: true, partial_profit_taken: true, ...gridAt1100 }), price: 50 + 1100 / 400 + 0.01, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("press: Press 3 at +$1,100", p3.press_level, "3R");
  const noRepress = decideTick({ system: "B", position: pos({ pressed_1r: true, pressed_2r: true, pressed_3r: true }), price: 50 + 900 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("press: a completed ladder never presses again", noRepress.action !== "press", true);
}

// --- 5. stops, trail, vector, partial ----------------------------------------
{
  check("stop: B's hard stop", systemStop("B"), -1200);
  // DART C's hard stop moved to -$1,150 on 2026-11-24 (the owner's rule), on every position
  // and every date (tickRules.ruleKeyFor sends C to C_LEGACY, whose alias "C" carries the same
  // -$1,150). DART A keeps -$400 explicitly; B and D keep -$400.
  check("stop: C's hard stop is -$1,150", systemStop("C"), -1150);
  check("stop: C_LEGACY carries the same -$1,150", systemStop("C_LEGACY"), -1150);
  check("stop: A keeps -$400", systemStop("ANEW"), -400);
  const hard = decideTick({ system: "B", position: pos({}), price: 50 - 1201 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("stop: hard stop closes", hard.exit_reason, "realtime_stop_close");
  const justAbove = decideTick({ system: "B", position: pos({}), price: 50 - 1199 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("stop: just above the stop holds", justAbove.action, "hold");

  // DEFERRED FAILURE (Stage 1, owner's Option A): the original share-price percentage trail
  // check below is preserved exactly as written. No live account runs that trail, so this is NOT
  // working live functionality; it is expected to fail until the shared configurable engine decides it.
  // Trail: active, extreme 60 on a long at 1.75% once peak is below +$900.
  const trail = decideTick({
    system: "B", position: pos({ price_trail_active: true, price_trail_extreme: 60, peak_pl: 500 }),
    price: 60 * (1 - 0.0175), nowIso: "2026-10-30T15:00:00Z", vectorScore: 5,
  });
  check("trail: breach closes", trail.exit_reason, "price_trail_stop");

  // Trail: B gives back $100. An extreme of 60 on a long from 50 with 400 shares is a peak
  // of +$4,000, so the giveback closes at +$3,900, a price of 59.75. The peak and the extreme
  // must agree, and the quarter is already taken so no partial sale can act first.
  const trailGiveback = trailGivebackFor("B");
  check("trail: B's giveback is $100", trailGiveback, 100);
  const trailPeak = r2((60 - 50) * 400);
  const trail100 = decideTick({
    system: "B", position: pos({ price_trail_active: true, price_trail_extreme: 60, peak_pl: trailPeak, partial_profit_taken: true }),
    price: 60 - trailGiveback / 400, nowIso: "2026-10-30T15:00:00Z", vectorScore: 5,
  });
  check("trail: the $100 giveback closes at the breach", trail100.exit_reason, "price_trail_stop");

  // Vector exit at a crossed loss checkpoint.
  const vec = decideTick({ system: "B", position: pos({}), price: 50 - 150 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 70 });
  check("vector: a crossed -$100 checkpoint with score 70 exits", vec.exit_reason, "vector_exit");
  const held = decideTick({ system: "B", position: pos({}), price: 50 - 150 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 64 });
  check("vector: score 64 holds the checkpoint", held.action, "hold");
  const gap = decideTick({ system: "B", position: pos({}), price: 50 - 150 / 400, nowIso: "2026-10-30T14:00:00Z" });
  check("vector: no score is a data gap, never a guess", gap.action, "needs_vector");

  // Profit Protection: B sells 25% once at +$850, C takes its quarter at +$1,400 from
  // 2026-11-25 (the owner's rule), D adopted the same +$850 row on 2026-11-16 (rule 7),
  // and A keeps its own +$850 row from 2026-11-25. E was removed 2026-11-10.
  check("partial: C takes a quarter at +$1,400", partialProfitPolicy("C"), { threshold: 1400, fraction: 0.25 });
  check("partial: B takes a quarter at +$1,850", partialProfitPolicy("B"), { threshold: 1850, fraction: 0.25 });
  check("partial: D takes a quarter at +$850 (C's rule 7, adopted 2026-11-16)", partialProfitPolicy("D"), { threshold: 850, fraction: 0.25 });
  check("partial: E has no row", partialProfitPolicy("E"), null);
  const part = decideTick({ system: "B", position: pos({}), price: 50 + 1900 / 400, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("partial: a quarter of the shares is sold", [part.action, part.sold_shares], ["partial", 100]);
  check("partial: 400 → 300", part.remaining_shares, 300);
  const twice = decideTick({ system: "B", position: pos({ partial_profit_taken: true, shares: 300, tcb: 15000 }), price: 50 + 1900 / 300, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("partial: never fires twice", twice.action !== "partial", true);

  // DART D (2026-11-16, level +$200 from 2026-11-18, the owner's STEP 6): ONE press, sized
  // against the day's buying power. No Press 2 and no Press 3 exist on D, and the press
  // no longer starts a trail — rule 8 arms D's $100 giveback trail at +$500 of P&L.
  const dPress = decideTick({
    system: "D", halted: false, position: pos({}), price: 50 + 200 / 400,
    pressSizeUsd: 20250, nowIso: "2026-11-06T15:00:00Z", vectorScore: 5,
  });
  check("press: D presses once at +$200", dPress.action, "press");
  check("press: D's one press adds the sized amount", [dPress.shares_added, dPress.shares_after], [400, 800]);
  check("press: D's press does not start the trail (rule 8 arms it at +$500)", dPress.patch.price_trail_active ?? false, false);
  check("press: D never takes a Press 2", dPress.patch.pressed_2r, false);
  const dSecond = decideTick({
    system: "D", halted: false,
    position: pos({ pressed_1r: true, shares: 800, tcb: 40150, price_trail_active: true, price_trail_extreme: 50.375 }),
    price: 50 + 750 / 800, pressSizeUsd: 20250, nowIso: "2026-11-06T15:00:00Z", vectorScore: 5,
  });
  check("press: D takes no press above +$700 or +$800", dSecond.action, "hold");
  const dNoBudget = decideTick({ system: "D", halted: false, position: pos({}), price: 50 + 200 / 400, nowIso: "2026-11-06T15:00:00Z", vectorScore: 5 });
  check("press: D never presses an unmeasured amount", dNoBudget.action, "needs_budget");
}

// --- 6. the closed-position guard (duplicate prevention at the rule level) ----
{
  const closed = decideTick({ system: "B", position: pos({ status: "closed" }), price: 51, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("guard: a closed position decides nothing", closed.action, "skipped");
  check("guard: reason is already_closed", closed.reason, "already_closed");
  // No DART is halted today (A, B, C and D all trade, E is gone), so the guard is
  // driven with the caller's own halt flag — the switch the worker uses.
  const halted = decideTick({ system: "B", halted: true, position: pos({}), price: 51, nowIso: "2026-10-30T14:00:00Z", vectorScore: 5 });
  check("guard: a halted account trades nothing", halted.action, "halted");
}

// --- report ------------------------------------------------------------------
export function run() {
  const failed = results.filter((r) => !r.ok);
  return { total: results.length, passed: results.length - failed.length, failed, results };
}

const isMain = process.argv[1] && process.argv[1].endsWith("migrationSelfTest.js");
if (isMain) {
  const r = run();
  for (const c of r.results) console.log(`${c.ok ? "pass" : "FAIL"}  ${c.name}${c.ok ? "" : ` — got ${JSON.stringify(c.actual)}, expected ${JSON.stringify(c.expected)}`}`);
  console.log(`\n${r.passed}/${r.total} passed`);
  if (r.failed.length) {
    console.log("FAILED — do not activate Render.");
    process.exit(1);
  }
  console.log("All migration checks pass.");
}