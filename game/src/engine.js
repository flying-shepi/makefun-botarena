// Botarena duel engine: deterministic orders, pure bot calls, double-seat legs and the audit log.
// Exports: constants, normalizeSeed, generateOrders, evaluateBid, simulateDuel, stateAtStep,
// flattenEvents, orderSummary, validateLog, summarizeEvent.

import { mulberry32, seedToUint32 } from './hash.js';

export const SCHEMA_VERSION = 'botarena.duel/1';
export const BOT_STATE_SCHEMA = 'botarena.bot-state/1';
export const ORDERS_PER_LEG = 30;
export const LEGS = 2;
export const TOTAL_EVENTS = ORDERS_PER_LEG * LEGS;
export const START_CAPACITY = 24;
export const UNIT_COST = 3;
export const DEFAULT_SEED = '42';
export const MAX_STEP = TOTAL_EVENTS;
export const MIN_ORDER_SIZE = 1;
export const MAX_ORDER_SIZE = 5;
export const MIN_CEILING = 8;
export const MAX_CEILING = 28;

const SEED_PATTERN = /^[A-Za-z0-9._-]{1,24}$/;

/** Rules text kept with the engine so screens and tests never drift apart. */
export const RULES = Object.freeze({
  ordersPerLeg: ORDERS_PER_LEG,
  legs: LEGS,
  startCapacity: START_CAPACITY,
  unitCost: UNIT_COST,
  minOrderSize: MIN_ORDER_SIZE,
  maxOrderSize: MAX_ORDER_SIZE,
  minCeiling: MIN_CEILING,
  maxCeiling: MAX_CEILING,
  prioritySeat: 1,
});

/** Seed tokens are 1-24 ASCII letters, digits, dots, underscores or hyphens. Empty or invalid -> "42". */
export function normalizeSeed(raw) {
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  return SEED_PATTERN.test(text) ? text : DEFAULT_SEED;
}

/** A fresh 30-order delivery book for a seed. Sizes and margins vary; all ceilings are valid for their size. */
export function generateOrders(seed) {
  const clean = normalizeSeed(seed);
  const rng = mulberry32(seedToUint32(`botarena/orders/v1|${clean}`));

  // Every duel gets the same spread of parcel sizes, shuffled differently per seed.
  const sizeCounts = [[1, 7], [2, 8], [3, 6], [4, 5], [5, 4]];
  const sizes = [];
  for (const [size, count] of sizeCounts) {
    for (let i = 0; i < count; i++) sizes.push(size);
  }
  for (let i = sizes.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [sizes[i], sizes[j]] = [sizes[j], sizes[i]];
  }

  return sizes.map((size, i) => {
    const cost = UNIT_COST * size;
    const highestMargin = Math.min(14, MAX_CEILING - cost);
    const margin = 5 + Math.floor(rng() * (highestMargin - 4));
    const ceiling = cost + margin;
    return {
      index: i + 1,
      size,
      ceiling,
      cost,
      minBid: cost + 1,
      maxProfit: ceiling - cost,
    };
  });
}

function safeSubmitted(raw) {
  if (raw === null || raw === undefined) return 'pass';
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : String(raw);
  if (typeof raw === 'string') return raw === 'pass' ? 'pass' : raw.slice(0, 60);
  if (typeof raw === 'boolean') return raw;
  try {
    const text = JSON.stringify(raw);
    return text === undefined ? String(raw).slice(0, 60) : text.slice(0, 80);
  } catch {
    return String(raw).slice(0, 60);
  }
}

/**
 * Validate one submitted action against the order and the bidder's capacity.
 * A pass is no bid; an invalid numeric bid is never allowed to win.
 * Returns { submitted, pass, status, bid, valid, invalidReason }.
 */
export function evaluateBid(raw, size, ceiling, capacity) {
  const submitted = safeSubmitted(raw);
  const isPass = raw === null || raw === undefined || raw === 'pass';
  if (isPass) {
    return { submitted, pass: true, status: 'pass', bid: null, valid: false, invalidReason: null };
  }
  const invalid = (invalidReason) => ({ submitted, pass: false, status: 'invalid', bid: null, valid: false, invalidReason });
  if (typeof raw !== 'number') return invalid('not_a_number');
  if (!Number.isFinite(raw)) return invalid('not_a_number');
  if (!Number.isInteger(raw)) return invalid('not_integer');
  if (raw <= UNIT_COST * size) return invalid('not_above_cost');
  if (raw > ceiling) return invalid('over_ceiling');
  if (capacity < size) return invalid('capacity_infeasible');
  return { submitted, pass: false, status: 'valid', bid: raw, valid: true, invalidReason: null };
}

