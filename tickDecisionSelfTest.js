// tickDecisionSelfTest.js — pins the portable decision engine to the live rules.
//
//     node render-worker/tickDecisionSelfTest.js
//
// Every expected value below was derived by hand from the Base44 source
// (shared/cloneTick.ts and the modules it imports), not from running this engine —
// so a passing run proves the port agrees with the live rules rather than with
// itself. Exit code 0 = the engine may be used for shadow comparison. Exit code 1 =
// do NOT advance: the failing case names the rule that diverged.
//
// No network, no database, no clock, no trading record. Pure arithmetic.

import { decideTick } from "./tickDecisionCore.js";
import { press1Threshold, press2Threshold, press3Threshold, systemStop, protectivePolicy, partialProfitPolicy, autoArmPolicy, pressPlan, vectorExitThreshold, ruleKeyFor, systemCloseMinute, closeReasonFor, C_TRAIL_ARM_PL, C_TRAIL_GIVEBACK_USD, trailGivebackFor, trailArmPlFor } from "./tickRules.js";
import { computeVector } from "./vectorCore.js";

const NOW = "2026-10-09T15:00:00.000Z";

const pos = (over) => ({
  id: "p1",
  status: "open",
  symbol: "TEST",
  side: "long",
  entry_time: "2026-10-09T13:30:00.000Z",
  entry_price: 100,
  shares: 200,
  tcb: 20000,
  peak_pl: 0,
  pressed_1r: false,
  pressed_2r: false,
  pressed_3r: false,
  protective_stop_active: false,
  price_trail_active: false,
  checked_loss_levels: [],
  profit_grid_active: false,
  commission_fees: 0,
  presses: [],
  ...(over || {}),
});

const tick = (system, position, price, extra) =>
  decideTick({ system, position, price, nowIso: NOW, ...(extra || {}) });

const cases = [];
function check(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  cases.push({ name, pass, actual, expected });
}

// --- RULE TABLE MIRROR ---------------------------------------------------------
check("Press 1 per system: A, B and C_LEGACY at +$200, C and D (C replica, 2026-11-26) at +$225, an unlisted key at +$200", [press1Threshold("ANEW"), press1Threshold("B"), press1Threshold("C"), press1Threshold("C_LEGACY"), press1Threshold("D"), press1Threshold("A")], [200, 200, 225, 200, 225, 200]);
check("hard stop per system: A -$400, B -$900 (owner, 2026-12-10), C -$1,150 (C's own move 2026-11-24; A kept -$400), D -$1,150 (C replica, 2026-11-26)", [systemStop("ANEW"), systemStop("B"), systemStop("C"), systemStop("D")], [-400, -900, -1150, -1150]);
// C's cutover was CANCELLED, so EVERY C position — whatever its entry time, and a row
// with none — resolves to C_LEGACY, whose hard stop is -$1,150 from 2026-11-24 (the owner's
// rule); the "C" alias carries the same number.
check("every C position resolves to C_LEGACY at -$1,150", [ruleKeyFor("C", { entry_time: "2026-11-13T14:00:00.000Z" }), ruleKeyFor("C", { entry_time: "2026-11-16T16:00:00.000Z" }), ruleKeyFor("C", {}), systemStop("C_LEGACY"), systemStop("C")], ["C_LEGACY", "C_LEGACY", "C_LEGACY", -1150, -1150]);
check("ruleKeyFor leaves every other account untouched", [ruleKeyFor("B", { entry_time: "2026-11-13T14:00:00.000Z" }), ruleKeyFor("ANEW", { entry_time: "2026-11-13T14:00:00.000Z" }), ruleKeyFor("D", {})], ["B", "ANEW", "D"]);
// Every live account carries its own row; the shared -$1,700 survives only as the
// fallback for a legacy record such as DART A's old "A" alias.
check("an unlisted legacy system falls back to the shared -$1,700", systemStop("A"), -1700);
check("protective policy: A, B, C and D all carry 101/101, so no Vector can arm any of them; A and B keep $250, C and C_LEGACY carry C's own $350 (2026-11-25), D its own $350 replica row (2026-11-26)", [protectivePolicy("ANEW").stockThreshold, protectivePolicy("ANEW").marketThreshold, protectivePolicy("ANEW").buffer, protectivePolicy("B").stockThreshold, protectivePolicy("B").marketThreshold, protectivePolicy("B").buffer, protectivePolicy("C").stockThreshold, protectivePolicy("C").marketThreshold, protectivePolicy("C").buffer, protectivePolicy("C_LEGACY").stockThreshold, protectivePolicy("C_LEGACY").marketThreshold, protectivePolicy("D").buffer], [101, 101, 250, 101, 101, 250, 101, 101, 350, 101, 101, 350]);
check("D is C's replica (2026-11-26): no Protective Stop, Press 1 +$225, no single-press plan", [protectivePolicy("D").stockThreshold, protectivePolicy("D").marketThreshold, press1Threshold("D"), pressPlan("D")], [101, 101, 225, null]);
check("D's protective row is its OWN object, not C's, with C's numbers", [protectivePolicy("D") !== protectivePolicy("C"), protectivePolicy("D").buffer, protectivePolicy("C").buffer], [true, 350, 350]);
// A trades as ANEW in every table; "A" survives only as a legacy alias (protective
// policy keeps one so a historical record still resolves, the partial table does not).
check("Profit Protection: A and B sell 25% at +$850, C at +$1,400 (2026-11-25), D at +$1,400 (C replica, 2026-11-26); E and the 'A' alias have none", [partialProfitPolicy("ANEW"), partialProfitPolicy("B"), partialProfitPolicy("C"), partialProfitPolicy("D"), partialProfitPolicy("E"), partialProfitPolicy("A")], [{ threshold: 850, fraction: 0.25 }, { threshold: 850, fraction: 0.25 }, { threshold: 1400, fraction: 0.25 }, { threshold: 1400, fraction: 0.25 }, null, null]);

