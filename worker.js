// worker.js - Render tick-router for DART A / B / C live forward-test (PAPER).
//
// SINGLE SOURCE (2026-11-13). This repository is the ONLY copy of the engine:
// Base44 keeps no mirror of it any more. A change to a file here IS the change -
// Render (service stop-monitor-worker, branch main, autoDeploy on) builds and
// restarts on that commit by itself, so nothing is pushed anywhere a second time.
// Edit engine code here, never in a second location.
//
// Massive supplies every live price: its stream for the live tape, its own REST
// lookup for a symbol the stream has gone quiet on. Finnhub is not a price source.
// Base44 owns ALL trading math - dartLiveNewA, dartLiveB and
// dartLiveC each compute stops, presses, exits and the Vector 65 from the live
// tick P&L. This worker discovers open positions across the three permanent
// accounts from getMonitoringStateAll, subscribes to each unique symbol once,
// and routes every tick to the handler specified for each position.
//
// The same symbol can be open in A, B and C at the same time; each tick for that
// symbol is forwarded independently to each system's handler, through that
// position's own mailbox. No duplicate quote requests — each unique symbol is
// subscribed once.
//
// DART D is wired onto this engine ahead of its activation (2026-11-08): its positions
// are served like the others, its switchboard row says render / live, and it is still
// HALTED — so each of its ticks is decided and the verdict is "halted", which writes
// nothing. DART E is halted and served to nobody.
//
// Handler contract (identical for dartLiveA / dartLiveB / dartLiveC):
//   POST {BASE44_APP_URL}/functions/{handler}
//   Authorization: Bearer <BASE44_API_KEY>
//   body: { positionId, symbol, realtimePrice }
//
// TICK DELIVERY: each position has its own FIFO mailbox. Every admissible print is
// queued in arrival order and decided exactly once; nothing is discarded while a
// position is busy. A print re-delivered by the feed is filtered by its own trade id
// before it reaches the queue. One drainer per position means two decisions for the
// same position can never overlap, and because a hold costs no database write the
// queue only waits behind an actual state change.
//
// FEED DISCIPLINE: exactly one Finnhub socket is ever held. A socket that is still
// live is never replaced, a finished one is retired before its successor opens, a
// replaced socket's events are ignored, and the retry ladder is damped — a refused
// handshake waits a full minute, and the backoff only resets after a connection has
// held for a minute — so a refusal or a takeover cannot become a handshake
// ping-pong between two clients fighting over the one stream.
//
// Paper trading only. All values are USD.

import fetch from "node-fetch";
import * as engineShadow from "./engineShadow.js";
import * as engineLive from "./engineLive.js";
import * as positionBook from "./positionBook.js";
import * as dBudget from "./dBudget.js";
import { applyTick as recordBar, configure as configureCandles } from "./candleService.js";
import { configure as configureBridge, filterEntities } from "./bridge.js";
import * as massiveFeed from "./massiveFeed.js";
import * as standby from "./feedStandby.js";
import * as tradeConditions from "./tradeConditions.js";
import * as priceIncidents from "./priceIncidents.js";
import { runSessionClose, CLOSE_SWEEP_INTERVAL_MS } from "./closeSweep.js";
import { makeClosePriceResolver, CLOSE_MAX_PRICE_AGE_MS } from "./closeQuote.js";
import { verifyDatabase } from "./dbVerify.js";
import { noteLargeMove, summary as largeMovesSummary, forget as forgetLargeMoves } from "./largeMoves.js";
import { HALTED_SYSTEMS, isSystemHalted } from "./tickRules.js";

const BASE44_APP_URL = (process.env.BASE44_APP_URL || "").replace(/\/$/, "");
const BASE44_API_KEY = process.env.BASE44_API_KEY;

// Database bridge — needed by the read-only startup verification and by the engine's
// book and candle reads. NOT required in this service's environment: when they are
// missing, the worker asks Base44 for them at startup (getWorkerBridgeConfig, using
// the BASE44_API_KEY it already has), so nothing has to be pasted here. If that
// request fails the worker still routes every tick exactly as before.
let BRIDGE_URL = (process.env.BRIDGE_URL || "").replace(/\/$/, "");
let BRIDGE_API_KEY = process.env.BRIDGE_API_KEY;

// The market-data key the Massive stream authenticates with. Also resolved at
// startup from Base44 when it is not set on this service, so no secret has to be
// pasted into Render.
let MASSIVE_API_KEY = String(process.env.MASSIVE_API_KEY || "").trim();

// WHICH PRICE FEED ROUTES TICKS.
//   massive        — Massive's stream routes every tick, and Massive's own REST lookup
//                    covers a symbol the stream has gone quiet on (feedStandby.js).
//   massive-shadow — Massive connects and only COMPARES prices; nothing routes.
//
// THERE IS NO SECOND VENDOR. Finnhub's socket, its standby and its quote fallback are
// gone (2026-11-11): it produced ghost prices. The feed supplies (symbol, price) and
// nothing else, so every trading rule, threshold, press, stop, size and exit is
// unchanged.
let PRICE_FEED = "massive";

function resolveFeedMode() {
  // FINNHUB IS OUT OF THE PRICE EQUATION (2026-11-10) — ONE FEED, NO CHOICE.
  //
  // PRICE_FEED is deliberately no longer read. While a service's environment could say
  // "finnhub", what the engine decided on depended on a setting nobody could see from the
  // app, and a redeploy could silently change the source of every fill. The feed is now
  // Massive, unconditionally.
  //
  // If there is no key there is no feed, and the worker logs that and routes nothing: a
  // symbol with no tick cannot be filled, which is the correct outcome. It does NOT fall
  // back to another vendor.
  if (!MASSIVE_API_KEY) {
    console.error("[feed] no MASSIVE_API_KEY — no price feed; nothing will be routed");
    return "off";
  }
  return "massive";
}