const otherSide = (side) => (side === 'a' ? 'b' : 'a');
const picked = (obj, side) => (side === 'a' ? obj.a : obj.b);

function rngFor(seed, botId, leg, orderIndex) {
  return seedToUint32(`botarena/rng/v1|${seed}|${botId}|${leg}|${orderIndex}`);
}

function publicHistoryEntry(event, side) {
  const mine = event.actions[side];
  const theirs = event.actions[otherSide(side)];
  return {
    orderIndex: event.orderIndex,
    size: event.size,
    ceiling: event.ceiling,
    mySubmitted: mine.submitted,
    myValid: mine.valid,
    myBid: mine.valid ? mine.bid : null,
    opponentSubmitted: theirs.submitted,
    opponentValid: theirs.valid,
    opponentBid: theirs.valid ? theirs.bid : null,
    winner: event.outcome.winner === null ? 'none' : event.outcome.winner === side ? 'self' : 'opponent',
  };
}

function makeBotState({ seed, bot, leg, seat, order, ordersRemaining, capacity, opponentCapacity, profit, opponentProfit, totalProfit, opponentTotalProfit, history }) {
  return {
    schema: BOT_STATE_SCHEMA,
    seed,
    botId: bot.id,
    botName: bot.name,
    leg,
    seat,
    orderIndex: order.index,
    ordersRemaining,
    size: order.size,
    ceiling: order.ceiling,
    cost: order.cost,
    minBid: order.minBid,
    capacity,
    initialCapacity: START_CAPACITY,
    opponentCapacity,
    profit,
    opponentProfit,
    totalProfit,
    opponentTotalProfit,
    history,
    rngSeed: rngFor(seed, bot.id, leg, order.index),
  };
}

function callBot(bot, state) {
  try {
    return bot.run(state);
  } catch {
    // A broken bot produces no bid. The error string is deliberately not logged.
    return null;
  }
}

/**
 * Run the full two-leg duel: same 30 orders twice, seats swapped, both bots reset to 24 capacity.
 * botA and botB are definitions { id, name, run(state) }. Returns a plain deterministic log.
 */