// Every loss level is pre-checked on the positions below, so no Vector checkpoint can
// act and the hard stop is the only rule that can speak on these prices.
const ALL_LOSS_LEVELS = Array.from({ length: 17 }, (_, i) => -100 * (i + 1));
const deep = () => pos({ checked_loss_levels: ALL_LOSS_LEVELS });

// --- 1. HARD STOP (B at its own -$1,400 from 2026-12-06) ----------------------
// long 200 sh, basis $20,000 at $93.00 -> P&L exactly -$1,400. (Before 2026-12-06 this
// section ran B at $94.00 / -$1,200; the cost lines below are recomputed for $93.00.)
// Fees at $94.00 were 3.18; at $93.00:
// order costs 1.29, slippage 1.86 -> 3.15 (orderCost/slippageCost, unchanged).
const t1 = tick("B", deep(), 93);
check("hard stop fires at -$1,400", [t1.action, t1.event, t1.exit_price, t1.gross_pl], ["exit", "realtime_stop_close", 93, -1400]);
check("hard stop costs", [t1.commission_fees, t1.net_pl], [3.15, -1403.15]);

// --- 1b. THE FOUR STOP LEVELS --------------------------------------------------
// DART A trades C's exit rule set from 2026-11-18 (STEP 1 part 2), so its hard loss stop
// AND its safety-net level are C's -$400. B -$1,200 and D -$400 are unchanged. Every C
// position, whatever its entry time, is the LEGACY row. 200 shares on a $20,000 basis:
// $98.00 is exactly -$400, $94.00 exactly -$1,200, $99.00 exactly -$200 and $99.50 -$100.
check("A closes at -$400 (C's stop, from 2026-11-18)", [tick("ANEW", deep(), 98).event, tick("ANEW", deep(), 98).gross_pl], ["realtime_stop_close", -400]);
check("A holds just above -$400", [tick("ANEW", deep(), 98.05).action], ["hold"]);
check("A and C no longer share a stop: A closes at $98.00, C holds", [tick("ANEW", deep(), 98).action, tick("C", deep(), 98).action], ["exit", "hold"]);
check("A no longer closes at -$1,200 or -$200", [tick("ANEW", deep(), 94).action, tick("ANEW", deep(), 99).action, tick("ANEW", deep(), 99.5).action], ["exit", "hold", "hold"]);
check("B closes at its own -$900 (owner, 2026-12-10)", [tick("B", deep(), 95.5).event, tick("B", deep(), 95.5).gross_pl], ["realtime_stop_close", -900]);
check("B holds just above -$900 ($95.51), and no longer closes at the old -$400; a -$1,400 print closes too", [tick("B", deep(), 95.51).action, tick("B", deep(), 98).action, tick("B", deep(), 93).event], ["hold", "hold", "realtime_stop_close"]);
check("C closes at -$1,150 (owner's rule, 2026-11-24)", [tick("C", deep(), 94.25).event, tick("C", deep(), 94.25).gross_pl], ["realtime_stop_close", -1150]);
check("C holds just above -$1,150 ($94.26 is -$1,148)", [tick("C", deep(), 94.26).action], ["hold"]);
check("C holds at the old -$400 that used to close it", [tick("C", deep(), 98).action, tick("C", deep(), 98.05).action], ["hold", "hold"]);
check("C is deep through -$1,150 at -$1,200, so that price still closes it", [tick("C", deep(), 94).action, tick("C", deep(), 94).event], ["exit", "realtime_stop_close"]);
// A C position opened on ANY later date runs the same -$1,150 — there is no cutover.
const cNew = () => pos({ checked_loss_levels: ALL_LOSS_LEVELS, entry_time: "2026-11-16T16:00:00.000Z" });
check("a later C position closes at the same -$1,150", [tick("C", cNew(), 94.25).event, tick("C", cNew(), 94.25).gross_pl], ["realtime_stop_close", -1150]);
check("a later C position holds just above -$1,150 and closes at -$1,150", [tick("C", cNew(), 94.26).action, tick("C", cNew(), 94.25).action], ["hold", "exit"]);
check("D (C replica, 2026-11-26) closes at -$1,150 and holds just above it, and holds at the old -$400", [tick("D", deep(), 94.25).event, tick("D", deep(), 94.25).gross_pl, tick("D", deep(), 94.26).action, tick("D", deep(), 98).action], ["realtime_stop_close", -1150, "hold", "hold"]);
check("no account borrows another's stop: each holds above its own level", [tick("D", deep(), 99).action, tick("ANEW", deep(), 99.5).action, tick("B", deep(), 99).action], ["hold", "hold", "hold"]);

// --- 1b. HARD LOSS STOP ON A SECOND VALID PRINT (2026-11-13 10:58 ET) ----------
// The live engine passes hardStopConfirm, so one print through the level arms the stop and the
// next print through it closes the position. The exit itself is untouched: same reason, same
// price, same costs. A caller that passes nothing — the replay, the sweeps, every case above —
// keeps the single-print behaviour those comparisons were built on.
const arming = { pending: false };
const confirmed = { pending: true };

const armTick = tick("B", deep(), 93, { hardStopConfirm: arming });
check("the first print through the hard stop only ARMS it", [armTick.action, armTick.reason, armTick.event ?? null], ["pending_confirm", "hard_stop_awaiting_second_print", null]);
check("the arming print writes nothing to the trade", [armTick.exit_price ?? null, armTick.gross_pl ?? null, armTick.net_pl ?? null], [null, null, null]);

const fireTick = tick("B", deep(), 93, { hardStopConfirm: confirmed });
check("the second print through the level CLOSES it, at the same numbers", [fireTick.action, fireTick.event, fireTick.exit_price, fireTick.gross_pl, fireTick.net_pl], ["exit", "realtime_stop_close", 93, -1400, t1.net_pl]);
check("a confirming print deeper through the level closes it too", [tick("B", deep(), 92.5, { hardStopConfirm: confirmed }).action, tick("B", deep(), 92.5, { hardStopConfirm: confirmed }).gross_pl], ["exit", -1500]);
check("a price back above the level holds and writes no exit", [tick("B", deep(), 95.55, { hardStopConfirm: confirmed }).action, tick("B", deep(), 95.55, { hardStopConfirm: confirmed }).exit_price ?? null], ["hold", null]);
check("without confirmation one print still exits (replay and sweeps unchanged)", tick("B", deep(), 93).action, "exit");
check("the confirmation covers every account's own stop", [tick("ANEW", deep(), 94, { hardStopConfirm: arming }).action, tick("C", deep(), 94, { hardStopConfirm: arming }).action, tick("D", deep(), 94, { hardStopConfirm: arming }).action], ["pending_confirm", "pending_confirm", "pending_confirm"]);