// Resolve the bridge connection at startup: from this service's own environment when
// present, otherwise from Base44. One request, before any tick or sync, so both the
// engine and the database verification see a configured bridge. Never throws.
async function resolveBridgeConfig() {
  if (BRIDGE_URL && BRIDGE_API_KEY) {
    console.log("[bridge-config] using this service's own BRIDGE_URL / BRIDGE_API_KEY");
    configureBridge(BRIDGE_URL, BRIDGE_API_KEY);
    return true;
  }

  try {
    const res = await fetch(`${BASE44_APP_URL}/functions/getWorkerBridgeConfig`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BASE44_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      console.error(
        `[bridge-config] Base44 refused (HTTP ${res.status}) — engine idle and database verification skipped; tick routing unaffected`
      );
      return false;
    }

    const body = await res.json().catch(() => null);
    const url = String(body?.bridge_url || "").replace(/\/$/, "");
    const key = String(body?.bridge_api_key || "");
    if (!url || !key) {
      console.error(
        "[bridge-config] Base44 returned no bridge credentials — engine idle and database verification skipped; tick routing unaffected"
      );
      return false;
    }

    BRIDGE_URL = url;
    BRIDGE_API_KEY = key;
    configureBridge(url, key);
    console.log("[bridge-config] bridge credentials obtained from Base44 for this process");
    return true;
  } catch (err) {
    console.error(
      `[bridge-config] request failed (${err?.message || err}) — engine idle and database verification skipped; tick routing unaffected`
    );
    return false;
  }
}

// The Massive key, resolved the same way as the bridge: this service's own
// environment first, Base44 second. Never throws — a missing key simply leaves the
// engine with no price source at all, which is the intended failure (2026-11-11).
async function resolveMassiveKey() {
  if (MASSIVE_API_KEY) {
    console.log("[worker-config] market-data key from this service's environment");
    return true;
  }

  try {
    const res = await fetch(`${BASE44_APP_URL}/functions/getWorkerBridgeConfig`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BASE44_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      console.error(`[worker-config] market-data key unavailable (HTTP ${res.status}) — no price source`);
      return false;
    }

    const body = await res.json().catch(() => null);
    MASSIVE_API_KEY = String(body?.massive_api_key || "").trim();
    console.log(
      MASSIVE_API_KEY
        ? "[worker-config] market-data key obtained from Base44"
        : "[worker-config] Base44 returned no market-data key — no price source"
    );
    return Boolean(MASSIVE_API_KEY);
  } catch (err) {
    console.error(`[worker-config] market-data key request failed (${err?.message || err}) — no price source`);
    return false;
  }
}

// FINNHUB_API_KEY is no longer required (2026-11-10): Finnhub is out of the price equation,
// so a service without that secret still starts and routes Massive's prices.
if (!BASE44_APP_URL || !BASE44_API_KEY) {
  console.error("Missing required environment variables. Need BASE44_APP_URL, BASE44_API_KEY.");
  process.exit(1);
}

// Consolidated monitoring endpoint - returns open positions for A, B and C
// in one response, each with its `system` and `handler` routing field.
const MONITOR_ENDPOINT =
  `${BASE44_APP_URL}/functions/getMonitoringStateAll`;

// The engine switchboard: which account the Render engine is attached to, and how
// far it may go (shadow records, live writes). Read on every sync — once per 15 s
// at most, never on the tick path.
const SWITCH_ENDPOINT = `${BASE44_APP_URL}/functions/getEngineSwitches`;

// SYNC CADENCE — how often this worker asks the app for the open book. While the
// session is live it keeps the 15-second cadence; when the app reports the market
// closed (night, weekend, NYSE holiday, early-close day) it drops to once a minute
// inside the trading day and once every five minutes outside it, so the poller costs
// almost nothing while nothing can trade. The app's answer decides — no calendar is
// duplicated here.
const SYNC_INTERVAL_OPEN_MS = 15000;
const SYNC_INTERVAL_CLOSED_MS = 60000;     // market closed, still inside the trading day
const SYNC_INTERVAL_OFFHOURS_MS = 300000;  // night or weekend: five minutes
const TRADING_DAY_FROM_MIN = 9 * 60 + 20;  // 9:20 AM ET
const TRADING_DAY_TO_MIN = 16 * 60 + 35;   // 4:35 PM ET

// Hard timeout for each tick-forward HTTP request. If the Base44 handler
// never returns (platform stalls, dropped connection), the AbortController
// fires after this many ms so the position is never permanently locked out of
// tick processing - its queue resumes in order once the request settles.
const TICK_TIMEOUT_MS = 15000;

// NO RECOVERY POLL (2026-11-10). Nothing here asks a second door for a price on a symbol
// whose stream has gone quiet. A quiet symbol has no price until its own next print, and the
// NO-ACCEPTED-PRICE alarm names it. The snapshot door this replaced was the source of the
// phantom fills, not a treatment for them: measured at 09:58 ET it left a held position
// unpriced for a stretch while the recovery loop kept discarding its own answers.

// symbol -> Array<{ positionId, handler, system }>
const symbolPositions = new Map();

// symbol -> ms of last price seen (WS tick or REST quote)
const lastTick = new Map();

// symbol -> the last price routeTick accepted. Handed to largeMoves.js to REPORT a large move;
// never a reason to refuse one.
const lastPrice = new Map();

// A quote may not describe an older session — its limit is tradeConditions.SOURCE_LIMITS
// (finnhub_quote), applied by the ONE gate on both this path and the socket path.

// LARGE MOVES ARE REPORTED, NEVER REFUSED (2026-11-09). A percentage band cannot tell a bad
// price from a good one — a halt resume, an opening gap and a news spike are genuine prints —
// and because the reference price only advanced on an ACCEPTED print, one rejection refused
// every later price too: no stop, no trail, no 16:00 close for that symbol. Magnitude is now
// diagnostic only, and it lives in largeMoves.js, whose every line describes a price that WAS
// used. Notice it is never asked here whether to accept anything.

// EVERY freshness limit lives in ONE table now (tradeConditions.SOURCE_LIMITS): the stream at
// 10 s, the snapshot and both Finnhub paths at 60 s. A source can no longer carry its own idea
// of "current", which is exactly how a stale print used to slip in through the quietest door.

// A symbol holding an open position and receiving no accepted price has no stop and no close.
// If the gate has been refusing everything for one, that symbol is NAMED in the heartbeat
// rather than looking like a quiet market.
const SILENT_SYMBOL_ALERT_MS = 300000;

// symbol -> how many stream prints were refused, so a replay burst cannot flood the log.
const streamRejected = new Map();

function rejectStreamPrint(symbol, price, reason, tag = "stream") {
  const seen = (streamRejected.get(symbol) || 0) + 1;
  streamRejected.set(symbol, seen);
  if (seen <= 3 || seen % 100 === 0) {
    console.warn(
      `[${tag}] ${symbol} print ${price} REJECTED — ${reason}` +
      (seen > 3 ? ` (${seen} refused on this symbol)` : "")
    );
  }
}