export function simulateDuel(seed, botA, botB) {
  const clean = normalizeSeed(seed);
  const orders = generateOrders(clean);
  const bots = { a: botA, b: botB };
  const events = [];
  const legs = [];
  const cumulative = { a: 0, b: 0 };

  for (let leg = 1; leg <= LEGS; leg++) {
    const seats = leg === 1 ? { a: 1, b: 2 } : { a: 2, b: 1 };
    const priorityBotId = leg === 1 ? botA.id : botB.id;
    const capacity = { a: START_CAPACITY, b: START_CAPACITY };
    const legProfit = { a: 0, b: 0 };
    const total = { a: cumulative.a, b: cumulative.b };
    const history = { a: [], b: [] };
    const legStartCapacity = { a: capacity.a, b: capacity.b };
    const legStartTotal = { a: total.a, b: total.b };

    for (let i = 0; i < ORDERS_PER_LEG; i++) {
      const order = orders[i];
      const orderIndex = order.index;
      const ordersRemaining = ORDERS_PER_LEG - i;
      const capacityBefore = { a: capacity.a, b: capacity.b };
      const profitBefore = { a: legProfit.a, b: legProfit.b };
      const totalBefore = { a: total.a, b: total.b };

      const actions = {};
      for (const side of ['a', 'b']) {
        const opponent = otherSide(side);
        const state = makeBotState({
          seed: clean,
          bot: bots[side],
          leg,
          seat: seats[side],
          order,
          ordersRemaining,
          capacity: capacity[side],
          opponentCapacity: capacity[opponent],
          profit: legProfit[side],
          opponentProfit: legProfit[opponent],
          totalProfit: total[side],
          opponentTotalProfit: total[opponent],
          history: history[side].slice(),
        });
        const raw = callBot(bots[side], state);
        const verdict = evaluateBid(raw, order.size, order.ceiling, capacity[side]);
        actions[side] = { botId: bots[side].id, seat: seats[side], ...verdict };
      }

      const A = actions.a;
      const B = actions.b;
      let winner = null;
      let winningBid = null;
      let winningSeat = null;
      let reason = 'no_valid_bid';
      let tieBrokenBySeat = false;
      let tie = false;

      if (A.valid && B.valid) {
        if (A.bid < B.bid) {
          winner = 'a';
          winningBid = A.bid;
          reason = 'lower_bid';
        } else if (B.bid < A.bid) {
          winner = 'b';
          winningBid = B.bid;
          reason = 'lower_bid';
        } else {
          tie = true;
          tieBrokenBySeat = true;
          winner = seats.a === 1 ? 'a' : 'b';
          winningBid = A.bid;
          reason = 'tie_seat_priority';
        }
      } else if (A.valid) {
        winner = 'a';
        winningBid = A.bid;
        reason = 'only_valid_bid';
      } else if (B.valid) {
        winner = 'b';
        winningBid = B.bid;
        reason = 'only_valid_bid';
      }
      if (winner !== null) winningSeat = seats[winner];

      const capacityAfter = { ...capacityBefore };
      const profitAfter = { ...profitBefore };
      const totalAfter = { ...totalBefore };
      const profitCredited = { a: 0, b: 0 };
      const capacitySpent = { a: 0, b: 0 };

      if (winner !== null) {
        const gain = winningBid - UNIT_COST * order.size;
        capacityAfter[winner] -= order.size;
        profitAfter[winner] += gain;
        totalAfter[winner] += gain;
        profitCredited[winner] = gain;
        capacitySpent[winner] = order.size;
      }

      const event = {
        eventIndex: events.length,
        leg,
        orderIndex,
        size: order.size,
        ceiling: order.ceiling,
        cost: order.cost,
        minBid: order.minBid,
        seats: { ...seats },
        priorityBotId,
        actions,
        capacityBefore,
        capacityAfter,
        profitBefore,
        profitAfter,
        totalBefore,
        totalAfter,
        outcome: {
          winner,
          winnerBotId: winner === null ? null : bots[winner].id,
          winningBid,
          winningSeat,
          reason,
          tie,
          tieBrokenBySeat,
          profitCredited,
          capacitySpent,
        },
      };
      events.push(event);

      for (const side of ['a', 'b']) history[side].push(publicHistoryEntry(event, side));
      capacity.a = capacityAfter.a;
      capacity.b = capacityAfter.b;
      legProfit.a = profitAfter.a;
      legProfit.b = profitAfter.b;
      total.a = totalAfter.a;
      total.b = totalAfter.b;
    }

    cumulative.a = total.a;
    cumulative.b = total.b;
    legs.push({
      leg,
      prioritySeat: 1,
      priorityBotId,
      seats: { ...seats },
      startCapacity: legStartCapacity,
      finalCapacity: { a: capacity.a, b: capacity.b },
      legProfit: { a: legProfit.a, b: legProfit.b },
      startTotal: legStartTotal,
      totalAfter: { a: total.a, b: total.b },
    });
  }

  let winner;
  if (cumulative.a > cumulative.b) {
    winner = { botKey: 'a', botId: botA.id, reason: 'higher_total', margin: cumulative.a - cumulative.b, draw: false };
  } else if (cumulative.b > cumulative.a) {
    winner = { botKey: 'b', botId: botB.id, reason: 'higher_total', margin: cumulative.b - cumulative.a, draw: false };
  } else {
    winner = { botKey: null, botId: null, reason: 'draw', margin: 0, draw: true };
  }

  return {
    schema: SCHEMA_VERSION,
    seed: clean,
    bots: { a: { id: botA.id, name: botA.name }, b: { id: botB.id, name: botB.name } },
    rules: { ...RULES },
    orderSequence: orders.map((o) => ({ ...o })),
    events,
    legs,
    totals: { a: cumulative.a, b: cumulative.b },
    winner,
  };
}

/** All 60 events of a duel, in order. */
export function flattenEvents(duel) {
  return duel.events;
}

