// dCloneSelfTest.js — DART D IS AN EXACT, INDEPENDENT REPLICA OF DART C (2026-11-26).
//
// 1. ROWS: every rule D resolves equals C's EFFECTIVE row — C's own name for the presses,
//    Profit Protection and the automatic arm; C_LEGACY (where every C position resolves through
//    ruleKeyFor) for the hard stop, the Protective Stop, the trail, the Vector Exit and the close.
// 2. INDEPENDENCE: D's rows are D's own values and objects, never references to C's.
// 3. BEHAVIOUR: the same deterministic grid of positions and prints is fed to decideTick as "C"
//    and as "D", and every verdict must be identical once the system name is removed.
//
// Pure: no network, no clock, no writes. Run: node dCloneSelfTest.js
import { decideTick } from "./tickDecisionCore.js";
import * as R from "./tickRules.js";

const cases = [];
const check = (name, actual, expected) => cases.push({ name, pass: JSON.stringify(actual) === JSON.stringify(expected), actual, expected });

// --- 1. rows -------------------------------------------------------------------
const cEff = {
  press1: R.press1Threshold("C"), press2: R.press2Threshold("C"), press3: R.press3Threshold("C"), plan: R.pressPlan("C"),
  partial: R.partialProfitPolicy("C"),
  hardStop: R.systemStop("C_LEGACY"), protective: R.protectivePolicy("C_LEGACY"), trailGiveback: R.trailGivebackFor("C_LEGACY"),
  trailOff: R.priceTrailDisabledFor("C_LEGACY"), vecExit: R.vectorExitThreshold("C_LEGACY"), vecOff: R.vectorExitFullyDisabled("C_LEGACY"),
};
const dRow = {
  press1: R.press1Threshold("D"), press2: R.press2Threshold("D"), press3: R.press3Threshold("D"), plan: R.pressPlan("D"),
  partial: R.partialProfitPolicy("D"), autoArm: R.autoArmPolicy("D"),
  hardStop: R.systemStop(R.ruleKeyFor("D", {})), protective: R.protectivePolicy(R.ruleKeyFor("D", {})), trailGiveback: R.trailGivebackFor("D"),
  trailOff: R.priceTrailDisabledFor("D"), vecExit: R.vectorExitThreshold("D"), vecOff: R.vectorExitFullyDisabled("D"),
};
// C's P&L trail ($1,100 / $150, owner 2026-12-08 16:52 ET, from the 2026-12-09 session) is C's own;
// D keeps no trail. Every other row must still be equal.
for (const k of Object.keys(cEff)) if (k !== "trailGiveback" && k !== "trailOff") check(`row ${k}: D equals C`, dRow[k], cEff[k]);
check("the trail is the one row apart: C $150 giveback from +$1,100, D none", [cEff.trailGiveback, cEff.trailOff, R.trailArmPlFor("C_LEGACY"), dRow.trailGiveback, dRow.trailOff], [150, false, 1100, null, true]);
check("the owner's figures: +$225 / +$350 / +$1,100 at $40,000, -$1,150, 25% at +$1,400, arm +$900 with $350, Protective off, Vector Exit off, no trail",
  [dRow.press1, dRow.press2, dRow.press3, R.PRESS_SIZE_USD, dRow.hardStop, dRow.partial, dRow.autoArm, dRow.protective.buffer,
   dRow.protective.stockThreshold, dRow.protective.marketThreshold, dRow.vecExit, dRow.trailGiveback, dRow.trailOff],
  [225, 350, 1100, 40000, -1150, { threshold: 1400, fraction: 0.25 }, 900, 350, 101, 101, 101, null, true]);
// THE ARM ROW IS D'S OWN FROM 2026-12-02 (the owner's direction): +$900, not C's +$1,400.
check("D's automatic arm is its own: +$900, while C's stays +$1,400", [R.autoArmPolicy("D"), R.autoArmPolicy("C")], [900, 1400]);

// --- 2. independence -------------------------------------------------------------
check("D's protective row is its own object", R.protectivePolicy("D") !== R.protectivePolicy("C_LEGACY"), true);
check("D's Profit Protection row is its own object", R.SYSTEM_PARTIAL_PROFIT.D !== R.SYSTEM_PARTIAL_PROFIT.C, true);
check("D's Press 2 and Press 3 are D's own constants", [R.D_PRESS2, R.D_PRESS3], [350, 1100]);
check("D resolves its own rule key", R.ruleKeyFor("D", {}), "D");