// DART C alone, at its own -$1,150 (owner's cases, 2026-11-24): 200 sh at $100, $20,000 basis.
// $94.26 is -$1,148 and holds; $94.25 is exactly -$1,150 — the first print arms it, the next
// print at or through the level closes it. $98.00, the old -$400, no longer closes C.
check("C holds at $94.26 (-$1,148)", tick("C", deep(), 94.26, { hardStopConfirm: arming }).action, "hold");
check("C's first print at $94.25 only arms it", [tick("C", deep(), 94.25, { hardStopConfirm: arming }).action, tick("C", deep(), 94.25, { hardStopConfirm: arming }).reason], ["pending_confirm", "hard_stop_awaiting_second_print"]);
const cFire = tick("C", deep(), 94.25, { hardStopConfirm: confirmed });
check("C's next print at $94.25 closes it", [cFire.action, cFire.event, cFire.exit_price, cFire.gross_pl], ["exit", "realtime_stop_close", 94.25, -1150]);
check("C's next print lower closes it too", [tick("C", deep(), 94, { hardStopConfirm: confirmed }).action, tick("C", deep(), 94, { hardStopConfirm: confirmed }).gross_pl], ["exit", -1200]);
check("C at -$400 (the old level) holds, armed or not", [tick("C", deep(), 98).action, tick("C", deep(), 98, { hardStopConfirm: confirmed }).action], ["hold", "hold"]);

// --- 2. PRESS 1 (B at +$200) --------------------------------------------------
// 200 sh at $101.00 -> P&L $200, sized $40,000 at that price -> 396 shares.
// Fees: commission 1.39 + clearing 0.08 + slippage 4.00.
const t2 = tick("B", pos(), 101.0);
check("press 1 at +$200", [t2.action, t2.event, t2.pl_raw], ["press", "press1", 200]);
check("press 1 sizing and cost", [t2.shares_added, t2.patch.tcb, t2.shares_after, t2.commission_fees], [396, 59996, 596, 5.47]);

// --- 3. DART D, THE C REPLICA (2026-11-26): C's PRESS LADDER, FIXED $40,000 -----
// D's single buying-power-sized press is removed. D presses C's three rungs at its OWN rows —
// +$225, +$350, +$1,100 — each at the fixed $40,000, exactly as C does. 200 sh at $101.125 is
// +$225 -> $40,000 at that price is 395 shares. Every D verdict here is also checked to be
// byte-for-byte C's verdict on the same tick.
const sameAsC = (position, price, extra) => {
  const c = tick("C", position, price, { halted: false, ...(extra || {}) });
  const d = tick("D", position, price, { halted: false, ...(extra || {}) });
  // From 2026-12-09 C has a $1,100 / $150 P&L trail and D has none, so the trail's own state
  // writes are the one thing set aside; every other field must still be identical.
  const strip = (v) => JSON.parse(JSON.stringify({ ...v, system: null }, (k, x) => (k === "price_trail_active" || k === "price_trail_activated_time" ? undefined : x)));
  const clean = (v) => { const o = strip(v); if (Array.isArray(o.prior_patches)) o.prior_patches = o.prior_patches.filter((p) => p && Object.keys(p).length); return o; };
  return JSON.stringify(clean(c)) === JSON.stringify(clean(d));
};
const t3 = tick("D", pos(), 101.125, { halted: false });
check("D presses Press 1 at +$225, $40,000", [t3.action, t3.event, t3.pl_raw, t3.press_size_usd, t3.press_level, t3.shares_added, t3.shares_after, t3.patch.tcb, t3.commission_fees], ["press", "press1", 225, 40000, "1R", 395, 595, 59944.38, 5.45]);
check("D's Press 1 starts no trail and is C's verdict exactly", [t3.patch.price_trail_active ?? null, sameAsC(pos(), 101.125)], [null, true]);
check("D does not press at +$224", tick("D", pos(), 101.12, { halted: false }).action, "hold");
check("D needs no daily budget to press (no single-press plan)", tick("D", pos(), 101.125, { halted: false }).action, "press");
const t3b = tick("D", pos({ pressed_1r: true, shares: 400, tcb: 40000 }), 100.875, { halted: false });
check("D presses Press 2 at +$350, $40,000, as C", [t3b.action, t3b.event, t3b.pl_raw, t3b.press_size_usd, t3b.shares_added, sameAsC(pos({ pressed_1r: true, shares: 400, tcb: 40000 }), 100.875)], ["press", "press2", 350, 40000, 396, true]);
const d3pos = pos({ pressed_1r: true, pressed_2r: true, shares: 400, tcb: 40000, profit_grid_active: true, last_profit_level: 1100, next_up_profit_level: 1200, next_down_profit_level: 1000 });
const t3c = tick("D", d3pos, 102.75, { halted: false, vectorScore: 5 });
// D's arm is its own +$900 from 2026-12-02, so this +$1,100 print arms D while C waits for
// +$1,400: the press itself is C's, the arming is D's own and is asserted on its own row below.
check("D presses Press 3 at +$1,100, $40,000, as C", [t3c.action, t3c.event, t3c.press_size_usd, t3c.shares_added, (t3c.prior_patches || []).some((p) => p && p.protective_stop_active === true)], ["press", "press3", 40000, 389, true]);
// The same print that reaches +$1,400 sells 25% and arms the Automatic Hard Stop, as C.
const t3d = tick("D", pos(), 107, { halted: false, vectorScore: 30 });
check("D sells 25% at +$1,400 and arms on the same print, as C", [t3d.action, t3d.event, (t3d.prior_patches || [])[0]?.protective_high_water_pl, sameAsC(pos(), 107, { vectorScore: 30 })], ["partial", "partial_profit_exit", 1400, true]);

