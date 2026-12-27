// The five built-in Botarena bidders. Every bot is a pure function of the visible state.
// Exports: BOTS, BOT_IDS, BOT_BY_ID, getBot, botExamples (for Developer docs), SPRINT/MARGE/... raw runs.

import { mulberry32 } from './hash.js';

const PASS = 'pass';
const UNIT_COST = 3;
const START_CAPACITY = 24;
// The shuffled book averages 2.7 capacity units per order; used only as a planning estimate.
const AVG_ORDER_SIZE = 2.7;
const DEFAULT_RIVAL_FRACTION = 0.55;

const costOf = (size) => UNIT_COST * size;

function canBid(state) {
  return state.capacity >= state.size && state.ceiling >= costOf(state.size) + 1;
}

function clampBid(target, state) {
  const cost = costOf(state.size);
  return Math.max(cost + 1, Math.min(state.ceiling, Math.round(target)));
}

function maxProfitOf(state) {
  return state.ceiling - costOf(state.size);
}

/** Opponent's profit as a fraction of the order's maximum profit, for each valid prior bid. */
function bidFraction(event) {
  const margin = event.ceiling - costOf(event.size);
  if (margin <= 0) return 0;
  return (event.opponentBid - costOf(event.size)) / margin;
}

function plainOpponentFraction(state) {
  let sum = 0;
  let count = 0;
  for (const event of state.history) {
    if (!event.opponentValid || event.opponentBid === null) continue;
    sum += bidFraction(event);
    count++;
  }
  // Two pseudo-observations at 0.55 stop an early outlier from swinging the estimate.
  return (sum + DEFAULT_RIVAL_FRACTION * 2) / (count + 2);
}

function recentOpponentFraction(state) {
  let weighted = 0;
  let weight = 0;
  const history = state.history;
  for (let i = 0; i < history.length; i++) {
    const event = history[i];
    // More recent orders matter more; a pass or invalid bid contributes zero aggression.
    const w = Math.pow(1.16, i + 1);
    weighted += w * (event.opponentValid && event.opponentBid !== null ? bidFraction(event) : 0);
    weight += w;
  }
  weighted += DEFAULT_RIVAL_FRACTION * 2.4;
  weight += 2.4;
  return weighted / weight;
}

// ---------------------------------------------------------------- Sprint
/** Low-price volume: a small, disciplined markup ladder over cost, never below cost + 1. */
function sprint(state) {
  if (!canBid(state)) return PASS;
  const cost = costOf(state.size);
  const room = maxProfitOf(state);
  const slots = state.capacity / (AVG_ORDER_SIZE * state.ordersRemaining);

  // A volume specialist guards its capacity for small, high-frequency parcels.
  // It leaves bulky loads to the premium bidders unless capacity has piled up late.
  if (state.size >= 4 && slots < 0.55) return PASS;
  if (state.size === 3 && slots < 0.15) return PASS;

  // Ladder: cheap parcels get one extra unit, abundant capacity adds one, thin-margin orders stay tight.
  let markup = 1;
  if (state.size <= 2) markup += 1;
  if (slots > 0.25) markup += 1;
  if (room >= 8) markup += 1;
  if (slots < 0.18) markup -= 1;
  markup = Math.max(1, Math.min(markup, room));
  return clampBid(cost + markup, state);
}

// ---------------------------------------------------------------- Marge
/** Profit-first: cherry-picks generous orders and pays close to the ceiling to secure them. */
function marge(state) {
  if (!canBid(state)) return PASS;
  const cost = costOf(state.size);
  const room = maxProfitOf(state);
  const capRatio = state.capacity / (AVG_ORDER_SIZE * state.ordersRemaining);

  // Require both a real absolute margin and a sensible return per capacity unit.
  const reservation = Math.max(6, Math.ceil(state.size * 2.1));
  if (room < reservation) return PASS;
  if (capRatio < 0.16 && room < 9) return PASS;

  // Pay up for the orders worth having; leave at most one point on the table.
  const shade = room >= 11 ? 1 : 0;
  return clampBid(state.ceiling - shade, state);
}

// ---------------------------------------------------------------- Taktik v1
/**
 * Adaptive v1: compares the current order's ceiling margin with a capacity shadow price, and
 * estimates the opponent's aggressiveness as the plain mean fraction of maximum profit they bid.
 */