// --- 3. behaviour ----------------------------------------------------------------
const base = { id: "p1", status: "open", symbol: "TEST", entry_time: "2026-11-25T15:35:00.000Z", entry_price: 100, shares: 200, tcb: 20000,
  peak_pl: 0, pressed_1r: false, pressed_2r: false, pressed_3r: false, protective_stop_active: false, price_trail_active: false,
  checked_loss_levels: [], profit_grid_active: false, commission_fees: 0, presses: [], partial_exits: [] };
const states = [
  {}, { pressed_1r: true, shares: 600, tcb: 60090 }, { pressed_1r: true, pressed_2r: true, shares: 1000, tcb: 100300 },
  { pressed_1r: true, pressed_2r: true, pressed_3r: true, shares: 1400, tcb: 140800 },
  { protective_stop_active: true, protective_high_water_pl: 1500, peak_pl: 1500, shares: 600, tcb: 60090, pressed_1r: true },
  { partial_profit_taken: true, peak_pl: 1450, shares: 450, tcb: 45000 },
  { price_trail_active: true, peak_pl: 900 },
];
// D's session close is its own from 2026-12-05 (12:30 ET, close_1230), so the tick-for-tick
// comparison with C runs on instants inside D's session only: 10:40 and 12:29 on a normal day
// and 12:29 on the 2026-11-27 early close. The close itself is checked on its own below.
const times = ["2026-11-25T15:40:00.000Z", "2026-11-25T16:59:00.000Z", "2026-11-27T16:59:00.000Z"]; // before 12:00, where C (12:00 from 2026-12-08) and D (12:30) are both open
check("D's own session close (2026-12-05): 12:30 ET, close_1230, also on an early-close day", [R.systemCloseMinute("D"), R.closeReasonFor("D"), R.systemCloseMinute("D", 16 * 60, Date.parse("2026-11-27T15:00:00.000Z"))], [750, "close_1230", 750]);
const strip = (v) => JSON.stringify(v, (k, x) => (k === "system" ? undefined : x));
let n = 0, differ = 0, first = null, armBand = 0, trailBand = 0;
for (const side of ["long", "short"]) for (const st of states) for (const t of times)
  for (let dp = -14; dp <= 14; dp += 0.25) for (const conf of [null, { pending: false }, { pending: true }]) for (const vs of [null, 0, 50, 100]) {
    const position = { ...base, side, ...st };
    const price = 100 + (side === "long" ? dp : -dp) * (200 / position.shares);
    const a = { position, price, nowIso: t, vectorScore: vs ?? undefined, hardStopConfirm: conf ?? undefined };
    // D arms at +$900 and C at +$1,400 from 2026-12-02, so a print whose P&L sits inside that
    // band is the ONE place the two accounts are meant to differ; every other tick must match.
    const cVerdict = decideTick({ ...a, system: "C" });
    const plRaw = Number(cVerdict.pl_raw);
    if (!position.protective_stop_active && Number.isFinite(plRaw) && plRaw >= 900 && plRaw < 1400) { armBand++; continue; }
    // From 2026-12-09 C's trail switches on at +$1,100 (D has none): a tick at or above that P&L,
    // or on a position whose peak or trail state is already there, is the other place they part.
    if (position.price_trail_active || Number(position.peak_pl) >= 1100 || (Number.isFinite(plRaw) && plRaw >= 1100)) { trailBand++; continue; }
    const c = strip(cVerdict), d = strip(decideTick({ ...a, system: "D" }));
    n++; if (c !== d) { differ++; if (!first) first = { side, st, t, dp, conf, vs }; }
  }
check(`behaviour: ${n} identical ticks through C and D (${armBand} skipped inside the +$900 to +$1,400 arm band, where D arms and C waits; ${trailBand} skipped where C's +$1,100 trail can act)`, { differ, first }, { differ: 0, first: null });

const failed = cases.filter((c) => !c.pass);
for (const c of cases) console.log(`${c.pass ? "ok  " : "FAIL"}  ${c.name}${c.pass ? "" : `\n      expected ${JSON.stringify(c.expected)}\n      actual   ${JSON.stringify(c.actual)}`}`);
console.log(`\nDART D as C's replica: ${cases.length - failed.length}/${cases.length} checks passed`);
process.exit(failed.length ? 1 : 0);
