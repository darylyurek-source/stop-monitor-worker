// throttleSelfTest.js — pins the trading-state / display split in engineLive.js.
//
//     node throttleSelfTest.js
//
// THE RULE (owner, 2026-11-29): a hold's TRADING STATE is written on the print that
// changes it and is never throttled; its DISPLAY MARKS keep their five seconds. The gate
// that decides this is planHold(), the only thing apply() consults on a hold, so pinning
// it pins the writer for every account that reaches it — A, B, C and D alike.
//
// WHY peak_pl IS TRADING STATE: assessPriceTrail's arm test and its protected floor are
// both measured from peakTotalForTrail = max(peak_pl, current total P&L), and the $100
// giveback closes on the print at or below that floor minus the giveback. A peak left
// behind by a display throttle is therefore a giveback the engine cannot see, and the
// worker's fifteen-second book resync would replace the in-memory peak with the stale
// stored one. current_price and current_pl are the opposite: no rule reads either, because
// the next tick recomputes the P&L from the live price.
//
// No network, no database, no clock of its own. planHold is handed the position row, so
// no book read and no bridge call is ever made.

import { planHold } from "./engineLive.js";
import { decideTick } from "./tickDecisionCore.js";
import { trailArmPlFor, trailGivebackFor, priceTrailDisabledFor } from "./tickRules.js";

const SYSTEMS = ["ANEW", "B", "C", "D"];
const LABEL = { ANEW: "A", B: "B", C: "C", D: "D" };
const NOW_MS = Date.parse("2026-11-30T15:00:00.000Z");
const NOW_ISO = "2026-11-30T15:00:00.000Z";

const ref = (system) => ({ system, positionId: `p-${system}`, symbol: "TEST" });

const pos = (over) => ({
  id: "p",
  status: "open",
  symbol: "TEST",
  side: "long",
  entry_time: "2026-11-30T14:00:00.000Z",
  entry_price: 100,
  shares: 200,
  tcb: 20000,
  peak_pl: 300,
  pressed_1r: true,
  pressed_2r: true,
  pressed_3r: true,
  partial_profit_taken: true,
  protective_stop_active: false,
  price_trail_active: false,
  commission_fees: 0,
  presses: [],
  ...(over || {}),
});

// Exactly the patch tickDecisionCore returns for a hold.
const hold = (peakPl, price, pl) => ({
  action: "hold",
  event: "hold",
  pl_raw: pl,
  prior_patches: [],
  patch: { current_price: price, current_pl: pl, peak_pl: peakPl },
});

const cases = [];
function check(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  cases.push({ name, pass, actual, expected });
}

// --- 1. THE SPLIT, FOR EVERY ACCOUNT ------------------------------------------
for (const system of SYSTEMS) {
  const name = LABEL[system];

  // A print that raises the peak: the peak alone is written, and the display marks are not.
  const rising = planHold(ref(system), hold(520, 102.6, 520), NOW_MS, pos({ peak_pl: 300 }));
  check(`${name}: a print that raises the peak writes peak_pl alone`,
    [rising.critical, Object.keys(rising.critical || {}), rising.patches[0]],
    [{ peak_pl: 520 }, ["peak_pl"], { peak_pl: 520 }]);
  check(`${name}: the display marks are not in that write`,
    [Boolean(rising.critical && rising.critical.current_price), Boolean(rising.critical && rising.critical.current_pl)],
    [false, false]);

  // The peak did not move: nothing trading-critical is written. The only object carrying
  // peak_pl is the display mark itself, which is the full three-field patch.
  const flat = planHold(ref(system), hold(300, 102.6, 520), NOW_MS, pos({ peak_pl: 300 }));
  check(`${name}: a print that does not raise the peak writes no trading state`,
    [flat.critical, flat.patches.length, Object.keys(flat.patches[0] || {}).length],
    [null, 1, 3]);

  // The peak can never be lowered by a retreating print.
  const lower = planHold(ref(system), hold(300, 101.0, 200), NOW_MS, pos({ peak_pl: 620 }));
  check(`${name}: a retreating print never lowers the stored peak`, lower.critical, null);

  // A position absent from the book cannot be compared, so the peak is written and the
  // book's own guard decides (a position not in the book returns before any request).
  const unknown = planHold(ref(system), hold(520, 102.6, 520), NOW_MS, null);
  check(`${name}: an unbooked position still writes the peak`, unknown.critical, { peak_pl: 520 });
}