// --- 4. A (ANEW) CARRIES C'S 25% SALE AT +$850 -------------------------------
// A trades C's exit set from 2026-11-18, so its Profit Protection is C's: a quarter,
// once, at +$850. 200 sh at $110 on a $100 basis is +$2,000.
const t4 = tick("ANEW", pos(), 110, { vectorScore: 30 });
check("A sells 25% at +$850 (its own row from 2026-11-25)", [t4.action, t4.event, t4.sold_shares, t4.remaining_shares, t4.gross_pl], ["partial", "partial_profit_exit", 50, 150, 500]);

// --- 5. A (ANEW) HAS NO VECTOR EXIT — EXACTLY LIKE C -------------------------
// C's Vector Exit was removed on 2026-11-15 (101 is unreachable) and A carries C's row
// from 2026-11-18, so the same position at the same price must produce the SAME verdict
// on both accounts: no vector_profit_exit, C's quarter sold, C's automatic arm behind it.
const t5 = tick("ANEW", pos(), 105, { vectorScore: 70 });
const t5C = tick("C", pos(), 105, { vectorScore: 70 });
check("at +$1,000 A sells its quarter while C waits for +$1,400 (their rows parted on 2026-11-25)", [t5.action, t5.event, t5.sold_shares, t5C.sold_shares ?? null, t5C.event === "partial_profit_exit"], ["partial", "partial_profit_exit", 50, null, false]);
// VECTOR EXIT REMOVED (2026-11-29): C no longer opens the upside grid at +$900, so this
// +$1,000 print now reaches C's press ladder instead of returning a grid activation.
check("neither account can exit on the Vector any more, and C reaches its press ladder", [t5.event, t5C.action, t5C.event, t5.vector_level ?? null, t5C.vector_level ?? null], ["partial_profit_exit", "press", "press1", null, null]);

// --- 5b. B'S 25% SALE AT +$1,850 (added 2026-11-10, at the owner's direction) --
// The same position at +$2,000 sells a quarter of its 200 shares before anything
// else: 50 shares at $110 on a $100 cost basis, so $500 banked gross.
const t5b = tick("B", pos(), 110, { vectorScore: 70 });
check(
  "B sells 25% at +$1,850",
  [t5b.action, t5b.event, t5b.fraction, t5b.sold_shares, t5b.remaining_shares, t5b.gross_pl],
  ["partial", "partial_profit_exit", 0.25, 50, 150, 500]
);
check(
  "B's sale patches the position",
  [t5b.patch.shares, t5b.patch.partial_profit_taken, t5b.patch.partial_exits.length],
  [150, true, 1]
);
check("B holds below +$850", tick("B", pos(), 104, { vectorScore: 20 }).action === "partial", false);
check(
  "B sells only once",
  tick("B", pos({ partial_profit_taken: true, partial_exits: [{ gross_pl: 500 }] }), 110, { vectorScore: 70 }).action === "partial",
  false
);

// --- 6. DOWNSIDE VECTOR EXIT (score 80) --------------------------------------
// B's stop is -$1,200, so this price is -$300: crossed checkpoints without the stop.
const t6 = tick("B", pos(), 98.5, { vectorScore: 80 });
const t6C = tick("C", pos(), 98.5, { vectorScore: 80 });
check("no Vector score can close B — it answers exactly as C does", [t6.action, t6.action === t6C.action, t6.event === "vector_exit", t6.vector_level ?? null], ["hold", true, false, null]);

// --- 7. DOWNSIDE VECTOR HOLD (score 40) --------------------------------------
const t7 = tick("B", pos(), 98.5, { vectorScore: 40 });
check("no loss checkpoint is read or written any more", [t7.action, t7.event, t7.patch.checked_loss_levels ?? null, t7.patch.vector_checkpoints ?? null], ["hold", "hold", null, null]);

// --- 8. PROTECTIVE GIVEBACK ---------------------------------------------------
// high-water $1,300, buffer $250 (B's own row from 2026-11-24) -> protected $1,050; P&L $940 breaches it.
const t8 = tick("B", pos({ protective_stop_active: true, protective_high_water_pl: 1300 }), 104.7);
check("protective giveback exits", [t8.action, t8.event, t8.gross_pl, t8.commission_fees, t8.net_pl], ["exit", "protective_stop", 940, 3.45, 936.55]);

// --- 9. PROTECTIVE HIGH-WATER RATCHET (no breach) -----------------------------
const t9 = tick("B", pos({ protective_stop_active: true, protective_high_water_pl: 1000 }), 106, { vectorScore: 20 });
const t9C = tick("C", pos({ protective_stop_active: true, protective_high_water_pl: 1000 }), 106, { vectorScore: 20 });
check("from 2026-11-25 B sells its quarter at +$850 where C waits for +$1,400 and presses (no grid any more)", [t9.action, t9.event, t9C.action, t9C.event], ["partial", "partial_profit_exit", "press", "press1"]);

// --- 10. PRICE TRAIL (C HAS NONE FROM 2026-11-24; A AND D KEEP THE $100) -------
// DART C's $100 giveback trail was REMOVED (owner, in force from the 2026-11-24 session): C
// resolves to C_LEGACY, both keys are gone from TRAIL_GIVEBACK_BY_SYSTEM and both are in
// NO_PRICE_TRAIL_SYSTEMS, so a C position has no trail at all — it neither arms nor breaches,
// and it never falls back to the share-price percentage trail.
// Kept as the fixture the A case below uses.
const cTrail = (over) => pos({ price_trail_active: true, peak_pl: 3000, pressed_1r: true, pressed_2r: true, pressed_3r: true, partial_profit_taken: true, ...(over || {}) });
// The owner's case: +$600, then +$490. No trail exists, so both are a hold and nothing arms.
const cNoTrail = (over) => pos({ pressed_1r: true, pressed_2r: true, pressed_3r: true, partial_profit_taken: true, ...(over || {}) });
const t10 = tick("C", cNoTrail(), 103, { halted: false });
const t10b = tick("C", cNoTrail({ peak_pl: 600 }), 102.45, { halted: false });
check("C has no trail: +$600 then +$490 holds, and no trail is ever armed", [t10.action, (t10.prior_patches || []).some((p) => p && p.price_trail_active === true), t10b.action, t10b.event ?? null], ["hold", false, "hold", "hold"]);
check("C and C_LEGACY carry the $150 giveback (from 2026-12-09); A still has $100", [trailGivebackFor("C"), trailGivebackFor("C_LEGACY"), trailGivebackFor("ANEW")], [150, 150, 100]);
// Arming: +$500 of peak P&L starts nothing on C.
const t10d = tick("C", cNoTrail({ peak_pl: 499 }), 102.49, { halted: false });
const t10e = tick("C", cNoTrail({ peak_pl: 500 }), 102.5, { halted: false });
check("C's trail no longer arms at +$500", [(t10d.prior_patches || []).some((p) => p && p.price_trail_active === true), (t10e.prior_patches || []).some((p) => p && p.price_trail_active === true)], [false, false]);