function taktik(state) {
  if (!canBid(state)) return PASS;
  const cost = costOf(state.size);
  const room = maxProfitOf(state);
  const capRatio = state.capacity / (AVG_ORDER_SIZE * state.ordersRemaining);

  // Capacity gets more valuable as it runs low; v1 keeps a loose reserve and chases volume.
  const reservePerUnit = 0.6 + 1.65 * (1 - Math.min(1, capRatio));
  const requiredMargin = Math.max(1, Math.ceil(state.size * reservePerUnit));
  if (room < requiredMargin) return PASS;

  const fraction = plainOpponentFraction(state);
  const targetMarkup = Math.max(1, Math.round(fraction * room));
  const bid = Math.max(cost + requiredMargin, cost + targetMarkup);
  return clampBid(bid, state);
}

// ---------------------------------------------------------------- Zufall-fix
/** Seeded pseudo-random valid bidding; the PRNG seed comes from the engine, never Math.random(). */
function zufallFix(state) {
  if (state.rngSeed === undefined || !canBid(state)) return PASS;
  const rng = mulberry32(state.rngSeed);
  const first = rng();
  if (first < 0.13) return PASS;
  const span = state.ceiling - (costOf(state.size) + 1) + 1;
  const pick = Math.floor(rng() * span);
  return clampBid(costOf(state.size) + 1 + pick, state);
}

// ---------------------------------------------------------------- Taktik v2
/**
 * Adaptive v2: recency-weighted rival estimate that treats passes as information, a slightly firmer
 * capacity reserve, seat-aware tie handling (strictly undercut in seat 2), and a guaranteed-win
 * branch when the opponent cannot physically take the order.
 */
function taktikV2(state) {
  if (!canBid(state)) return PASS;
  const cost = costOf(state.size);
  const room = maxProfitOf(state);
  const capRatio = state.capacity / (AVG_ORDER_SIZE * state.ordersRemaining);

  const reservePerUnit = 1.2 + 1.7 * (1 - Math.min(1, capRatio));
  const requiredMargin = Math.max(1, Math.ceil(state.size * reservePerUnit));
  if (room < requiredMargin) return PASS;

  // If the opponent cannot hold this parcel, only the shadow price matters: bid just enough.
  if (state.opponentCapacity < state.size) return clampBid(cost + requiredMargin, state);

  let fraction = recentOpponentFraction(state);
  // A rival with little capacity left is less likely to contest the next order.
  fraction *= 0.7 + 0.3 * Math.min(1.2, state.opponentCapacity / START_CAPACITY);
  const expectedMarkup = fraction * room;

  // Seat 1 wins exact ties, so it can sit on the estimate; seat 2 must stay strictly below it.
  let targetMarkup = state.seat === 1 ? Math.floor(expectedMarkup) : Math.ceil(expectedMarkup) - 1;
  targetMarkup = Math.max(1, targetMarkup);
  const bid = cost + Math.max(requiredMargin, targetMarkup);
  return clampBid(bid, state);
}

// ---------------------------------------------------------------- roster

export const SPRINT = Object.freeze({ id: 'sprint', name: 'Sprint', run: sprint });
export const MARGE = Object.freeze({ id: 'marge', name: 'Marge', run: marge });
export const TAKTIK = Object.freeze({ id: 'taktik', name: 'Taktik', run: taktik });
export const ZUFALL_FIX = Object.freeze({ id: 'zufall-fix', name: 'Zufall-fix', run: zufallFix });
export const TAKTIK_V2 = Object.freeze({ id: 'taktik-v2', name: 'Taktik v2', run: taktikV2 });

export const BOTS = Object.freeze([
  { ...SPRINT, role: 'Volume', blurb: 'Low-price ladder. Bids cost + 1 to + 4 to keep parcels moving.' },
  { ...MARGE, role: 'Premium', blurb: 'Profit-first. Waits for generous ceilings, then bids close to them.' },
  { ...TAKTIK, role: 'Adaptive v1', blurb: 'Shadow-prices capacity and shades bids with a plain mean rival estimate.' },
  { ...ZUFALL_FIX, role: 'Chaos', blurb: 'Seeded mulberry32 picks. Valid ranges, unpredictable prices.' },
  { ...TAKTIK_V2, role: 'Adaptive v2', blurb: 'Recency-weighted rival model, seat-aware undercutting and a guaranteed-win branch.' },
]);

export const BOT_IDS = Object.freeze(BOTS.map((bot) => bot.id));
export const BOT_BY_ID = Object.freeze(Object.fromEntries(BOTS.map((bot) => [bot.id, bot])));

export function getBot(id) {
  return BOT_BY_ID[id] || null;
}

/** Small copy-paste examples used by the Developer screen. */
export const botExamples = Object.freeze({
  minimum: `export const myBot = {
  id: 'my-bot',
  name: 'My Bot',
  run(state) {
    if (state.capacity < state.size) return 'pass';
    const bid = 3 * state.size + 1;
    return bid <= state.ceiling ? bid : 'pass';
  },
};`,
});