/** A concise one-line description of an event's outcome (used by Replay and tests). */
export function summarizeEvent(event, duel) {
  const nameA = duel.bots.a.name;
  const nameB = duel.bots.b.name;
  const winnerName = event.outcome.winner === null ? null : event.outcome.winner === 'a' ? nameA : nameB;
  if (event.outcome.winner === null) {
    const bothPass = event.actions.a.pass && event.actions.b.pass;
    return bothPass ? 'Both bots passed: no winner, no capacity or profit change.' : 'Neither bot made a valid bid: no winner, no capacity or profit change.';
  }
  const gain = event.outcome.profitCredited[event.outcome.winner];
  const base = `${winnerName} wins with ${event.outcome.winningBid} and books +${gain} profit.`;
  if (event.outcome.reason === 'lower_bid') return `${base} Lower valid bid wins.`;
  if (event.outcome.reason === 'only_valid_bid') return `${base} Only valid bid.`;
  return `${base} Bids tied at ${event.outcome.winningBid}; seat ${event.outcome.winningSeat} takes priority.`;
}

/**
 * State after `step` settled events (0..60). Both Arena and Replay use this exact mapping.
 * The "focus event" is the next order to be called for step < 60, or the final order at step 60.
 */
export function stateAtStep(duel, step) {
  const clamped = Math.max(0, Math.min(MAX_STEP, Number.isFinite(Number(step)) ? Math.trunc(Number(step)) : 0));
  const events = duel.events;
  const settled = events.slice(0, clamped);
  let capacity, profit, total;
  if (settled.length === 0) {
    capacity = { a: START_CAPACITY, b: START_CAPACITY };
    profit = { a: 0, b: 0 };
    total = { a: 0, b: 0 };
  } else if (clamped === ORDERS_PER_LEG) {
    // Leg 1 has just ended: leg 2 opens with both bots reset, while duel totals carry over.
    capacity = { a: START_CAPACITY, b: START_CAPACITY };
    profit = { a: 0, b: 0 };
    total = { ...settled[settled.length - 1].totalAfter };
  } else {
    const last = settled[settled.length - 1];
    capacity = { ...last.capacityAfter };
    profit = { ...last.profitAfter };
    total = { ...last.totalAfter };
  }
  const finished = clamped === MAX_STEP;
  const nextEvent = finished ? null : events[clamped];
  const focusEvent = finished ? events[MAX_STEP - 1] : events[clamped];
  const leg = clamped < ORDERS_PER_LEG ? 1 : 2;
  const settledInLeg = clamped < ORDERS_PER_LEG ? clamped : Math.min(ORDERS_PER_LEG, clamped - ORDERS_PER_LEG);
  return {
    step: clamped,
    clamped: clamped !== Number(step),
    finished,
    leg,
    settledInLeg,
    capacity,
    profitThisLeg: profit,
    totalScores: total,
    nextEvent,
    focusEvent,
    lastSettledEvent: settled.length ? settled[settled.length - 1] : null,
    settledEvents: settled,
  };
}