// DART D (2026-11-26, the C replica): NO TRAIL OF ANY KIND, exactly as C — no giveback row,
// in NO_PRICE_TRAIL_SYSTEMS, never arms at +$500 and never falls back to the price trail.
const t10f = tick("D", cNoTrail(), 103, { halted: false });
const t10g = tick("D", cNoTrail({ peak_pl: 600 }), 102.45, { halted: false });
check("D has no trail: +$600 then +$490 holds, and no trail is ever armed", [t10f.action, (t10f.prior_patches || []).some((p) => p && p.price_trail_active === true), t10g.action, t10g.event ?? null], ["hold", false, "hold", "hold"]);
const t10h = tick("D", cNoTrail({ peak_pl: 500 }), 102.5, { halted: false });
check("D's trail does not arm at +$500 and D has no giveback row", [trailGivebackFor("D"), (t10h.prior_patches || []).some((p) => p && p.price_trail_active === true)], [null, false]);
// DART A (2026-11-18): the identical $100 giveback trail, and no price trail at all.
const aTrail = tick("ANEW", cTrail(), 114, { halted: false });
check("A's trail exits on C's $100 giveback from its peak", [aTrail.action, aTrail.event, aTrail.stop_detail.trail_pct, aTrail.stop_detail.trail_protected], ["exit", "price_trail_stop", null, 2900]);
const aArmLow = tick("ANEW", pos({ peak_pl: 499 }), 102.49, { halted: false });
const aArmAt = tick("ANEW", pos({ peak_pl: 500 }), 102.5, { halted: false });
check("A's trail arms exactly at +$500 and writes no price extreme", [(aArmLow.prior_patches || []).length, (aArmAt.prior_patches || []).filter((p) => p && p.price_trail_active === true), (aArmAt.prior_patches || []).some((p) => p && p.price_trail_extreme != null)], [0, [{ price_trail_active: true, price_trail_activated_time: NOW }], false]);
// DART B'S OWN SWITCH-ON LEVEL (2026-11-24, the owner's rule): B's $100 trail switches on at
// +$400 of position P&L, not +$500, and not one dollar early — +$390 starts nothing. A and D
// keep the shared +$500. Only the switch-on level moves: every giveback is still $100.
const bArmLow = tick("B", pos({ peak_pl: 390 }), 101.5, { halted: false });
const bArmAt = tick("B", pos({ peak_pl: 400 }), 101.5, { halted: false });
check("B's trail switches on at exactly +$400 and not at +$390", [trailArmPlFor("B"), (bArmLow.prior_patches || []).some((p) => p && p.price_trail_active === true), (bArmAt.prior_patches || []).filter((p) => p && p.price_trail_active === true)], [400, false, [{ price_trail_active: true, price_trail_activated_time: NOW }]]);
const aArm400 = tick("ANEW", pos({ peak_pl: 400 }), 101.5, { halted: false });
check("A still switches its trail on at +$500, not +$400", [trailArmPlFor("ANEW"), (aArm400.prior_patches || []).some((p) => p && p.price_trail_active === true)], [500, false]);
check("the giveback rows: A $100, B $300 (from 2026-12-07), C and C_LEGACY $150 (from 2026-12-09); D has none", [trailGivebackFor("ANEW"), trailGivebackFor("B"), trailGivebackFor("C"), trailGivebackFor("C_LEGACY"), trailGivebackFor("D")], [100, 300, 150, 150, null]);
// DART C's P&L trail (owner, 2026-12-08 16:52 ET, from the 2026-12-09 session): switches on at
// +$1,100 of position P&L, closes on the first print at or below the highest P&L since minus $150.
const c11a = tick("C", cNoTrail({ peak_pl: 1090 }), 105.45, { halted: false });
const c11b = tick("C", cNoTrail({ peak_pl: 1090 }), 105.5, { halted: false });
check("C's trail switches on at exactly +$1,100 and not at +$1,090", [trailArmPlFor("C"), trailArmPlFor("C_LEGACY"), (c11a.prior_patches || []).some((p) => p && p.price_trail_active === true), (c11b.prior_patches || []).some((p) => p && p.price_trail_active === true)], [1100, 1100, false, true]);
const c11c = tick("C", cNoTrail({ price_trail_active: true, peak_pl: 1300 }), 105.8, { halted: false });
const c11d = tick("C", cNoTrail({ price_trail_active: true, peak_pl: 1300 }), 105.75, { halted: false });
check("C armed at a +$1,300 high holds at +$1,160 and exits at +$1,150 ($150 giveback)", [c11c.action, c11c.pl_raw, c11d.action, c11d.event, c11d.pl_raw], ["hold", 1160, "exit", "price_trail_stop", 1150]);
check("D still has no trail: no arming at +$1,100", [(tick("D", cNoTrail({ peak_pl: 1090 }), 105.5, { halted: false }).prior_patches || []).some((p) => p && p.price_trail_active === true)], [false]);

