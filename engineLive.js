// engineLive.js — THE RENDER LIVE WRITER.
//
// This is the file that makes the Render engine an EXECUTOR rather than an observer.
// It takes a verdict from the portable engine and persists it through the worker's
// guarded position write, so a stop, a press, a partial sale or an exit
// is decided AND recorded without a Base44 function in the path.
//
// TWO INDEPENDENT GATES, both required, both written down in the switchboard:
//
//     EngineSwitch.engine === "render"   → Base44's tick handler returns a no-op,
//                                          so Base44 cannot write this account.
//     EngineSwitch.mode   === "live"     → this module is allowed to write.
//
// While either is missing, apply() refuses every verdict and the tick is forwarded
// to Base44 exactly as it is today. So the writer can be deployed, tested and idle
// for as long as needed: it only ever trades when both values say so. `mode: shadow`
// with `engine: base44` is the observation run and writes nothing.
//
// WHAT IT DOES NOT DO, deliberately:
//   • a hold's DISPLAY marks (current price, current P&L) are not written on every tick.
//     No rule reads either of them — the next tick recomputes the P&L from the live
//     price — so they ride a five-second cadence per position. A hold's TRADING STATE
//     is never throttled: the arming write, the two ratchets and peak_pl are written on
//     the print that changes them.
//   • no rule, threshold, size, fee or exit level is computed here. Everything comes
//     from the verdict; this module only persists it.

import {
  apply as applyToBook,
  reloadOne,
  tableFor,
  get as getBookPosition,
} from "./positionBook.js";

// Verdicts that change position state and must be persisted.
const WRITE_ACTIONS = new Set(["exit", "press", "partial"]);

let switches = new Map(); // system -> { engine, mode }

// SYSTEM-WIDE EMERGENCY (Base44's switchboard answer, carried on getEngineSwitches).
// While an episode is in force this writer refuses EVERY verdict — press, partial, exit,
// even a display mark — because the tape is the thing that has failed and
// Base44's emergency liquidator closes the book at an independently verified price.
// Absent or unreadable means active: false: a switchboard hiccup must never stop the
// engine from managing a position.
let emergency = null;

export function setEmergency(row) {
  const was = Boolean(emergency && emergency.active);
  emergency = row && row.active ? row : null;
  const now = Boolean(emergency);
  if (was !== now) {
    console.log(
      now
        ? `[emergency] ACTIVE (${emergency.status}) — every write refused; Base44's liquidator owns the book`
        : "[emergency] cleared — the live writer resumes"
    );
  }
  return emergency;
}

export function emergencyActive() {
  return Boolean(emergency && emergency.active);
}

// Display marks on a hold are written at most this often per position.
const MARK_INTERVAL_MS = 5000;
const lastMark = new Map(); // "SYSTEM:id" -> ms of last mark write

// THE FIELDS A DECISION READS, and the ones it does not. current_price and current_pl are
// display only: no rule in tickDecisionCore reads either, because the next tick recomputes
// the P&L from the live price. peak_pl is NOT display — the $100 trail's arm test and its
// protected floor are both measured from it (peakTotalForTrail), and the protective giveback
// is measured against the high-water it ratchets. A peak left behind by a display throttle is
// therefore a giveback the engine cannot see: a spike that retreats inside the five seconds
// would arm nothing and protect nothing, and the fifteen-second book resync would overwrite
// the in-memory peak with the stale stored one.
//
// Each field carries how it is allowed to move. peak_pl is a HIGH-WATER MARK: only a print
// that raises it is written, never one that would lower it.
const TRADING_STATE_FIELDS = { peak_pl: "raise" };

// The trading-critical part of a hold patch: the fields whose value has actually moved.
// Measured against the book, which already holds every write that landed, so a print that
// does not raise the peak writes nothing.
function criticalStateOf(pos, patch) {
  if (!patch || typeof patch !== "object") return null;
  const out = {};
  for (const [field, rule] of Object.entries(TRADING_STATE_FIELDS)) {
    if (patch[field] === undefined) continue;
    const next = Number(patch[field]);
    if (!Number.isFinite(next)) continue;
    if (pos) {
      const stored = Number(pos[field]);
      if (rule === "raise" && Number.isFinite(stored) && next <= stored) continue;
    }
    out[field] = patch[field];
  }
  return Object.keys(out).length ? out : null;
}

// WHAT A HOLD MUST WRITE, decided in one place so a self-test can pin it without a
// database. Three independent reasons to write, and the plan carries every one that applies:
//   statePatches — the arming write and the two ratchets, written the moment they change;
//   critical     — the trading-critical fields above, written on the print that raises them;
//   markDue      — the display marks, written at most once per MARK_INTERVAL_MS per position.
// bookPosition is the row the patch is measured against: production passes nothing and the
// book is read, a test passes its own so no bridge is needed.
export function planHold(ref, verdict, nowMs, bookPosition) {
  const pos = bookPosition === undefined ? getBookPosition(ref.system, ref.positionId) : bookPosition;
  const statePatches = Array.isArray(verdict?.prior_patches) ? verdict.prior_patches.filter(Boolean) : [];
  const critical = criticalStateOf(pos, verdict?.patch);
  const key = `${ref.system}:${ref.positionId}`;
  const markDue = Boolean(verdict?.patch) && nowMs - (lastMark.get(key) || 0) >= MARK_INTERVAL_MS;
  const patches = [
    ...(critical ? [critical] : []),
    ...(markDue ? [verdict.patch] : []),
    ...statePatches,
  ];
  return { key, statePatches, critical, markDue, patches, write: patches.length > 0 };
}