// positionId -> FIFO mailbox carrying that position's prints in arrival order.
//
//   { draining: boolean, queue: Array<{ ref, symbol, price }> }
//
// EVERY PRINT IS KEPT (2026-11-29). This replaced a one-slot mailbox that kept the
// first print to arrive while a request was in flight and discarded the rest. That
// discard lost the print that crossed a press level, the print that confirmed a
// two-print hard loss stop, and the print that armed a stop: the position never saw
// them. The queue keeps every admissible print, and one drainer per position decides
// them in the order they traded.
//
// The old mailbox existed to keep two accounts holding the same stock on the same
// price (B closed OMH at 24.52 while C closed it at 24.18). The queue keeps that
// property better: every account now processes the same sequence of prints, so they
// cannot diverge on which print decided.
//
// This changes WHICH prints reach the handler and WHEN, never a trading rule: no
// threshold, no slippage, no fill level and no P&L is computed here.
const mailboxes = new Map();

// Warn when a position's queue backs up behind a state change.
const MAILBOX_BACKLOG_WARN = 50;



// ------------------------------------------------------------
// BASE44 POSITION SYNC (A + B + C)
// ------------------------------------------------------------

// The current ET weekday and minute-of-day. Used ONLY to choose the sync cadence.
function etClock() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (type) => (parts.find((p) => p.type === type) || {}).value;
  return { weekday: get("weekday"), minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

// What the app last told us: true when the monitoring endpoint reported the market
// closed (night, weekend, NYSE holiday or after an early close).
let marketClosed = true;

// How long to wait before the next position sync.
function nextSyncDelayMs() {
  const { weekday, minutes } = etClock();
  const tradingDay = weekday !== "Sat" && weekday !== "Sun";
  if (!tradingDay || minutes < TRADING_DAY_FROM_MIN || minutes > TRADING_DAY_TO_MIN) {
    return SYNC_INTERVAL_OFFHOURS_MS; // night or weekend
  }
  return marketClosed ? SYNC_INTERVAL_CLOSED_MS : SYNC_INTERVAL_OPEN_MS;
}

async function fetchOpenPositions() {
  const res = await fetch(MONITOR_ENDPOINT, {
    headers: {
      Authorization: `Bearer ${BASE44_API_KEY}`,
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    throw new Error(`getMonitoringStateAll HTTP ${res.status} ${res.statusText}`);
  }

  const body = await res.json();
  // The app decides whether the market is open; this flag only sets the cadence.
  marketClosed = body?.market_closed === true;
  // DART D's buying power for today travels on this same response, so sizing its press
  // costs no extra request. A payload without it (closed market, or the day's row not
  // yet fixed) clears the cached figure rather than leaving a stale one in place.
  dBudget.setFromMonitoring(body);
  if (Array.isArray(body.positions)) return body.positions;
  if (Array.isArray(body)) return body;
  if (Array.isArray(body.items)) return body.items;
  if (Array.isArray(body.data)) return body.data;
  return [];
}

async function syncWithBase44() {
  try {
    const items = await fetchOpenPositions();

    // Build the new symbol -> positions map from the response.
    const next = new Map();
    const seenSymbols = new Set();
    let countA = 0, countB = 0, countC = 0, countD = 0;

    for (const it of items) {
      const symbol = String(it.symbol || "").toUpperCase();
      if (!symbol) continue;
      seenSymbols.add(symbol);

      const system = String(it.system || "").toUpperCase();
      const handler = String(it.handler || "");
      const positionId = String(it.id || "");
      if (!positionId || !handler) continue;

      if (system === "ANEW") countA++;
      else if (system === "B") countB++;
      else if (system === "C") countC++;
      else if (system === "D") countD++;

      if (!next.has(symbol)) next.set(symbol, []);
      next.get(symbol).push({ positionId, handler, system });
    }

    // Subscribe to newly seen symbols, unsubscribe from dropped ones.
    const prevSymbols = new Set(symbolPositions.keys());
    for (const symbol of seenSymbols) {
      if (!prevSymbols.has(symbol)) {
        // A symbol that was not open a moment ago starts with no reference price, so its
        // first print establishes the book instead of being judged against a price left
        // over from an earlier session (which an overnight gap would otherwise lock out).
        lastPrice.delete(symbol);
        forgetLargeMoves(symbol);
        console.log(`[sync] + ${symbol}`);
      }
    }
    for (const symbol of prevSymbols) {
      if (!seenSymbols.has(symbol)) {
        lastTick.delete(symbol);
        console.log(`[sync] - ${symbol} (no longer open)`);
      }
    }

    symbolPositions.clear();
    for (const [k, v] of next) symbolPositions.set(k, v);

    // Point Massive at the same symbols (in shadow mode it only compares them). There is
    // no second feed to open, hold or close: Massive's stream owns every open symbol and
    // its REST lookup covers the quiet ones.
    massiveFeed.setSymbols([...seenSymbols]);

    // Drop mailboxes whose position is no longer open. A mailbox still draining, or
    // still holding prints, is left alone - its own pump finishes and a later sync
    // removes the entry once it is idle - so a position can never briefly have two
    // pumps draining it.
    const activeIds = new Set();
    for (const refs of next.values()) for (const ref of refs) activeIds.add(ref.positionId);
    for (const [id, m] of mailboxes) {
      if (!activeIds.has(id) && !m.draining && m.queue.length === 0) mailboxes.delete(id);
    }

    console.log(
      `[sync] ${symbolPositions.size} symbol(s), ${items.length} position(s) ` +
      `[A=${countA} B=${countB} C=${countC} D=${countD}] market=${marketClosed ? "closed" : "open"}` +
      (symbolPositions.size ? ": " + Array.from(symbolPositions.keys()).join(", ") : "")
    );

    // Which account (if any) the Render engine is attached to. Deliberately inside
    // the sync's try/catch: an unreadable switchboard leaves the engine idle and
    // Base44 executing, exactly as before.
    await applyEngineSwitches();
  } catch (err) {
    console.error("[sync] error:", err.message);
  }
}


// ------------------------------------------------------------
// ENGINE SWITCHES — who executes which account
//
// The dashboard writes one row per account (EngineSwitch). This reads them, and:
//   • attaches the portfolio book and the candle series for every account whose
//     mode is not "off", so the engine has state and history before its first tick;
//   • re-loads the book on every sync, so a position opened, closed or pressed by
//     Base44 is reflected here before the next price arrives.
//
// Nothing in this section decides anything. It answers "which accounts is the
// engine attached to", and the tick path does the rest.
// ------------------------------------------------------------

async function fetchEngineSwitches() {
  const res = await fetch(SWITCH_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${BASE44_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`getEngineSwitches HTTP ${res.status}`);
  const body = await res.json();
  // The same answer carries the emergency flag, so one request per sync covers both
  // questions: who owns each account, and whether a shutdown is in force.
  return {
    switches: Array.isArray(body?.switches) ? body.switches : [],
    emergency: body?.emergency && body.emergency.active ? body.emergency : { active: false },
  };
}

let engineAttached = "";

async function applyEngineSwitches() {
  let switches = [];
  try {
    const board = await fetchEngineSwitches();
    switches = board.switches;
    // EMERGENCY: Base44's switchboard answer decides whether this writer may touch a
    // position at all. Active means it may not — the emergency liquidator owns the book.
    // A failed read leaves the previous answer in place, which is the conservative one.
    engineLive.setEmergency(board.emergency);
  } catch (err) {
    console.error(`[engine] switchboard unavailable (${err.message}) — engine idle, Base44 unaffected`);
    return;
  }

  const attached = switches
    .filter((s) => s && s.mode && String(s.mode) !== "off")
    .map((s) => String(s.system).toUpperCase())
    .filter((s) => positionBook.tableFor(s));

  // Hand the same rows to the live writer. It writes ONLY for an account whose
  // engine is 'render' AND whose mode is 'live'; every other row leaves it refusing
  // every verdict, so deploying it changes nothing until the switchboard says so.
  engineLive.setModes(switches);

  // COMPARISON ONLY - a second read of the same four rows, straight from Cloud SQL.
  // Fire-and-forget on purpose: it runs after every decision for this sync has been
  // made, and can never delay, block or interrupt the sync or the tick path.
  compareSwitchboardFromPostgres(switches);

  const key = attached.slice().sort().join(",");
  if (key !== engineAttached) {
    engineAttached = key;
    engineShadow.enable(attached);
    const live = engineLive.liveSystems();
    console.log(attached.length
      ? `[engine] attached: ${attached
          .map((s) => {
            const row = switches.find((x) => String(x.system).toUpperCase() === s) || {};
            return `${s}(${String(row.engine || "base44")}/${String(row.mode || "off")})`;
          })
          .join(", ")} — live writers: ${live.length ? live.join(", ") : "none"}`
      : "[engine] attached: none");
  }
  if (!attached.length) return;

  for (const system of attached) {
    try {
      const n = await positionBook.load(system);
      if (key !== engineAttached) break; // superseded by a newer switch read
      console.log(`[engine] ${system} book: ${n} open position(s)`);
    } catch (err) {
      console.error(`[engine] ${system} book load failed: ${err.message}`);
    }
  }

  // Seed the symbols actually open plus SPY — once per session, never on the tick
  // path. SPY is included because the protective stop's market leg is scored on the
  // SPY series, so without it that half of the test has no bars at all.
  try {
    await engineShadow.primeSymbols([...symbolPositions.keys(), "SPY"]);
  } catch (err) {
    console.error(`[engine] candle seed: ${err.message}`);
  }
}


// ------------------------------------------------------------
// SWITCHBOARD CROSS-CHECK - PostgreSQL vs Base44, comparison only
//
// The engine acts ONLY on the getEngineSwitches answer above. This reads the same
// four rows a second time, straight from Cloud SQL through the worker own bridge,
// and compares system, engine and mode for ANEW, B, C and D. It decides nothing,
// writes nothing, and a failed read changes nothing.
//
// A missing row on either side counts as base44/off - the same default the engine
// itself applies - so both sides are compared on equal terms.
// ------------------------------------------------------------

const COMPARE_SYSTEMS = ["ANEW", "B", "C", "D"];

function normalizeSwitchRows(rows) {
  const out = {};
  for (const system of COMPARE_SYSTEMS) {
    const row = (Array.isArray(rows) ? rows : []).find(
      (r) => String((r && r.system) || "").toUpperCase() === system
    );
    out[system] = {
      engine: row && row.engine ? String(row.engine) : "base44",
      mode: row && row.mode ? String(row.mode) : "off",
    };
  }
  return out;
}

async function compareSwitchboardFromPostgres(base44Switches) {
  try {
    const rows = await filterEntities({ entity_name: "EngineSwitch", query: {}, limit: 50 });
    const pg = normalizeSwitchRows(rows);
    const ba = normalizeSwitchRows(base44Switches);
    const diffs = [];
    for (const system of COMPARE_SYSTEMS) {
      for (const field of ["engine", "mode"]) {
        if (ba[system][field] !== pg[system][field]) {
          diffs.push(`${system} ${field}: base44=${ba[system][field]} pg=${pg[system][field]}`);
        }
      }
    }
    if (diffs.length) {
      console.log(`[switchcompare] DIFF ${diffs.length}: ${diffs.join("; ")}`);
    } else {
      console.log(
        `[switchcompare] match: ${COMPARE_SYSTEMS.map((s) => `${s}=${ba[s].engine}/${ba[s].mode}`).join(" ")}`
      );
    }
  } catch (err) {
    console.error(
      `[switchcompare] PostgreSQL read failed (${err.message}) - comparison skipped, switchboard unchanged`
    );
  }
}


// ------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function fmt(n) {
  if (n == null || !Number.isFinite(Number(n))) return "n/a";
  return Number(n).toFixed(2);
}


// ------------------------------------------------------------
// TICK ROUTING - forward one tick to one position's handler
// ------------------------------------------------------------

// Send ONE price to ONE position's handler and log the outcome. pumpMailbox()
// below is the only caller and guarantees one request at a time per position,
// so no in-flight guard is needed here and two requests for the same position
// can never overlap.
//
// This function never throws - every failure is logged and returns - so a price
// waiting in the mailbox can never be stranded behind a failed request.
async function forwardTick(ref, symbol, price) {
  // THE ENGINE DECIDES FIRST, for every attached account, from the same price and the
  // same book. Returns null — at no cost — when the account is not attached.
  const verdict = engineShadow.decide(ref, symbol, price);

  // LIVE: Render is the executor for this account. The verdict is written through the
  // guarded position update and the tick is NEVER forwarded — that is the whole
  // migration, and the single-writer guarantee from the tick path's side. Base44's
  // handler for this account already returns a no-op once its engine row says render.
  if (engineLive.ownsWrites(ref.system)) {
    const result = await engineLive.apply(ref, verdict);
    if (result?.applied && result.reason !== "hold_state") {
      console.log(
        `[live] ${ref.system} ${symbol}: ${verdict.action}${verdict.event ? " " + verdict.event : ""}` +
        (verdict.pl_raw != null ? ` pl=${fmt(verdict.pl_raw)}` : "") +
        (verdict.exit_price != null ? ` @${fmt(verdict.exit_price)}` : "")
      );
    } else if (
      result &&
      result.reason !== "hold" &&
      result.reason !== "hold_state" &&
      result.reason !== "halted" &&   // DART D until it is turned on: decided, never written
      result.reason !== "not_owner"
    ) {
      console.error(`[live] ${ref.system} ${symbol}: ${verdict.action} not written (${result.reason})`);
    }
    return;
  }

  // Abort the request if the handler never responds, so one stalled request
  // cannot stop this position's mailbox from draining. The finally block below
  // always runs.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TICK_TIMEOUT_MS);

  // SHADOW: Base44 is still the writer, so the price is forwarded and its answer is
  // recorded beside the engine's verdict for the identical tick.
  try {
    const res = await fetch(`${BASE44_APP_URL}/functions/${ref.handler}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BASE44_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        positionId: ref.positionId,
        symbol,
        realtimePrice: price,
      }),
      signal: controller.signal,
    });

    let body = null;
    try { body = await res.json(); } catch (_) {}

    // Record the pair: the engine's verdict and Base44's, on the same price.
    engineShadow.record(ref, symbol, price, verdict, body);

    // Base44 is the writer in shadow mode, so its action is the freshest truth
    // about this position. Re-read it once after Base44 changes something, so the
    // engine's book can never sit up to 15 s stale and turn a real agreement into a
    // false disagreement. One read per ACTION, never per tick.
    if (engineShadow.enabled() && body && (body.applied || body.closed)) {
      positionBook.reloadOne(ref.system, ref.positionId).catch(() => {});
    }

    if (res.status === 404) {
      console.log(`[${ref.system}] ${symbol} -> ${ref.handler}: position not found`);
      return;
    }
    if (res.status === 409) {
      console.error(`[${ref.system}] ${symbol} -> ${ref.handler}: symbol mismatch`, body);
      return;
    }
    if (!res.ok) {
      console.error(`[${ref.system}] ${symbol} -> ${ref.handler}: HTTP ${res.status} ${JSON.stringify(body)}`);
      return;
    }

    // Log meaningful events only. Holds are silent.
    if (body?.closed) {
      console.log(`[${ref.system}] ${symbol} ${ref.handler}: CLOSED ${body.exit_reason || ""} pl=${fmt(body.pl)} net=${fmt(body.net_pl)}`);
    } else if (body?.applied) {
      console.log(`[${ref.system}] ${symbol} ${ref.handler}: ${body.event || "applied"} pl=${fmt(body.pl)}`);
    }
    // already_closed / already_applied / hold: silent.
  } catch (err) {
    if (err.name === "AbortError") {
      console.error(`[${ref.system}] ${symbol} -> ${ref.handler}: tick timed out after ${TICK_TIMEOUT_MS}ms (queue resumes in order)`);
    } else {
      console.error(`[${ref.system}] ${symbol} -> ${ref.handler}: ${err.message}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

// Each position's own FIFO mailbox (created on first use).
function mailboxFor(positionId) {
  let m = mailboxes.get(positionId);
  if (!m) {
    m = { draining: false, queue: [] };
    mailboxes.set(positionId, m);
  }
  return m;
}

// Hand one price to one position.
//
// EVERY PRINT IS QUEUED (2026-11-29). The mailbox used to keep a single pending
// slot and discard every later print while a request was in flight, so a busy
// position decided on one price and was blind to the rest of the tape. That lost
// the print that crossed a press level, the print that confirmed a two-print hard
// loss stop, and the print that armed a stop. Nothing is discarded now: the price
// is appended and the position's one drainer works the queue in arrival order, so
// every admissible print is decided on exactly once, in the order it traded.
//
// A re-delivered print is filtered upstream by the feed's own trade id (seenTrade),
// so the queue carries prints, not repeats of one print.
//
// WHAT THIS COSTS: a hold costs no database round trip (engineLive.apply returns
// before any write when nothing changed), so the queue only waits behind an actual
// state change - a press, a partial, an exit or an arming. Those are rare and
// rate-limited by the rules themselves.
function deliverTick(ref, symbol, price) {
  const m = mailboxFor(ref.positionId);
  m.queue.push({ ref, symbol, price });

  if (m.draining) {
    if (m.queue.length === MAILBOX_BACKLOG_WARN) {
      console.warn(`[mailbox] ${ref.system} ${symbol}: ${m.queue.length} prints queued behind a state change`);
    }
    return;
  }

  pumpMailbox(m).catch((err) => {
    console.error(`[mailbox] ${ref.system} ${symbol}: ${err?.message || err}`);
  });
}

// Drain one position's mailbox strictly in arrival order. Exactly one drainer runs
// per position, so two decisions for the same position can never overlap and a
// price can never be decided twice. A failure on one print is logged and the queue
// continues, so a single bad print can never strand the ones behind it.
async function pumpMailbox(m) {
  m.draining = true;

  try {
    while (m.queue.length) {
      const next = m.queue.shift();
      try {
        await forwardTick(next.ref, next.symbol, next.price);
      } catch (err) {
        console.error(`[mailbox] ${next.ref.system} ${next.symbol}: ${err?.message || err}`);
      }
    }
  } finally {
    m.draining = false;
  }
}

// symbol -> the trade identities already decided, so a re-delivered print is decided once.
//
// A print's identity is the feed's own trade id (frame.i, else the tape sequence q). It is
// NEVER the price and the timestamp: two genuine trades can print at the same price in the
// same millisecond, and both must be decided. A print that carries no identity is always
// delivered - nothing is dropped for lack of an id.
const RECENT_TRADE_IDS = 64;
const recentTrades = new Map();

function seenTrade(symbol, tradeId) {
  if (tradeId == null || tradeId === "") return false;
  const key = String(tradeId);
  let seen = recentTrades.get(symbol);
  if (!seen) {
    seen = { ids: new Set(), order: [] };
    recentTrades.set(symbol, seen);
  }
  if (seen.ids.has(key)) return true;
  seen.ids.add(key);
  seen.order.push(key);
  if (seen.order.length > RECENT_TRADE_IDS) seen.ids.delete(seen.order.shift());
  return false;
}

// exchangeMs is the venue's own stamp on this print, when the caller has one
// (Finnhub's socket tick carries `t`). It is used ONLY by the shadow comparison's
// lag measurement and never reaches a trading rule or a stored price.
//
// `source` names the feed that produced the price ("massive" or "finnhub"). It selects
// nothing but the standby bookkeeping — the same price takes the same path through
// every rule either way.
function routeTick(symbol, price, exchangeMs, source = "finnhub", tradeId = null) {
  // A print the feed has already delivered for this symbol is the SAME print, whatever
  // else is equal about it. Identity comes from the feed's own trade id, never from the
  // price and the timestamp: two genuine trades at the same price in the same millisecond
  // are two trades and both are decided.
  if (seenTrade(symbol, tradeId)) return;

  // Report a large move before the anchor moves, so the line carries both prices.
  noteLargeMove(symbol, price, source);
  lastTick.set(symbol, Date.now());
  lastPrice.set(symbol, price);
  // EVERY tick feeds the worker's own 1-minute series, whether or not a position is
  // open in it. SPY is subscribed permanently, so the market leg of the protective
  // stop gets real bars from the open instead of only an archived tail — before this
  // the SPY series was never built at all, and the market test could not be scored.
  recordBar(symbol, price);

  // Shadow mode: remember what Finnhub is quoting so Massive's prices can be
  // compared with it on the same symbol. Never affects the tick itself.
  // The print's own stamp travels with it, so the comparison can measure transit on
  // both feeds instead of only on Massive's. A REST fallback price carries no trade
  // stamp and is counted as unstamped rather than timed.
  if (PRICE_FEED === "massive-shadow") massiveFeed.noteFinnhubPrice(symbol, price, exchangeMs);

  const refs = symbolPositions.get(symbol);
  if (!refs || refs.length === 0) return;

  // A, B and C are independent: every position gets the tick through its own
  // mailbox, each with its own in-flight request, so a slow handler in one system
  // never delays another system's price.
  for (const ref of refs) deliverTick(ref, symbol, price);
}


// ------------------------------------------------------------
// MASSIVE PRIMARY, MASSIVE REST STANDBY
//
// Every accepted Massive price is routed and marks its symbol current. When the stream goes
// quiet on a symbol, Massive's own REST snapshot stands in (restStandbyPass below) and the
// symbol hands back on the next stream print. Finnhub is not in this path at all. Each
// takeover is logged with its symbol, its start time and how long the backup served it, so
// how often the backup is needed is visible in the log.
// ------------------------------------------------------------

// One Massive STREAM print. Every question about it is now asked by ONE gate
// (tradeConditions.admitPrice), so a stream print, a snapshot, a standby print and a quote
// cannot be judged by four different standards — the inconsistency that left five of the six
// price doors unguarded on 2026-11-09.
//
//   refuse      — its sale conditions, its age, or its execution time walking backwards say
//                 it does not describe the present. Dropped without touching the book; the
//                 next print decides.
//   quarantine  — fresh, but with NO execution stamp (no pt, no trft): nothing on the tape
//                 says when it traded. It may value a position; it may not close one. There
//                 is no substitute price behind it any more: it is dropped, counted, and the
//                 symbol's next print decides.
//   use         — adopted exactly as before.
//
// HOW FAR THE PRICE MOVED IS NOT A QUESTION HERE. No test in the gate takes a price, so a
// halt resume, an opening gap and a news spike are all prices. Size is reported by
// noteLargeMove and never refused.
async function onMassivePrice(symbol, price, exchangeMs, meta = {}) {
  try {
    const verdict = tradeConditions.admitPrice({
      source: "massive_stream",
      symbol,
      price,
      stampMs: exchangeMs,
      conditions: meta.conditions,
      participantMs: meta.participantMs,
      trfMs: meta.trfMs,
      // The print's own venue and size: exchange 4 (ADF) and anything under a round lot are
      // refused by the gate as of 2026-11-13, before any rule sees the price.
      exchange: meta.exchange,
      size: meta.size,
    });

    if (verdict.tier === "refuse") {
      rejectStreamPrint(symbol, price, verdict.reason);
      return;
    }
    if (verdict.tier === "quarantine") {
      // NO SUBSTITUTE PRICE (2026-11-10). A quarantined print may value a position but may
      // never close one, and the snapshot that used to stand in for it is gone. Whether the
      // quarantine came from a missing execution stamp or from a jump away from the tape, the
      // print is dropped from routing and counted, and the symbol's next print decides. A
      // second print agreeing with a magnitude jump clears that quarantine inside the gate, so
      // no symbol can freeze on a real move.
      rejectStreamPrint(symbol, price, verdict.reason, "gate");
      return;
    }

    adoptMassivePrice(symbol, price, Number(exchangeMs), meta.tradeId);
  } catch (err) {
    console.error(`[stream] ${symbol} gate error: ${err?.message || err}`);
  }
}

// REMOVED (2026-11-10): confirmUnprovenanced. It answered an unstamped print by borrowing a
// snapshot from the same provider and routing that instead — a second door onto the tick path
// for exactly the prints the gate had just refused to trust. Nothing replaces it: an unstamped
// print is dropped, counted in the gate's byCode, and the symbol's next provenanced print
// decides. A held position with no accepted price is alarmed by the NO-ACCEPTED-PRICE line in
// the heartbeat, which is the honest signal, instead of being fed a price by another route.

// A Massive price that has ALREADY been validated — by the gate, on whichever door it came
// through. Books it as current (ending any Finnhub takeover) and
// routes it exactly as before. Kept separate so the stamp rule cannot reject the one path
// that was already safe. No magnitude test exists on either side.
function adoptMassivePrice(symbol, price, exchangeMs = null, tradeId = null) {
  const ended = standby.noteMassive(symbol, price);
  if (ended) {
    console.log(
      `[standby] ${symbol} HANDED BACK to Massive at ${fmt(price)} — ` +
      `Finnhub served it ${(ended.durationMs / 1000).toFixed(1)}s from ` +
      `${new Date(ended.startedAt).toISOString()} (${ended.prints} print${ended.prints === 1 ? "" : "s"})`
    );
  }
  routeTick(symbol, price, exchangeMs, "massive", tradeId);
}

// ------------------------------------------------------------
// MASSIVE REST STANDBY (2026-11-11)
//
// Finnhub is NOT a price source. When the STREAM goes quiet on a symbol, the backup is
// Massive's own REST lookup — the snapshot's last trade — judged by the SAME gate a stream
// print goes through (age, sale conditions, monotonic tape), so the backup can never hand
// the engine a price the stream would have refused.
//
//   stream print within STALE_AFTER_MS → no lookup: the stream owns the symbol.
//   stream quiet longer than that      → one snapshot per pass, each takeover logged.
//   Massive down entirely              → no snapshot, no price, and every rule that needs
//                                        one (opening, Press, replacement, stop, exit)
//                                        has nothing to act on. Nothing is invented.
// ------------------------------------------------------------
const REST_STANDBY_INTERVAL_MS = 5000;
const REST_STANDBY_MAX_SYMBOLS = 40;

async function restStandbyPass() {
  if (PRICE_FEED !== "massive" || marketClosed) return;
  if (symbolPositions.size === 0) return;

  const nowMs = Date.now();
  const quiet = [...symbolPositions.keys()]
    .filter((s) => standby.massiveAgeMs(s, nowMs) > standby.STALE_AFTER_MS)
    .slice(0, REST_STANDBY_MAX_SYMBOLS);
  if (!quiet.length) return;

  for (const symbol of quiet) {
    const tick = await massiveFeed.snapshotTick(symbol);
    if (!tick) continue; // Massive has no snapshot: no price, and no substitute for one

    const verdict = tradeConditions.admitPrice({
      source: "massive_snapshot",
      symbol,
      price: tick.price,
      stampMs: tick.stampMs,
      conditions: tick.conditions,
      // Same three questions on the backup door: the snapshot's own venue and size travel
      // with it, so an ADF or odd-lot last trade cannot price a position either (2026-11-13).
      exchange: tick.exchange,
      size: tick.size,
    });
    if (verdict.tier !== "use") continue;

    const admitted = standby.admitRest(symbol, tick.price, { now: Date.now(), exchangeMs: tick.stampMs });
    if (!admitted.use) continue;
    if (admitted.started) {
      console.log(
        `[standby] ${symbol} REST TAKEOVER at ${new Date().toISOString()} — no stream print for ` +
        `${(admitted.massiveAgeMs / 1000).toFixed(1)}s, routing Massive snapshot ${tick.price}`
      );
    }
    adoptMassivePrice(symbol, tick.price, tick.stampMs, tick.tradeId);
  }
}


// ------------------------------------------------------------
// NO SECOND VENDOR SOCKET (2026-11-11)
//
// The Finnhub WebSocket — its one-socket rule, its 429 reconnect ladder, its standby
// handshake and its trade handler — is DELETED. It was unreachable since 2026-11-10 and it
// is not a price source: the only feed is Massive's stream, with Massive's own REST lookup
// as the backup. Nothing re-enables a second vendor from this file.
// ------------------------------------------------------------


// ------------------------------------------------------------
// NO QUIET-SYMBOL RECOVERY (REMOVED 2026-11-10)
//
// pollQuietSymbols used to run every three seconds and, for any open symbol whose stream had
// been silent for eight seconds, fetch a snapshot and route it as a tick. It was the single
// largest source of refused prices in the log — 296 of the last 300 refusal lines were this
// loop being told its snapshot was older than the stream print it was trying to replace — and
// it still could not supply a price when the market genuinely had none: at 09:58 ET on
// 2026-11-10 a held position sat unpriced through the whole loop and was logged NO ACCEPTED
// PRICE anyway.
//
// It is gone. The trading path now has exactly ONE source: Massive's own stream print, judged
// by tradeConditions.admitPrice. If a symbol is not printing, it has no price — and the
// heartbeat's NO-ACCEPTED-PRICE line names it, which is a state to act on rather than a price
// to invent. The 16:00 session close still asks the market for a closing price (closeQuote.js),
// because an exit at the close must be priced from that moment; that is the one remaining
// fetch and it is age-checked and labelled, never routed as a tick.
// ------------------------------------------------------------


// ------------------------------------------------------------
// THE PRICE THE CLOSE IS EXECUTED AT
//
// The sweep must close at a price that describes the market as of the close. The router keeps
// the last accepted price AND when it was accepted, so the close can judge its age instead of
// trusting it: a symbol that stopped printing an hour ago has an hour-old price.
// ------------------------------------------------------------

// Built from the router's own maps so the close can judge a price's AGE rather than trusting
// it. The policy (ask the market once at the close, label and count a stale fallback) is in
// closeQuote.js. This is the ONLY place a Massive snapshot still prices anything, and it
// prices a closing exit — not a tick, not a stop, not a press, not an entry.
const closePriceResolver = makeClosePriceResolver({
  lastPrice,
  lastTick,
  fetchSnapshot: (symbol) => massiveFeed.snapshotPrice(symbol),
});

// ------------------------------------------------------------
// STARTUP DATABASE VERIFICATION (READ-ONLY) — moved to dbVerify.js (2026-11-09).
// The same two whitelisted bridge reads, the same log lines, no trading effect.


// ------------------------------------------------------------
// START
// ------------------------------------------------------------

async function start() {
  // The halt list this process actually runs on, printed at startup, so a deploy can
  // be checked against it instead of assumed: halted accounts decide nothing, and
  // every other account is live here.
  console.log(
    `Starting DART real-time tick router (paper, USD) — live: ${["ANEW", "B", "C", "D"]
      .filter((s) => !isSystemHalted(s))
      .join(", ")} | halted: ${HALTED_SYSTEMS.join(", ") || "none"}`
  );

  // Graceful stop. The price providers allow ONE stream per account, so this process
  // must release its sockets before it exits — otherwise a redeploy's old instance
  // holds the stream while the new one opens, and both get closed as duplicates.
  process.on("SIGTERM", () => {
    console.log("[worker] SIGTERM — releasing price feeds before exit");
    try { massiveFeed.shutdown(); } catch (_) {}
    try { if (ws) { ws.removeAllListeners(); ws.terminate(); } } catch (_) {}
    // Write any buffered price-integrity rows before this process disappears, so a
    // redeploy cannot drop the history it was holding.
    Promise.resolve()
      .then(() => priceIncidents.flush())
      .catch(() => {})
      .finally(() => process.exit(0));
  });

  // Resolve the bridge credentials FIRST, so the verification below and the engine's
  // book reads both see a configured bridge. One request, before any tick.
  await resolveBridgeConfig();
  await resolveMassiveKey();

  // Decide the price feed now that every key is known.
  PRICE_FEED = resolveFeedMode();

  // Hand the same market-data key to the candle series so it can seed the full
  // session from the provider rather than the afternoon-only archive.
  configureCandles(MASSIVE_API_KEY);

  // PERMANENT PRICE-INTEGRITY HISTORY (2026-11-10). The gate reports every price it
  // refuses or quarantines to priceIncidents, which appends it to a memory buffer and
  // writes it to PostgreSQL in batches every five seconds — so the history survives
  // restarts without a database round trip anywhere on the tick path. The observer is a
  // bystander: it cannot change a verdict, a threshold or an exit, and if the bridge is
  // down the rows are dropped and counted rather than slowing a tick.
  priceIncidents.configure({
    systemsFor: (symbol) => (symbolPositions.get(String(symbol)) || []).map((ref) => ref.system),
  });
  tradeConditions.setVerdictObserver((verdict) => priceIncidents.record(verdict));
  console.log(
    `[incidents] price-integrity history → PriceRejection (PostgreSQL), batches of 500 every ` +
    `${5000 / 1000}s, run ${priceIncidents.stats().run}` +
    (priceIncidents.startFlusher() ? "" : " — flusher NOT started (bridge not configured)")
  );

  // Read-only database identity check. Deliberately NOT awaited: it must never
  // delay the first tick or the position sync, and it can never throw.
  verifyDatabase({ bridgeUrl: BRIDGE_URL, bridgeKey: BRIDGE_API_KEY });

  // Price feed. Massive is prepared in every mode; in shadow it only compares.
  massiveFeed.configure(MASSIVE_API_KEY);
  massiveFeed.enable(
    PRICE_FEED === "massive" ? "live" : PRICE_FEED === "massive-shadow" ? "shadow" : "off",
    onMassivePrice
  );
  const massiveStarted = massiveFeed.start();
  console.log(
    `[feed] price feed = ${PRICE_FEED}` +
    (massiveStarted ? " (massive stream up)" : " (massive idle)") +
    " — trading rules unchanged"
  );
  if (PRICE_FEED === "massive") {
    console.log(
      "[feed] backup = Massive REST lookup (no second vendor): armed — " +
      `a symbol only takes a snapshot price after ${standby.STALE_AFTER_MS / 1000}s without a stream print ` +
      `(${standby.MAX_PRINT_AGE_MS / 1000}s print age, no magnitude filter, same gate as a stream print), ` +
      `checked every ${REST_STANDBY_INTERVAL_MS / 1000}s; every takeover is logged`
    );
    setInterval(() => {
      restStandbyPass().catch((err) => console.error(`[standby] REST pass failed: ${err?.message || err}`));
    }, REST_STANDBY_INTERVAL_MS);
  }

  // Discover open positions across A, B and C.
  await syncWithBase44();

  // Discover newly opened / replacement positions, at a cadence that follows the
  // market: 15 s while the session is live, once a minute while the app reports it
  // closed inside the trading day, once every five minutes at night and on weekends.
  function scheduleSync() {
    setTimeout(async () => {
      await syncWithBase44();
      scheduleSync();
    }, nextSyncDelayMs());
  }
  scheduleSync();


  // THE SESSION END DOES NOT WAIT FOR A TRADE (2026-11-09). Every exit — the 16:00 close
  // included — is decided inside decideTick, which runs only when a price arrives, and for a
  // Render-owned account nothing else may write. A symbol that stops printing therefore has
  // no closing procedure at all, so this sweep closes any position its session has ended for
  // at the last price this process holds, through the same guarded write a tick uses.
  // Printed once at startup so a deploy can be checked against what it actually runs.
  console.log(
    `[close] session sweep every ${CLOSE_SWEEP_INTERVAL_MS / 1000}s — close price FETCHED at the close ` +
    `(max age ${CLOSE_MAX_PRICE_AGE_MS / 1000}s); with no current price the fill is labelled stale, never silent`
  );
  setInterval(() => {
    runSessionClose({
      systems: engineLive.liveSystems(),
      ids: positionBook.ids,
      get: positionBook.get,
      apply: (ref, verdict) => engineLive.apply(ref, verdict),
      reload: positionBook.reloadOne,
      // The close price is FETCHED at the close, not remembered from whenever the symbol last
      // printed (closeQuote.js). A fill at an hour-old price never happened in the market.
      resolvePrice: closePriceResolver,
      priceFor: (symbol) => lastPrice.get(symbol) ?? null,
    }).catch((err) => console.error(`[close] sweep failed: ${err?.message || err}`));
  }, CLOSE_SWEEP_INTERVAL_MS);

  // How often the standby had to cover for Massive, and what large moves were seen, in one
  // line every five minutes. Large moves are REPORTED ONLY — every one of them was used.
  setInterval(() => {
    const moves = largeMovesSummary();
    if (moves.total) {
      console.log(`[move] ${moves.total} large move(s) across ${moves.symbols} symbol(s) this process — all used, none refused`);
    }

    // THE GATE, IN ONE LINE (2026-11-09). Every source's verdicts are counted by reason, so a
    // door that has started refusing everything is visible instead of looking like a quiet
    // market — and a symbol holding an open position with no accepted price is NAMED, because
    // that symbol has no stop and no close.
    const gate = tradeConditions.gateSummary();
    const codes = Object.entries(gate.byCode);
    console.log(
      `[gate] use=${gate.use} quarantine=${gate.quarantine} refuse=${gate.refuse}` +
      (codes.length ? ` (${codes.map(([code, n]) => `${code}=${n}`).join(", ")})` : "")
    );
    // The history's own counters, beside the gate's: how many verdicts this process
    // recorded, how many reached PostgreSQL, and how many were dropped.
    const incidents = priceIncidents.stats();
    console.log(
      `[incidents] recorded=${incidents.recorded} written=${incidents.written} ` +
      `buffered=${incidents.buffered} dropped=${incidents.dropped} errors=${incidents.errors}` +
      (incidents.last_flush_at ? ` last_flush=${incidents.last_flush_at}` : "") +
      (incidents.last_error ? ` last_error=${incidents.last_error}` : "")
    );

    const silent = [...symbolPositions.keys()].filter((s) => {
      const at = lastTick.get(s) || 0;
      return !at || Date.now() - at > SILENT_SYMBOL_ALERT_MS;
    });
    if (silent.length) {
      console.warn(
        `[gate] NO ACCEPTED PRICE — ${silent.join(", ")}: a position in one of these has no stop ` +
        `and no close until a print passes the gate`
      );
    }

    if (PRICE_FEED !== "massive") return;
    const s = standby.summary();
    console.log(
      `[standby] takeovers=${s.takeovers} active=${s.activeCount} rest_prints=${s.restPrints}` +
      ` total=${(s.totalTakeoverMs / 1000).toFixed(1)}s longest=${(s.longestMs / 1000).toFixed(1)}s` +
      (s.activeCount
        ? ` (${s.active.map((a) => `${a.symbol} ${Math.round(a.ageMs / 1000)}s`).join(", ")})`
        : "") +
      (s.last ? ` | last ${s.last.symbol} ${(s.last.durationMs / 1000).toFixed(1)}s` : "")
    );
  }, 300000);

  // Drain the shadow-run rows. Writes only to the ShadowTick entity; no-ops while
  // nothing is attached.
  engineShadow.startFlusher();
}

start().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});
