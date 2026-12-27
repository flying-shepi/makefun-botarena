// League and version-comparison runners. Everything here is recomputed from the engine on demand.
// Exports: LEAGUE_SEED, DEFAULT_VERSION_SEEDS, DEFAULT_VERSION_OPPONENTS, duelOutcomeFor,
// computeRoundRobin, computeVersionComparison, formatAction, verifyImportedLog, parseSeedList, parseOpponentList.

import { TOTAL_EVENTS, ORDERS_PER_LEG, START_CAPACITY, normalizeSeed, simulateDuel, validateLog } from './engine.js';
import { canonicalJson, logHash, shortHash } from './hash.js';
import { BOTS, BOT_BY_ID, getBot } from './bots.js';

export const LEAGUE_SEED = 'season-13';
export const DEFAULT_VERSION_SEEDS = Object.freeze(['11', '29', '42', '77', '101', '2026']);
export const DEFAULT_VERSION_OPPONENTS = Object.freeze(['sprint', 'marge', 'zufall-fix']);
export const V1_ID = 'taktik';
export const V2_ID = 'taktik-v2';

const other = (side) => (side === 'a' ? 'b' : 'a');

/** Match points: 3 for a duel win, 1 for a draw, 0 for a loss. */
export function matchPoints(outcome) {
  return outcome === 'win' ? 3 : outcome === 'draw' ? 1 : 0;
}

/** Result for the bot sitting on side `side` of a duel log. */
export function duelOutcomeFor(duel, side) {
  const mine = duel.totals[side];
  const theirs = duel.totals[other(side)];
  const outcome = mine > theirs ? 'win' : mine < theirs ? 'loss' : 'draw';
  return { outcome, points: matchPoints(outcome), score: mine, opponentScore: theirs, margin: mine - theirs };
}