/** Basic import validator. It checks shape and arithmetic consistency, never executes imported code. */
export function validateLog(log) {
  const errors = [];
  const fail = (message) => { if (errors.length < 12) errors.push(message); };
  if (log === null || typeof log !== 'object' || Array.isArray(log)) return { ok: false, errors: ['Log must be a JSON object.'] };
  if (log.schema !== SCHEMA_VERSION) fail(`schema must be "${SCHEMA_VERSION}".`);
  if (typeof log.seed !== 'string' || !SEED_PATTERN.test(log.seed)) fail('seed must be a valid seed token.');
  if (!log.bots || typeof log.bots !== 'object') fail('bots must be an object with a and b.');
  else {
    for (const side of ['a', 'b']) {
      const bot = log.bots[side];
      if (!bot || typeof bot.id !== 'string' || !bot.id || typeof bot.name !== 'string' || !bot.name) fail(`bots.${side} needs id and name.`);
    }
    if (log.bots.a && log.bots.b && log.bots.a.id === log.bots.b.id) fail('bots.a and bots.b must be different bots.');
  }
  if (!Array.isArray(log.events)) {
    fail('events must be an array.');
    return { ok: false, errors };
  }
  if (log.events.length !== TOTAL_EVENTS) fail(`events must hold exactly ${TOTAL_EVENTS} orders.`);
  for (let i = 0; i < log.events.length; i++) {
    const event = log.events[i];
    const tag = `events[${i}]`;
    if (!event || typeof event !== 'object') { fail(`${tag} is not an object.`); continue; }
    if (event.eventIndex !== i) fail(`${tag}.eventIndex must be ${i}.`);
    const expectedLeg = i < ORDERS_PER_LEG ? 1 : 2;
    const expectedOrder = (i % ORDERS_PER_LEG) + 1;
    if (event.leg !== expectedLeg) fail(`${tag}.leg must be ${expectedLeg}.`);
    if (event.orderIndex !== expectedOrder) fail(`${tag}.orderIndex must be ${expectedOrder}.`);
    if (!Number.isInteger(event.size) || event.size < MIN_ORDER_SIZE || event.size > MAX_ORDER_SIZE) fail(`${tag}.size must be an integer 1-5.`);
    if (!Number.isInteger(event.ceiling) || event.ceiling < MIN_CEILING || event.ceiling > MAX_CEILING) fail(`${tag}.ceiling must be an integer 8-28.`);
    if (!event.actions || !event.actions.a || !event.actions.b) { fail(`${tag}.actions needs a and b.`); continue; }
    for (const side of ['a', 'b']) {
      const act = event.actions[side];
      if (typeof act.valid !== 'boolean') fail(`${tag}.actions.${side}.valid must be boolean.`);
      if (act.valid) {
        if (!Number.isInteger(act.bid)) fail(`${tag}.actions.${side}.bid must be an integer when valid.`);
      } else if (act.bid !== null) fail(`${tag}.actions.${side}.bid must be null when not valid.`);
    }
    if (!event.outcome || typeof event.outcome !== 'object') { fail(`${tag}.outcome missing.`); continue; }
    const outcome = event.outcome;
    if (![null, 'a', 'b'].includes(outcome.winner)) fail(`${tag}.outcome.winner must be "a", "b" or null.`);
    if (!['lower_bid', 'tie_seat_priority', 'only_valid_bid', 'no_valid_bid'].includes(outcome.reason)) fail(`${tag}.outcome.reason is not recognised.`);
    for (const key of ['capacityAfter', 'profitAfter', 'totalAfter']) {
      const map = event[key];
      if (!map || typeof map.a !== 'number' || typeof map.b !== 'number' || !Number.isFinite(map.a) || !Number.isFinite(map.b)) fail(`${tag}.${key} must hold finite a and b totals.`);
    }
    if (outcome.profitCredited && (typeof outcome.profitCredited.a !== 'number' || typeof outcome.profitCredited.b !== 'number')) fail(`${tag}.outcome.profitCredited must hold a and b.`);
  }
  if (!Array.isArray(log.legs) || log.legs.length !== LEGS) fail(`legs must hold ${LEGS} entries.`);
  if (!log.totals || typeof log.totals.a !== 'number' || typeof log.totals.b !== 'number' || !Number.isFinite(log.totals.a) || !Number.isFinite(log.totals.b)) fail('totals must hold finite a and b.');
  if (!log.winner || typeof log.winner !== 'object' || !['higher_total', 'draw'].includes(log.winner.reason)) fail('winner block is missing or invalid.');
  if (errors.length === 0) {
    const last = log.events[TOTAL_EVENTS - 1];
    if (log.totals.a !== last.totalAfter.a || log.totals.b !== last.totalAfter.b) fail('totals must equal the final event totals.');
    for (let i = 0; i < TOTAL_EVENTS; i++) {
      const event = log.events[i];
      const prev = i === 0 ? { capacityAfter: { a: START_CAPACITY, b: START_CAPACITY }, profitAfter: { a: 0, b: 0 }, totalAfter: { a: 0, b: 0 } }
        : i === ORDERS_PER_LEG ? { capacityAfter: { a: START_CAPACITY, b: START_CAPACITY }, profitAfter: { a: 0, b: 0 }, totalAfter: log.events[i - 1].totalAfter }
          : log.events[i - 1];
      for (const side of ['a', 'b']) {
        if (!event.capacityBefore || event.capacityBefore[side] !== prev.capacityAfter[side]) { fail(`events[${i}].capacityBefore.${side} does not continue the previous state.`); break; }
        if (!event.profitBefore || event.profitBefore[side] !== prev.profitAfter[side]) { fail(`events[${i}].profitBefore.${side} does not continue the previous state.`); break; }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