const stats = {
  writes: 0,
  persisted: 0,
  guardMisses: 0,
  errors: 0,
  holds: 0,
  armings: 0,
  ratchets: 0,
  peaks: 0,
  marks: 0,
  needsBudget: 0,
  halted: 0,
  refused: 0,
  emergency: 0,
};

export function statsSummary() {
  return { ...stats, systems: liveSystems() };
}

// Which accounts are handed to this writer (engine = render AND mode = live).
export function liveSystems() {
  return [...switches.entries()]
    .filter(([, s]) => s.engine === "render" && s.mode === "live")
    .map(([system]) => system);
}

export function setModes(list) {
  const next = new Map();
  for (const row of Array.isArray(list) ? list : []) {
    const system = String(row?.system || "").toUpperCase();
    if (!system || !tableFor(system)) continue;
    if (String(row.mode || "off") === "off") continue;
    next.set(system, {
      engine: String(row.engine || "base44").toLowerCase() === "render" ? "render" : "base44",
      mode: String(row.mode || "off").toLowerCase(),
    });
  }
  switches = next;
  return statsSummary();
}

// True only when this account's ticks belong to Render AND may be written.
export function ownsWrites(system) {
  const s = switches.get(String(system || "").toUpperCase());
  return Boolean(s && s.engine === "render" && s.mode === "live");
}

// Whether the tick must be forwarded to Base44. False only while Render owns writes —
// that is the single-writer guarantee seen from the tick path.
export function shouldForward(system) {
  return !ownsWrites(system);
}

// Persist one verdict. Never throws — a write failure is logged and the book is
// reloaded from the database, exactly as the shadow runtime treats any bad read.
export async function apply(ref, verdict) {
  if (!ownsWrites(ref.system) || !verdict) {
    stats.refused += 1;
    return { applied: false, reason: "not_owner" };
  }

  // EMERGENCY: nothing is written at all. Checked BEFORE the verdict is inspected, so no
  // action — including an exit decided on the failing tape — can reach a position.
  if (emergencyActive()) {
    stats.emergency += 1;
    return { applied: false, reason: "emergency_shutdown" };
  }

  // A press whose size the engine could not measure against today's buying power is
  // never guessed and never written: it is a data gap like any other.
  if (verdict.action === "needs_budget") {
    stats.needsBudget += 1;
    console.error(
      `[live] ${ref.system} ${ref.positionId}: no daily buying power for today — press not taken, nothing written`
    );
    return { applied: false, reason: "needs_budget" };
  }

  // A HALTED ACCOUNT is decided and never written, whatever its switch row says. E is
  // that account: its ticks arrive here, the halt list answers "halted", and this
  // branch is why nothing lands on the position. D was reactivated 2026-11-09 and
  // writes normally from then on.
  if (verdict.action === "halted") {
    stats.halted += 1;
    return { applied: false, reason: "halted" };
  }

  if (!WRITE_ACTIONS.has(verdict.action)) {
    // A HOLD STILL CARRIES STATE, and planHold() says which part of it must land now:
    // the arming write and the two ratchets the moment they change, peak_pl on the print
    // that raises it, and the display marks on their five-second cadence.
    const now = Date.now();
    const plan = planHold(ref, verdict, now);
    if (!plan.write) {
      stats.holds += 1;
      return { applied: false, reason: verdict.action };
    }
    if (verdict.arming_patch) stats.armings += 1;
    if (plan.critical) stats.peaks += 1;
    if (plan.statePatches.length) stats.ratchets += 1;
    const res = await applyToBook(ref.system, ref.positionId, plan.patches);
    if (res.persisted) {
      if (plan.markDue) { lastMark.set(plan.key, now); stats.marks += 1; }
      return { applied: true, reason: verdict.arming_patch ? "protective_armed" : "hold_state", fields: res.fields };
    }
    if (res.guardMiss) {
      stats.guardMisses += 1;
      return { applied: false, reason: "guard_miss" };
    }
    stats.errors += 1;
    return { applied: false, reason: res.error || res.reason || "hold_write_failed" };
  }

  const patches = [];
  if (Array.isArray(verdict.prior_patches)) patches.push(...verdict.prior_patches);
  if (verdict.patch) patches.push(verdict.patch);

  stats.writes += 1;
  const result = await applyToBook(ref.system, ref.positionId, patches);

  if (result.persisted) {
    stats.persisted += 1;
    return { applied: true, fields: result.fields };
  }
  if (result.guardMiss) {
    stats.guardMisses += 1;
    return { applied: false, reason: "guard_miss" };
  }
  stats.errors += 1;
  return { applied: false, reason: result.error || result.reason || "write_failed" };
}

// Re-read one position from the database (used after a write to adopt what landed).
export async function refresh(system, id) {
  return reloadOne(system, id);
}