// --- 11. PRESS 3 PRECEDENCE --------------------------------------------------
// 400 sh at $102.75 -> P&L $1,100, sized $40,000 at that price -> 389 shares.
// Fees: commission 1.36 + clearing 0.08 + slippage 4.00.
// Press 3 moved to +$1,100 on 2026-11-18. The +$900 upside grid used to be resolved first
// and could return before this rung; it is REMOVED (2026-11-29), so the ladder is reached on
// the first eligible print. The position is still handed in carrying old grid state, to pin
// that stale state can no longer intercept the press.
const gridAt1100 = { profit_grid_active: true, last_profit_level: 1100, next_up_profit_level: 1200, next_down_profit_level: 1000 };
const t11 = tick("B", pos({ pressed_1r: true, pressed_2r: true, shares: 400, tcb: 40000, ...gridAt1100 }), 102.75, { vectorScore: 5 });
const t11C = tick("C", pos({ pressed_1r: true, pressed_2r: true, shares: 400, tcb: 40000, ...gridAt1100 }), 102.75, { vectorScore: 5 });
check("on a press-3 tick B sells its quarter at +$850 while C presses (its sale waits for +$1,400)", [t11.action, t11.event, t11.sold_shares ?? null, t11C.action, t11C.event, t11C.shares_added ?? null], ["partial", "partial_profit_exit", 100, "press", "press3", 389]);

// --- 12. HALTED ACCOUNT: no writes, no decisions -----------------------------
// No DART is halted today — A, B, C and D all trade and E is gone from the engine —
// so the guard is driven with the caller's own halt flag, the switch the worker uses.
const t12 = decideTick({ system: "B", position: pos(), price: 91.5, nowIso: NOW, halted: true });
check("halted account decides nothing", [t12.action, t12.halted, t12.patch], ["halted", true, undefined]);
check("halted account would otherwise stop out at this price", tick("B", pos(), 91.5).action, "exit");

// --- 13. NO VECTOR IS NEEDED TO DECIDE (2026-11-29) --------------------------
// The engine used to defer with "needs_vector" when a crossed loss checkpoint had no
// score. Nothing reads a score now, so a tick can never be held up waiting for one.
const t13 = tick("B", pos(), 98.5);
check("a crossed loss level needs no score and asks for nothing", [t13.action, t13.pending_step ?? null, t13.vector_score ?? null], ["hold", null, null]);

// --- 14. SHORT SIDE FEES (press is a SELL for a short) -----------------------
const t14 = tick("ANEW", pos({ side: "short" }), 98.75);
check("short press 1", [t14.action, t14.event, t14.pl_raw, t14.shares_added, t14.shares_after, t14.commission_fees], ["press", "press1", 250, 405, 605, 6.68]);

// --- 15. HOLD LEAVES THE POSITION UNTOUCHED EXCEPT THE MARKS ----------------
const t15 = tick("B", pos({ pressed_1r: true, pressed_2r: true, price_trail_active: true, price_trail_extreme: 101 }), 100.9);
check("hold writes display marks only", [t15.action, t15.event, Object.keys(t15.patch).sort()], ["hold", "hold", ["current_pl", "current_price", "peak_pl"]]);

// --- 16. CANDLES ARE NOT SCORED FOR A DECISION ANY MORE (2026-11-29) ---------
// Vector Exit is removed, so no score is read for a decision: candles and the live zero
// fallback change nothing, and no checkpoint is written.
// A clean 0.20-a-bar drift against a long: the Vector must read this as reversal.
function driftAgainst(side, n = 20) {
  const out = [];
  let p = 100;
  const sign = side === "long" ? -1 : 1;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o + sign * 0.2;
    out.push({ open: o, high: Math.max(o, c) + 0.02, low: Math.min(o, c) - 0.02, close: c, volume: 5000 });
    p = c;
  }
  return out;
}
const driftBars = driftAgainst("long");
// 200 sh at 100, price 99.40 -> P&L -$120, so the -$100 checkpoint is crossed and
// the score decides it. No vectorScore argument: the candles must supply it.
const t16 = decideTick({ system: "B", position: pos(), price: 99.4, nowIso: NOW, candles: driftBars });
check("candles are not scored and no checkpoint is written", [t16.action, t16.event, t16.vector_source ?? null, t16.vector_score ?? null, t16.patch.vector_checkpoints ?? null], ["hold", "hold", null, null, null]);

// The live engine's own fallback (0 when its candle fetch is empty) must be opt-in,
// and when opted in the decision must match Base44 rather than deferring.
const t17 = decideTick({ system: "B", position: pos(), price: 99.4, nowIso: NOW, liveZeroFallback: true });
check("the live zero fallback changes nothing", [t17.action, t17.event, t17.vector_source ?? null], ["hold", "hold", null]);

// --- 18. THE +$2,000 AUTO-ARM (B and A from 2026-11-09; D carries B's whole set) --
// decideTick never arms: engineShadow applies autoArmPolicy(system) to the verdict.
// These pin the table so the row cannot move back silently.
check("A arms at +$1,000, C at +$1,400 (the print the 25% sale fires on), D at its own +$900 from 2026-12-02; B has NO automatic arm from 2026-11-25", [autoArmPolicy("ANEW"), autoArmPolicy("B"), autoArmPolicy("C"), autoArmPolicy("D")], [1000, null, 1400, 900]);
check("B sells 25% once at +$850", partialProfitPolicy("B"), { threshold: 850, fraction: 0.25 });
check("A sells C's quarter at +$850 (A carries C's exit set from 2026-11-18)", partialProfitPolicy("ANEW"), { threshold: 850, fraction: 0.25 });
check("D sells a quarter at +$1,400 (C replica, 2026-11-26)", partialProfitPolicy("D"), { threshold: 1400, fraction: 0.25 });
check("C sells a quarter at +$1,400 from 2026-11-25 (the owner's rule)", partialProfitPolicy("C"), { threshold: 1400, fraction: 0.25 });
check("E has no row in any rule table", [partialProfitPolicy("E"), autoArmPolicy("E"), pressPlan("E")], [null, null, null]);
check("D's press ladder is C's: +$225 / +$350 / +$1,100 on its own rows, no single-press plan (C replica, 2026-11-26)", [press1Threshold("D"), press2Threshold("D"), press3Threshold("D"), pressPlan("D"), press1Threshold("C"), press2Threshold("C"), press3Threshold("C")], [225, 350, 1100, null, 225, 350, 1100]);
// The Protective Stop and the Vector Exit were REMOVED from C on 2026-11-15 and from D on
// 2026-11-16 (the owner's rule sets): both thresholds are unreachable on every C and D row,
// so neither rule can act on a C or a D position. A carries C's rows from 2026-11-18;
// B carries C's rows from 2026-11-24, so all four accounts read the same numbers.
check(
  "A, B, C and D can never arm (101/101)",
  [protectivePolicy("C").stockThreshold, protectivePolicy("C").marketThreshold, protectivePolicy("C_LEGACY").stockThreshold, protectivePolicy("C_LEGACY").marketThreshold, protectivePolicy("D").stockThreshold, protectivePolicy("D").marketThreshold, protectivePolicy("B").stockThreshold, protectivePolicy("B").marketThreshold],
  [101, 101, 101, 101, 101, 101, 101, 101]
);
check("giveback after the automatic arm: A and B $250, C, C_LEGACY and D (C replica) $350", [protectivePolicy("ANEW").buffer, protectivePolicy("C").buffer, protectivePolicy("C_LEGACY").buffer, protectivePolicy("D").buffer, protectivePolicy("B").buffer], [250, 350, 350, 350, 250]);