/** Round robin over a roster (default all five built-ins), one double-seat duel per unordered pair. */
export function computeRoundRobin(roster = BOTS, seed = LEAGUE_SEED) {
  const bots = roster.slice();
  const n = bots.length;
  const matches = [];
  const matrix = Array.from({ length: n }, () => Array.from({ length: n }, () => null));

  for (let i = 0; i < n; i++) {
    matrix[i][i] = { kind: 'diagonal' };
    for (let j = i + 1; j < n; j++) {
      const a = bots[i];
      const b = bots[j];
      const duel = simulateDuel(seed, a, b);
      const forA = duelOutcomeFor(duel, 'a');
      const forB = duelOutcomeFor(duel, 'b');
      matches.push({
        index: matches.length,
        seed: duel.seed,
        aId: a.id,
        bId: b.id,
        aName: a.name,
        bName: b.name,
        duel,
        hash: logHash(duel),
        winnerBotId: duel.winner.botId,
        draw: duel.winner.draw,
        scoreA: duel.totals.a,
        scoreB: duel.totals.b,
        margin: duel.totals.a - duel.totals.b,
        resultA: forA,
        resultB: forB,
      });
      const kind = forA.outcome === 'win' ? 'win' : forA.outcome === 'loss' ? 'loss' : 'draw';
      matrix[i][j] = { kind, margin: forA.margin, opponentId: b.id, matchIndex: matches.length - 1 };
      matrix[j][i] = { kind: kind === 'win' ? 'loss' : kind === 'loss' ? 'win' : 'draw', margin: -forA.margin, opponentId: a.id, matchIndex: matches.length - 1 };
    }
  }

  const table = bots.map((bot, index) => {
    const stats = { id: bot.id, name: bot.name, role: bot.role || '', index, played: 0, wins: 0, draws: 0, losses: 0, points: 0, totalProfit: 0, totalOpponentProfit: 0, totalMargin: 0 };
    for (const match of matches) {
      let result = null;
      if (match.aId === bot.id) result = match.resultA;
      else if (match.bId === bot.id) result = match.resultB;
      if (result === null) continue;
      stats.played++;
      if (result.outcome === 'win') stats.wins++;
      else if (result.outcome === 'draw') stats.draws++;
      else stats.losses++;
      stats.points += result.points;
      stats.totalProfit += result.score;
      stats.totalOpponentProfit += result.opponentScore;
      stats.totalMargin += result.margin;
    }
    stats.avgScore = stats.played === 0 ? 0 : stats.totalProfit / stats.played;
    stats.avgMargin = stats.played === 0 ? 0 : stats.totalMargin / stats.played;
    return stats;
  });

  // Sort: points, wins, average margin, average duel profit, then id for a total order.
  table.sort((x, y) => (
    y.points - x.points ||
    y.wins - x.wins ||
    y.avgMargin - x.avgMargin ||
    y.avgScore - x.avgScore ||
    (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
  ));
  table.forEach((row, rank) => { row.rank = rank + 1; });

  return { seed: normalizeSeed(seed), bots: bots.map((bot) => ({ id: bot.id, name: bot.name })), matchCount: matches.length, matches, table, matrix };
}

function emptyTally(paired) {
  return { paired, wins: 0, draws: 0, losses: 0, points: 0, totalProfit: 0, totalOpponentProfit: 0, totalMargin: 0, avgMargin: 0, avgProfit: 0 };
}

function addTally(tally, result) {
  if (result.outcome === 'win') tally.wins++;
  else if (result.outcome === 'draw') tally.draws++;
  else tally.losses++;
  tally.points += result.points;
  tally.totalProfit += result.score;
  tally.totalOpponentProfit += result.opponentScore;
  tally.totalMargin += result.margin;
}

function finishTally(tally) {
  tally.avgMargin = tally.paired === 0 ? 0 : tally.totalMargin / tally.paired;
  tally.avgProfit = tally.paired === 0 ? 0 : tally.totalProfit / tally.paired;
  return tally;
}

/** Human-readable action: a valid bid, "pass", or "x (invalid reason)". */
export function formatAction(action) {
  if (!action) return 'missing';
  if (action.pass || action.submitted === 'pass') return 'pass';
  if (action.valid) return String(action.bid);
  return `${String(action.submitted)} (invalid: ${String(action.invalidReason).replaceAll('_', ' ')})`;
}

function winnerName(event, duel) {
  if (event.outcome.winner === null) return 'none';
  return event.outcome.winner === 'a' ? duel.bots.a.name : duel.bots.b.name;
}

/**
 * Run Taktik v1 and v2 against the same opponents and seeds; tally match points and list every order
 * whose actions, winner or credited profit differ between the two logs.
 */
export function computeVersionComparison(options = {}) {
  const v1 = options.v1 || getBot(V1_ID);
  const v2 = options.v2 || getBot(V2_ID);
  const opponents = (options.opponents && options.opponents.length ? options.opponents : DEFAULT_VERSION_OPPONENTS).map((id) => getBot(id)).filter(Boolean);
  const seeds = (options.seeds && options.seeds.length ? options.seeds : DEFAULT_VERSION_SEEDS).map((seed) => normalizeSeed(seed));

  const fixtures = [];
  const changedOrders = [];
  const tallyV1 = emptyTally(0);
  const tallyV2 = emptyTally(0);

  for (const seed of seeds) {
    for (const opponent of opponents) {
      const v1Duel = simulateDuel(seed, v1, opponent);
      const v2Duel = simulateDuel(seed, v2, opponent);
      const forV1 = duelOutcomeFor(v1Duel, 'a');
      const forV2 = duelOutcomeFor(v2Duel, 'a');
      tallyV1.paired++;
      tallyV2.paired++;
      addTally(tallyV1, forV1);
      addTally(tallyV2, forV2);
      const fixtureIndex = fixtures.length;
      fixtures.push({
        index: fixtureIndex,
        seed,
        opponentId: opponent.id,
        opponentName: opponent.name,
        v1Duel,
        v2Duel,
        v1Hash: logHash(v1Duel),
        v2Hash: logHash(v2Duel),
        v1: forV1,
        v2: forV2,
        v1WinnerBotId: v1Duel.winner.botId,
        v2WinnerBotId: v2Duel.winner.botId,
        v1Totals: { ...v1Duel.totals },
        v2Totals: { ...v2Duel.totals },
      });

      for (let i = 0; i < TOTAL_EVENTS; i++) {
        const oldEvent = v1Duel.events[i];
        const newEvent = v2Duel.events[i];
        const oldA = oldEvent.actions.a;
        const newA = newEvent.actions.a;
        const oldB = oldEvent.actions.b;
        const newB = newEvent.actions.b;
        const aChanged = oldA.submitted !== newA.submitted || oldA.valid !== newA.valid;
        const bChanged = oldB.submitted !== newB.submitted || oldB.valid !== newB.valid;
        const winnerChanged = oldEvent.outcome.winner !== newEvent.outcome.winner || oldEvent.outcome.reason !== newEvent.outcome.reason;
        const profitSwingA = newEvent.outcome.profitCredited.a - oldEvent.outcome.profitCredited.a;
        const profitSwingB = newEvent.outcome.profitCredited.b - oldEvent.outcome.profitCredited.b;
        if (!aChanged && !bChanged && !winnerChanged && profitSwingA === 0 && profitSwingB === 0) continue;

        const bits = [];
        if (aChanged) bits.push(`v2 bid ${formatAction(newA)} vs v1 ${formatAction(oldA)}`);
        if (bChanged) bits.push(`${opponent.name} ${formatAction(oldB)} -> ${formatAction(newB)}`);
        if (winnerChanged) bits.push(`winner ${winnerName(oldEvent, v1Duel)} -> ${winnerName(newEvent, v2Duel)}`);
        if (profitSwingA !== 0) bits.push(`v2 profit ${profitSwingA > 0 ? '+' : ''}${profitSwingA}`);
        else if (profitSwingB !== 0) bits.push(`opponent profit ${profitSwingB > 0 ? '+' : ''}${profitSwingB}`);

        changedOrders.push({
          fixtureIndex,
          seed,
          opponentId: opponent.id,
          opponentName: opponent.name,
          leg: oldEvent.leg,
          orderIndex: oldEvent.orderIndex,
          eventIndex: i,
          material: winnerChanged || profitSwingA !== 0 || profitSwingB !== 0,
          size: oldEvent.size,
          ceiling: oldEvent.ceiling,
          old: {
            bidA: oldA.bid,
            submittedA: oldA.submitted,
            validA: oldA.valid,
            bidB: oldB.bid,
            submittedB: oldB.submitted,
            validB: oldB.valid,
            winner: oldEvent.outcome.winner,
            winnerBotId: oldEvent.outcome.winnerBotId,
            profitA: oldEvent.outcome.profitCredited.a,
            profitB: oldEvent.outcome.profitCredited.b,
          },
          new: {
            bidA: newA.bid,
            submittedA: newA.submitted,
            validA: newA.valid,
            bidB: newB.bid,
            submittedB: newB.submitted,
            validB: newB.valid,
            winner: newEvent.outcome.winner,
            winnerBotId: newEvent.outcome.winnerBotId,
            profitA: newEvent.outcome.profitCredited.a,
            profitB: newEvent.outcome.profitCredited.b,
          },
          oldText: { a: formatAction(oldA), b: formatAction(oldB) },
          newText: { a: formatAction(newA), b: formatAction(newB) },
          profitSwingA,
          profitSwingB,
          reason: bits.join('; '),
        });
      }
    }
  }

  // Material changes (winner or credited profit moved) come first so the important rows lead the list.
  changedOrders.sort((x, y) => (
    Number(y.material) - Number(x.material) ||
    x.fixtureIndex - y.fixtureIndex ||
    x.eventIndex - y.eventIndex
  ));

  finishTally(tallyV1);
  finishTally(tallyV2);
  const delta = {
    points: tallyV2.points - tallyV1.points,
    wins: tallyV2.wins - tallyV1.wins,
    draws: tallyV2.draws - tallyV1.draws,
    losses: tallyV2.losses - tallyV1.losses,
    totalProfit: tallyV2.totalProfit - tallyV1.totalProfit,
    totalMargin: tallyV2.totalMargin - tallyV1.totalMargin,
    avgMargin: tallyV2.avgMargin - tallyV1.avgMargin,
    avgProfit: tallyV2.avgProfit - tallyV1.avgProfit,
  };

  return {
    v1: { id: v1.id, name: v1.name, ...tallyV1 },
    v2: { id: v2.id, name: v2.name, ...tallyV2 },
    delta,
    seeds,
    opponents: opponents.map((bot) => ({ id: bot.id, name: bot.name })),
    fixtureCount: fixtures.length,
    duelCount: fixtures.length * 2,
    fixtures,
    changedOrders,
    changedCount: changedOrders.length,
  };
}

/** Parse a comma/space separated seed list for the Versions screen. Invalid tokens fall back or are skipped. */
export function parseSeedList(text, max = 12) {
  const tokens = String(text || '').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const out = [];
  for (const token of tokens) {
    const clean = normalizeSeed(token);
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

/** Keep only known opponent IDs, in roster order, excluding Taktik v1 and v2 themselves. */
export function parseOpponentList(text, roster = BOTS) {
  const wanted = new Set(String(text || '').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean));
  return roster.filter((bot) => bot.id !== V1_ID && bot.id !== V2_ID && wanted.has(bot.id)).map((bot) => bot.id);
}

/**
 * Parse, shape-check and (for built-in bots) re-simulate an exported duel log.
 * Returns { ok, errors, log, hash, shortHash, engineVerified, message }.
 */
export function verifyImportedLog(text, roster = BOTS) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (error) {
    return { ok: false, errors: [`Not valid JSON: ${error.message}`], log: null, hash: null, shortHash: null, engineVerified: false, message: 'Import failed: the text is not valid JSON.' };
  }
  const shape = validateLog(parsed);
  if (!shape.ok) {
    return { ok: false, errors: shape.errors, log: null, hash: null, shortHash: null, engineVerified: false, message: 'Import failed: the duel log shape is invalid.' };
  }
  const hash = logHash(parsed);
  const byId = Object.fromEntries(roster.map((bot) => [bot.id, bot]));
  const botA = byId[parsed.bots.a.id];
  const botB = byId[parsed.bots.b.id];
  if (botA && botB) {
    const expected = simulateDuel(parsed.seed, botA, botB);
    if (canonicalJson(expected) !== canonicalJson(parsed)) {
      return {
        ok: false,
        errors: ['The log does not match a clean engine replay for these bots and seed.'],
        log: null,
        hash,
        shortHash: shortHash(hash),
        engineVerified: false,
        message: `Import failed: engine replay produced a different log (${shortHash(logHash(expected))} vs ${shortHash(hash)}).`,
      };
    }
    return {
      ok: true,
      errors: [],
      log: parsed,
      hash,
      shortHash: shortHash(hash),
      engineVerified: true,
      message: `Imported and verified against a clean engine replay. Hash ${shortHash(hash)}.`,
    };
  }
  return {
    ok: true,
    errors: [],
    log: parsed,
    hash,
    shortHash: shortHash(hash),
    engineVerified: false,
    message: `Imported as structurally valid. Hash ${shortHash(hash)}. Built-in replay check skipped because this log names a bot outside the current roster.`,
  };
}

// Re-exported for screens that want to verify constants without another import.
export const INSPECT_CONSTANTS = Object.freeze({ TOTAL_EVENTS, ORDERS_PER_LEG, START_CAPACITY, BOT_COUNT: Object.keys(BOT_BY_ID).length });