// --- 2. THE STATE WRITES AND THE DISPLAY CADENCE ARE UNCHANGED ----------------
// The arming write and the two ratchets still go on the print that changes them.
const armed = planHold(ref("B"), {
  action: "hold", event: "hold", pl_raw: 1400, patch: { current_price: 107, current_pl: 1400, peak_pl: 1400 },
  prior_patches: [{ protective_stop_active: true, protective_high_water_pl: 1400 }],
}, NOW_MS, pos({ peak_pl: 1400 }));
check("an arming hold writes the arm AND the peak", [armed.write, armed.statePatches.length, armed.critical],
  [true, 1, null]);
check("the arm is persisted after the peak", armed.patches[armed.patches.length - 1],
  { protective_stop_active: true, protective_high_water_pl: 1400 });
// A fresh position's first hold writes a display mark at once — the critical path must not
// delay it, and the mark carries the display fields.
const first = planHold(ref("C"), hold(300, 102.6, 520), NOW_MS, pos({ peak_pl: 300 }));
check("a first hold writes a display mark immediately", [first.markDue, first.patches[0]],
  [true, { current_price: 102.6, current_pl: 520, peak_pl: 300 }]);
// No patch at all (a verdict with nothing to say) writes nothing.
check("a verdict with no patch writes nothing", planHold(ref("D"), { action: "hold" }, NOW_MS, pos()).write, false);

// --- 3. WHY IT MATTERS: THE $100 TRAIL READS THE STORED PEAK -------------------
// Long 200 sh on a $20,000 basis. $102.40 is exactly +$480.
const tick = (system, position, price = 102.4) =>
  decideTick({ system, position, price, nowIso: NOW_ISO, halted: false });
const arms = (v) => (v.prior_patches || []).some((p) => p && p.price_trail_active === true);

check("A's trail switch-on level is +$500 and its giveback $100",
  [trailArmPlFor("ANEW"), trailGivebackFor("ANEW")], [500, 100]);
// A peak of +$520 reached and given back inside the throttle window used to be lost: at
// +$480 the arm test saw max(stale 300, 480) = 480 and armed nothing.
check("A arms on the stored peak of +$520 at +$480", arms(tick("ANEW", pos({ peak_pl: 520 }))), true);
check("A does not arm on a stale peak of +$300 at +$480", arms(tick("ANEW", pos({ peak_pl: 300 }))), false);

// Armed, the floor is peak - $100. From +$620 the floor is +$520 and this print closes it;
// from a stale +$300 the floor is +$200 and the same print holds.
const armedPos = (peak) => pos({ peak_pl: peak, price_trail_active: true });
check("A's $100 giveback closes from a +$620 peak at +$480",
  [tick("ANEW", armedPos(620)).action, tick("ANEW", armedPos(620)).event], ["exit", "price_trail_stop"]);
check("A holds from a stale +$300 peak at the same price", tick("ANEW", armedPos(300)).action, "hold");
// B's switch-on level is +$400, so at +$480 it arms on any peak. At +$320 (the same 200
// shares at $101.60) the stored peak is the whole test: +$420 arms it, a stale +$300 does not.
check("B arms from a +$420 peak at +$320 and not from a stale +$300",
  [arms(tick("B", pos({ peak_pl: 420 }), 101.6)), arms(tick("B", pos({ peak_pl: 300 }), 101.6))], [true, false]);
check("B's $100 giveback closes from a +$620 peak at +$480",
  [tick("B", armedPos(620)).action, tick("B", armedPos(620)).event], ["exit", "price_trail_stop"]);

// C AND D CARRY NO TRAIL AT ALL, so no rule on them reads the peak: it is written as state,
// exactly as for A and B, and the report says so rather than implying a decision it has not.
check("C and D have no trail row, so the peak reaches no rule on them",
  [trailGivebackFor("C"), trailGivebackFor("D"), priceTrailDisabledFor("C"), priceTrailDisabledFor("D")],
  [null, null, true, true]);

// --- REPORT -------------------------------------------------------------------
let failed = 0;
for (const c of cases) {
  if (!c.pass) {
    failed++;
    console.log("FAIL  " + c.name);
    console.log("      expected " + JSON.stringify(c.expected));
    console.log("      actual   " + JSON.stringify(c.actual));
  }
}
console.log("");
console.log("Trading state is never throttled: " + (cases.length - failed) + "/" + cases.length + " checks passed");
process.exit(failed === 0 ? 0 : 1);