// --- 18b. D IS C'S REPLICA (2026-11-26, the owner's direction) ------------------
// Every row D resolves must equal C's EFFECTIVE row: C's own name for the presses, Profit
// Protection and the automatic arm, and C_LEGACY (where every C position resolves through
// ruleKeyFor) for the hard stop, the Protective Stop, the trail and the session close.
check("D's every row equals C's effective row, field for field — the arm row (D's own +$900 from 2026-12-02), the session close (D's own 12:30 from 2026-12-05) and the trail (C's own $1,100 / $150 from 2026-12-09) excepted",
  [press1Threshold("D"), press2Threshold("D"), press3Threshold("D"), pressPlan("D"), partialProfitPolicy("D"),
   systemStop("D"), protectivePolicy("D").stockThreshold, protectivePolicy("D").marketThreshold, protectivePolicy("D").buffer, vectorExitThreshold("D")],
  [press1Threshold("C"), press2Threshold("C"), press3Threshold("C"), pressPlan("C"), partialProfitPolicy("C"),
   systemStop("C_LEGACY"), protectivePolicy("C_LEGACY").stockThreshold, protectivePolicy("C_LEGACY").marketThreshold, protectivePolicy("C_LEGACY").buffer, vectorExitThreshold("C_LEGACY")]);
check("D's automatic arm is its own from 2026-12-02: +$900, while C's stays +$1,400", [autoArmPolicy("D"), autoArmPolicy("C")], [900, 1400]);
// THE SESSION CLOSE IS THE SAME FOR BOTH AGAIN (restored 2026-12-01): D's 2026-11-27 move to the
// official 16:00 is undone, so D closes at 15:30 and records close_1530 exactly as C does.
// The automatic arm resolves inside decideTick for both accounts, with the same patch.
const armC = tick("C", pos({ partial_profit_taken: true }), 107, { halted: false });
const armD = tick("D", pos({ partial_profit_taken: true }), 107, { halted: false });
check("C and D decide a +$1,400 tick identically: same action, same state writes",
  [armD.action === armC.action, (armD.prior_patches || []).length, JSON.stringify((armC.prior_patches || []).filter((p) => !("price_trail_active" in p))) === JSON.stringify(armD.prior_patches), (armD.prior_patches || [])[0]?.protective_high_water_pl],
  [true, 1, true, 1400]);
// A is untouched: still +$200 at a fixed $40,000, three rungs.
const pA = tick("ANEW", pos(), 101.25, { halted: false });
check("A still presses at +$200, $40,000 (unchanged)", [pA.event, pA.pl_raw, pA.press_size_usd, pA.shares_added, press1Threshold("ANEW"), pressPlan("ANEW")], ["press1", 250, 40000, 395, 200, null]);
// The threshold table stays as the research record it always was; the ACTIVE path no
// longer reads it at all (see section 20).
check("the research threshold table is unchanged", [vectorExitThreshold("C"), vectorExitThreshold("C_LEGACY"), vectorExitThreshold("D"), vectorExitThreshold("ANEW"), vectorExitThreshold("B")], [101, 101, 101, 101, 101]);

// --- 19. THE SESSION CLOSE, PER ACCOUNT ---------------------------------------
// Every account closes its book at 15:30 ET from the 2026-11-25 session and records
// close_1530 (the owner's direction, 2026-11-24): A, B, C and D, the same minute and the
// same reason. D's 2026-11-27 move to the official 16:00 is undone (2026-12-01), so D is
// back on that row. 2026-11-16 remains the one full-session exception A, C and D carry,
// where they run to the shared 16:00 and record close_1600.
const quiet = { partial_profit_taken: true, pressed_1r: true, pressed_2r: true, pressed_3r: true };
const at = (iso, system) => decideTick({ system, position: pos(quiet), price: 100.5, nowIso: iso });
check("session close per account: A at 15:30 with close_1530, B at 12:00 with close_1200 (2026-12-06), C at 12:00 with close_1200 (2026-12-07 18:58 ET), D at 12:30 with close_1230 (2026-12-05)",
  [systemCloseMinute("C"), systemCloseMinute("C_LEGACY"), systemCloseMinute("B"), systemCloseMinute("D"), systemCloseMinute("ANEW"), closeReasonFor("C"), closeReasonFor("B"), closeReasonFor("ANEW"), closeReasonFor("D")],
  [720, 720, 720, 750, 930, "close_1200", "close_1200", "close_1530", "close_1230"]);
// 20:29Z = 15:29 ET, 20:31Z = 15:31 ET on 2026-11-17 (EST).
// B closes at 12:00 ET from 2026-12-06 (owner's direction): 16:59Z (11:59 ET) holds and
// 17:01Z (12:01 ET) closes as close_1200.
check("B is still open at 11:59 and closed at 12:01 with close_1200",
  [at("2026-11-17T16:59:00.000Z", "B").action, at("2026-11-17T17:01:00.000Z", "B").action, at("2026-11-17T17:01:00.000Z", "B").exit_reason],
  ["hold", "exit", "close_1200"]);
check("A is still open at 15:29 and closed at 15:31 with close_1530",
  [at("2026-11-17T20:29:00.000Z", "ANEW").action, at("2026-11-17T20:31:00.000Z", "ANEW").action, at("2026-11-17T20:31:00.000Z", "ANEW").exit_reason],
  ["hold", "exit", "close_1530"]);
// C closes at 12:00 ET, the same as B (owner's direction, 2026-12-07 18:58 ET, from the 12-08
// session): 16:59Z (11:59 ET) holds and 17:01Z (12:01 ET) closes as close_1200.
check("C is still open at 11:59 and closed at 12:01 with close_1200",
  [at("2026-11-17T16:59:00.000Z", "C").action, at("2026-11-17T17:01:00.000Z", "C").exit_reason],
  ["hold", "close_1200"]);
// D closes at 12:30 ET from 2026-12-05 (owner's direction): 17:29Z (12:29 ET) holds and
// 17:31Z (12:31 ET) closes as close_1230.
check("D is still open at 12:29 and closed at 12:31 with close_1230",
  [at("2026-11-17T17:29:00.000Z", "D").action, at("2026-11-17T17:31:00.000Z", "D").action, at("2026-11-17T17:31:00.000Z", "D").exit_reason],
  ["hold", "exit", "close_1230"]);
// The 13:30 close is gone: at 13:31 ET on 2026-11-17 every account still holds.
check("A does not close at 13:31 — its book runs to 15:30 (B closed at 12:00, C and D at 12:30)",
  [at("2026-11-17T18:31:00.000Z", "C").action, at("2026-11-17T18:31:00.000Z", "D").action, at("2026-11-17T18:31:00.000Z", "ANEW").action, at("2026-11-17T18:31:00.000Z", "B").action],
  ["exit", "exit", "hold", "exit"]);
// 2026-11-16 — the one full-session exception A, C and D carry — still runs to 16:00.
// 20:31Z and 21:01Z are 15:31 and 16:01 ET on 2026-11-16 (EST).
check("on 2026-11-16 the exception holds: A, C and D close at 16:00 with close_1600",
  [at("2026-11-16T21:01:00.000Z", "C").exit_reason, at("2026-11-16T21:01:00.000Z", "ANEW").exit_reason, at("2026-11-16T21:01:00.000Z", "D").exit_reason],
  ["close_1600", "close_1600", "close_1600"]);
// B carries no full-session exception; from 2026-12-06 its own close is 12:00 ET.
check("B carries no exception: it holds at 11:59 and closes at 12:00 on 2026-11-16",
  [at("2026-11-16T16:59:00.000Z", "B").action, at("2026-11-16T17:01:00.000Z", "B").exit_reason, at("2026-11-16T21:01:00.000Z", "B").exit_reason],
  ["hold", "close_1200", "close_1200"]);

// --- 20. VECTOR EXIT AND THE GRID ARE GONE FOR ALL FOUR DARTs (2026-11-29) ---
// The old engine could return a grid step or a Vector checkpoint on these exact ticks.
// It must now return the ordinary verdict, write no checkpoint and write no grid field.
const stale = { profit_grid_active: true, last_profit_level: 1000, next_up_profit_level: 1100, next_down_profit_level: 900 };
const four = ["ANEW", "B", "C", "D"];
const lossy = four.map((s) => tick(s, pos(), 98.5, { vectorScore: 90 }));
check("no account exits on a 90 score at a crossed loss level, and none writes a checkpoint",
  [lossy.map((v) => v.action), lossy.some((v) => v.event === "vector_exit"), lossy.some((v) => v.action === "needs_vector"),
   lossy.some((v) => v.patch && (v.patch.checked_loss_levels || v.patch.vector_checkpoints)), lossy.map((v) => v.vector_score ?? null)],
  [["hold", "hold", "hold", "hold"], false, false, false, [null, null, null, null]]);
const gridTick = four.map((s) => tick(s, pos({ pressed_1r: true, pressed_2r: true, pressed_3r: true, ...stale }), 105.5, { vectorScore: 90 }));
check("no account returns a grid step on a print the old grid would have stepped on",
  [gridTick.some((v) => v.action === "grid"), gridTick.map((v) => v.action)],
  [false, ["partial", "partial", "hold", "hold"]]);
check("no grid field is written by any verdict",
  gridTick.map((v) => Boolean(v.patch && (v.patch.profit_grid_active || v.patch.last_profit_level || v.patch.next_up_profit_level || v.patch.next_down_profit_level))),
  [false, false, false, false]);
// A stale grid on the position must not intercept Press 3 either: the rung is reached.
const press3 = four.map((s) => tick(s, pos({ pressed_1r: true, pressed_2r: true, shares: 400, tcb: 40000, ...stale }), 102.75, { vectorScore: 90 }));
check("a stale grid cannot intercept Press 3 on any account",
  [press3.map((v) => v.action), press3.every((v) => v.action === "press" || v.action === "partial")],
  [["partial", "partial", "press", "press"], true]);

// --- REPORT ------------------------------------------------------------------
const passed = cases.filter((c) => c.pass).length;
const failed = cases.filter((c) => !c.pass);

console.log("TICK DECISION CORE — SELF TEST");
console.log(`cases: ${cases.length}   passed: ${passed}   failed: ${failed.length}`);
for (const c of cases) {
  console.log(`  ${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  if (!c.pass) console.log(`        expected ${JSON.stringify(c.expected)}\n        actual   ${JSON.stringify(c.actual)}`);
}
if (failed.length) {
  console.log("\nFAILED — the portable engine does not match the live rules. Do not run shadow comparison.");
  process.exit(1);
}
console.log("\nALL RULES MATCH BASE44. The portable engine is ready for shadow comparison.");
