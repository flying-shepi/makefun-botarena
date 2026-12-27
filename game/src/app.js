// Botarena browser app: hash routing, five screens, playback and import/export.
// All content is rendered from the local deterministic engine; there are no network calls.

import {
  TOTAL_EVENTS, ORDERS_PER_LEG, START_CAPACITY, UNIT_COST, MAX_STEP, DEFAULT_SEED,
  normalizeSeed, simulateDuel, stateAtStep, summarizeEvent,
} from './engine.js';
import { BOTS, BOT_IDS, BOT_BY_ID, getBot, botExamples } from './bots.js';
import {
  LEAGUE_SEED, DEFAULT_VERSION_SEEDS, DEFAULT_VERSION_OPPONENTS, V1_ID, V2_ID,
  computeRoundRobin, computeVersionComparison, verifyImportedLog, formatAction,
} from './league.js';
import { logHash, shortHash } from './hash.js';

const ROUTES = ['arena', 'replay', 'leaderboard', 'versions', 'developer'];
const SEED_PATTERN = /^[A-Za-z0-9._-]{1,24}$/;
const PLAY_INTERVAL_MS = 700;
const DEFAULT_ARENA = Object.freeze({ aId: 'sprint', bId: 'taktik-v2' });

const state = {
  route: 'arena',
  arena: { seed: DEFAULT_SEED, aId: DEFAULT_ARENA.aId, bId: DEFAULT_ARENA.bId, step: 0, playing: false, notice: '' },
  replay: { seed: DEFAULT_SEED, aId: DEFAULT_ARENA.aId, bId: DEFAULT_ARENA.bId, step: 30, playing: false, notice: '', importedLog: null, importVerified: false, importMessage: '' },
  versions: {
    seeds: [...DEFAULT_VERSION_SEEDS],
    opponents: [...DEFAULT_VERSION_OPPONENTS],
    seedsInput: DEFAULT_VERSION_SEEDS.join(', '),
    notice: '',
  },
  dev: {
    seed: DEFAULT_SEED, aId: DEFAULT_ARENA.aId, bId: DEFAULT_ARENA.bId,
    copyMessage: '', copyOk: true,
    importDraft: '', importMessage: '', importOk: null,
  },
  league: null,
};

const cache = {
  arenaKey: '', arenaDuel: null, arenaHash: '',
  replayKey: '', replayDuel: null, replayHash: '',
  versionsKey: '', versionsResult: null,
  devKey: '', devDuel: null, devHash: '', devText: '',
  leagueJson: '',
};

let playTimer = null;
let screenEl = null;

// ---------------------------------------------------------------- small utilities

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const pad2 = (n) => String(n).padStart(2, '0');
const otherSide = (side) => (side === 'a' ? 'b' : 'a');
const fmtSigned = (n) => (n > 0 ? `+${n}` : String(n));
const fmtDecimal = (n) => (Math.round(n * 100) / 100).toFixed(2);

function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function truncate(text, max = 40) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function botNameById(duel, botId) {
  if (duel.bots.a.id === botId) return duel.bots.a.name;
  if (duel.bots.b.id === botId) return duel.bots.b.name;
  return String(botId);
}

function seedNotice(raw, clean, label = 'seed') {
  if (raw === null || raw === undefined) return '';
  if (clean === String(raw).trim()) return '';
  return `Invalid ${label} "${truncate(raw, 28)}" — using ${clean}.`;
}

function validatedSeedInput(raw, notices, label = 'seed') {
  const clean = normalizeSeed(raw);
  const note = seedNotice(raw, clean, label);
  if (note) notices.push(note);
  return clean;
}

function validatedBotInput(raw, fallbackId, sideLabel, notices) {
  const id = raw === null || raw === undefined ? '' : String(raw).trim();
  if (!id) return fallbackId;
  if (BOT_BY_ID[id]) return id;
  notices.push(`Unknown ${sideLabel} bot "${truncate(id, 28)}" — using ${BOT_BY_ID[fallbackId].name}.`);
  return fallbackId;
}

function distinctPair(aId, bId, notices) {
  if (aId !== bId) return [aId, bId];
  const replacement = aId === DEFAULT_ARENA.bId ? DEFAULT_ARENA.aId : DEFAULT_ARENA.bId;
  notices.push(`Bot A and Bot B must differ — ${BOT_BY_ID[replacement].name} takes the other seat.`);
  return [aId, replacement];
}

function parseStepInput(raw, fallback, notices) {
  if (raw === null || raw === undefined) return fallback;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    notices.push(`Step "${truncate(text, 18)}" is not an integer — using ${fallback}.`);
    return fallback;
  }
  const value = Number(text);
  const clamped = Math.max(0, Math.min(MAX_STEP, value));
  if (clamped !== value) notices.push(`Step ${value} is outside 0–${MAX_STEP} — clamped to ${clamped}.`);
  return clamped;
}

function parseStepParam(raw) {
  const notices = [];
  if (raw === null || raw === undefined) return { step: 0, notice: '' };
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    notices.push(`Step "${truncate(text, 18)}" is not an integer — using 0.`);
    return { step: 0, notice: notices.join(' ') };
  }
  const value = Number(text);
  const clamped = Math.max(0, Math.min(MAX_STEP, value));
  if (clamped !== value) notices.push(`Step ${value} is outside 0–${MAX_STEP} — clamped to ${clamped}.`);
  return { step: clamped, notice: notices.join(' ') };
}

function invalidReasonText(reason) {
  return ({
    not_a_number: 'not a number',
    not_integer: 'not an integer',
    not_above_cost: 'not above unit cost',
    over_ceiling: 'over the ceiling',
    capacity_infeasible: 'not enough capacity',
  })[reason] || String(reason || 'invalid');
}

// ---------------------------------------------------------------- playback

function clearTimer() {
  if (playTimer !== null) {
    clearInterval(playTimer);
    playTimer = null;
  }
}

function stopPlayback() {
  clearTimer();
  state.arena.playing = false;
  state.replay.playing = false;
}

function updateHashForRoute() {
  setHashSilently(buildRouteHash());
}

function startPlayback(which) {
  clearTimer();
  state.arena.playing = false;
  state.replay.playing = false;
  const ctx = state[which];
  if (ctx.step >= MAX_STEP) ctx.step = 0;
  ctx.playing = true;
  if (state.route === which) updateHashForRoute();
  render();
  playTimer = setInterval(() => {
    if (state.route !== which) {
      stopPlayback();
      return;
    }
    ctx.step = Math.min(MAX_STEP, ctx.step + 1);
    if (ctx.step >= MAX_STEP) {
      stopPlayback();
    }
    updateHashForRoute();
    render();
  }, PLAY_INTERVAL_MS);
}

function togglePlayback(which) {
  const ctx = state[which];
  if (ctx.playing) {
    stopPlayback();
    render();
  } else {
    startPlayback(which);
  }
}

function setStep(which, step) {
  stopPlayback();
  state[which].step = Math.max(0, Math.min(MAX_STEP, Math.trunc(step)));
  updateHashForRoute();
  render();
}

// ---------------------------------------------------------------- cached engine results

function arenaDuelInfo() {
  const a = getBot(state.arena.aId) || getBot(DEFAULT_ARENA.aId);
  const b = getBot(state.arena.bId) || getBot(DEFAULT_ARENA.bId);
  const key = `${state.arena.seed}|${a.id}|${b.id}`;
  if (cache.arenaKey !== key) {
    const duel = simulateDuel(state.arena.seed, a, b);
    cache.arenaKey = key;
    cache.arenaDuel = duel;
    cache.arenaHash = logHash(duel);
  }
  return { duel: cache.arenaDuel, hash: cache.arenaHash };
}

function replayDuelInfo() {
  if (state.replay.importedLog) {
    const duel = state.replay.importedLog;
    return { duel, hash: logHash(duel), imported: true };
  }
  const a = getBot(state.replay.aId) || getBot(DEFAULT_ARENA.aId);
  const b = getBot(state.replay.bId) || getBot(DEFAULT_ARENA.bId);
  const key = `${state.replay.seed}|${a.id}|${b.id}`;
  if (cache.replayKey !== key) {
    const duel = simulateDuel(state.replay.seed, a, b);
    cache.replayKey = key;
    cache.replayDuel = duel;
    cache.replayHash = logHash(duel);
  }
  return { duel: cache.replayDuel, hash: cache.replayHash, imported: false };
}

function ensureLeague() {
  if (!state.league) {
    const league = computeRoundRobin();
    const stable = JSON.stringify({ table: league.table, matches: league.matches.map((m) => ({ aId: m.aId, bId: m.bId, hash: m.hash, scoreA: m.scoreA, scoreB: m.scoreB })) });
    if (stable !== cache.leagueJson) {
      cache.leagueJson = stable;
      state.league = league;
    }
  }
  return state.league;
}

function versionResultInfo() {
  const key = `${state.versions.seeds.join(',')}|${state.versions.opponents.join(',')}`;
  if (cache.versionsKey !== key || !cache.versionsResult) {
    cache.versionsKey = key;
    cache.versionsResult = computeVersionComparison({ seeds: state.versions.seeds, opponents: state.versions.opponents });
  }
  return cache.versionsResult;
}

function ensureDevExport() {
  const botA = getBot(state.dev.aId) || getBot(DEFAULT_ARENA.aId);
  const botB = getBot(state.dev.bId) || getBot(DEFAULT_ARENA.bId);
  const key = `${state.dev.seed}|${botA.id}|${botB.id}`;
  if (cache.devKey !== key) {
    const duel = simulateDuel(state.dev.seed, botA, botB);
    cache.devKey = key;
    cache.devDuel = duel;
    cache.devHash = logHash(duel);
    cache.devText = JSON.stringify(duel, null, 2);
  }
  return { duel: cache.devDuel, hash: cache.devHash, text: cache.devText };
}

// ---------------------------------------------------------------- hash routing

function parseHash() {
  const raw = String(location.hash || '').replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  const rawRoute = (qIndex < 0 ? raw : raw.slice(0, qIndex)).trim();
  const query = qIndex < 0 ? '' : raw.slice(qIndex + 1);
  const params = new URLSearchParams(query);
  const notices = [];
  let route = rawRoute || 'arena';
  if (!ROUTES.includes(route)) {
    notices.push(`Unknown screen "${truncate(rawRoute, 24)}" — opened Arena instead.`);
    route = 'arena';
  }
  return { route, params, notices };
}

function buildRouteHash(route = state.route) {
  if (route === 'arena') {
    const s = state.arena;
    return `arena?seed=${encodeURIComponent(s.seed)}&a=${encodeURIComponent(s.aId)}&b=${encodeURIComponent(s.bId)}&step=${s.step}`;
  }
  if (route === 'replay') {
    const s = state.replay;
    return `replay?seed=${encodeURIComponent(s.seed)}&a=${encodeURIComponent(s.aId)}&b=${encodeURIComponent(s.bId)}&step=${s.step}`;
  }
  if (route === 'leaderboard') return 'leaderboard';
  if (route === 'developer') return 'developer';
  if (route === 'versions') {
    const sameSeeds = state.versions.seeds.length === DEFAULT_VERSION_SEEDS.length && state.versions.seeds.every((s, i) => s === DEFAULT_VERSION_SEEDS[i]);
    const sameOpponents = state.versions.opponents.length === DEFAULT_VERSION_OPPONENTS.length && state.versions.opponents.every((s, i) => s === DEFAULT_VERSION_OPPONENTS[i]);
    if (sameSeeds && sameOpponents) return 'versions';
    return `versions?seeds=${encodeURIComponent(state.versions.seeds.join(','))}&opponents=${encodeURIComponent(state.versions.opponents.join(','))}`;
  }
  return 'arena';
}

function setHashSilently(hash) {
  const wanted = `#${hash}`;
  if (location.hash !== wanted) history.replaceState(null, '', wanted);
}

function parseArenaParams(params, notices) {
  const rawSeed = params.has('seed') ? params.get('seed') : DEFAULT_SEED;
  const seed = validatedSeedInput(rawSeed, notices, 'seed');
  let aId = validatedBotInput(params.get('a'), DEFAULT_ARENA.aId, 'Bot A', notices);
  let bId = validatedBotInput(params.get('b'), DEFAULT_ARENA.bId, 'Bot B', notices);
  [aId, bId] = distinctPair(aId, bId, notices);
  let step = 0;
  if (params.has('step')) {
    const parsed = parseStepParam(params.get('step'));
    step = parsed.step;
    if (parsed.notice) notices.push(parsed.notice);
  }
  state.arena.seed = seed;
  state.arena.aId = aId;
  state.arena.bId = bId;
  state.arena.step = step;
  state.arena.playing = false;
}

function parseReplayParams(params, notices) {
  const rawSeed = params.has('seed') ? params.get('seed') : DEFAULT_SEED;
  const seed = validatedSeedInput(rawSeed, notices, 'seed');
  let aId = validatedBotInput(params.get('a'), DEFAULT_ARENA.aId, 'Bot A', notices);
  let bId = validatedBotInput(params.get('b'), DEFAULT_ARENA.bId, 'Bot B', notices);
  [aId, bId] = distinctPair(aId, bId, notices);
  let step = 30;
  if (params.has('step')) {
    const parsed = parseStepParam(params.get('step'));
    step = parsed.step;
    if (parsed.notice) notices.push(parsed.notice);
  }
  state.replay.seed = seed;
  state.replay.aId = aId;
  state.replay.bId = bId;
  state.replay.step = step;
  state.replay.playing = false;
}

function parseVersionsParams(params, notices) {
  let seeds = [...DEFAULT_VERSION_SEEDS];
  if (params.has('seeds')) {
    const rawTokens = String(params.get('seeds')).split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
    const valid = [];
    let invalidCount = 0;
    for (const token of rawTokens) {
      if (SEED_PATTERN.test(token)) {
        if (!valid.includes(token)) valid.push(token);
      } else invalidCount++;
      if (valid.length >= 12) break;
    }
    if (valid.length > 0) seeds = valid;
    else notices.push('No valid seeds in the link — using the default six-seed sample.');
    if (invalidCount > 0 && valid.length > 0) notices.push(`Skipped ${invalidCount} invalid seed token${invalidCount === 1 ? '' : 's'} from the link.`);
  }
  let opponents = [...DEFAULT_VERSION_OPPONENTS];
  if (params.has('opponents')) {
    const tokens = String(params.get('opponents')).split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
    const valid = BOTS.filter((bot) => bot.id !== V1_ID && bot.id !== V2_ID && tokens.includes(bot.id)).map((bot) => bot.id);
    if (valid.length > 0) opponents = valid;
    else notices.push('No valid opponents in the link — using Sprint, Marge and Zufall-fix.');
  }
  state.versions.seeds = seeds;
  state.versions.opponents = opponents;
  state.versions.seedsInput = seeds.join(', ');
}

function applyRoute(parsed, canonicalize = true) {
  stopPlayback();
  state.route = parsed.route;
  const notices = [...parsed.notices];
  if (state.route === 'arena') {
    parseArenaParams(parsed.params, notices);
    state.arena.notice = notices.join(' ');
  } else if (state.route === 'replay') {
    const previousSeed = state.replay.seed;
    const previousA = state.replay.aId;
    const previousB = state.replay.bId;
    parseReplayParams(parsed.params, notices);
    const keepImported = state.replay.importedLog
      && state.replay.importedLog.seed === state.replay.seed
      && state.replay.importedLog.bots.a.id === state.replay.aId
      && state.replay.importedLog.bots.b.id === state.replay.bId
      && previousSeed === state.replay.seed && previousA === state.replay.aId && previousB === state.replay.bId;
    if (!keepImported) {
      state.replay.importedLog = null;
      state.replay.importVerified = false;
      state.replay.importMessage = '';
    }
    state.replay.notice = notices.join(' ');
  } else if (state.route === 'leaderboard') {
    state.versions.notice = notices.join(' ');
  } else if (state.route === 'versions') {
    parseVersionsParams(parsed.params, notices);
    state.versions.notice = notices.join(' ');
  } else if (state.route === 'developer') {
    state.dev.importMessage = notices.join(' ');
    state.dev.importOk = notices.length ? false : null;
  }
  if (canonicalize) setHashSilently(buildRouteHash());
  render();
  if (screenEl) screenEl.scrollTop = 0;
}

// ---------------------------------------------------------------- control readers

function readArenaControls() {
  const notices = [];
  const seedRaw = $('#arena-seed') ? $('#arena-seed').value : state.arena.seed;
  const seed = validatedSeedInput(seedRaw, notices, 'seed');
  let aId = validatedBotInput($('#arena-a') ? $('#arena-a').value : state.arena.aId, DEFAULT_ARENA.aId, 'Bot A', notices);
  let bId = validatedBotInput($('#arena-b') ? $('#arena-b').value : state.arena.bId, DEFAULT_ARENA.bId, 'Bot B', notices);
  [aId, bId] = distinctPair(aId, bId, notices);
  return { seed, aId, bId, notice: notices.join(' ') };
}

function applyArenaControls({ fromChange = false } = {}) {
  stopPlayback();
  const next = readArenaControls();
  state.arena.seed = next.seed;
  state.arena.aId = next.aId;
  state.arena.bId = next.bId;
  state.arena.step = 0;
  state.arena.notice = next.notice;
  if (fromChange) state.arena.notice = next.notice;
  setHashSilently(buildRouteHash());
  render();
}

function loadReplayControls() {
  stopPlayback();
  const notices = [];
  const seedRaw = $('#replay-seed') ? $('#replay-seed').value : state.replay.seed;
  const seed = validatedSeedInput(seedRaw, notices, 'seed');
  let aId = validatedBotInput($('#replay-a') ? $('#replay-a').value : state.replay.aId, DEFAULT_ARENA.aId, 'Bot A', notices);
  let bId = validatedBotInput($('#replay-b') ? $('#replay-b').value : state.replay.bId, DEFAULT_ARENA.bId, 'Bot B', notices);
  [aId, bId] = distinctPair(aId, bId, notices);
  state.replay.seed = seed;
  state.replay.aId = aId;
  state.replay.bId = bId;
  state.replay.step = 0;
  state.replay.importedLog = null;
  state.replay.importVerified = false;
  state.replay.importMessage = '';
  state.replay.notice = notices.join(' ');
  setHashSilently(buildRouteHash());
  render();
}

function applyVersionsControls() {
  const notices = [];
  const rawText = $('#versions-seeds') ? $('#versions-seeds').value : state.versions.seedsInput;
  const tokens = rawText.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const valid = [];
  let invalid = 0;
  for (const token of tokens) {
    if (SEED_PATTERN.test(token)) {
      if (!valid.includes(token)) valid.push(token);
    } else invalid++;
    if (valid.length >= 12) break;
  }
  if (valid.length === 0) {
    notices.push('Enter at least one valid seed — keeping the current seed list.');
  } else {
    state.versions.seeds = valid;
    state.versions.seedsInput = valid.join(', ');
    if (invalid > 0) notices.push(`Skipped ${invalid} invalid seed token${invalid === 1 ? '' : 's'}.`);
  }
  const checked = $$('input[name="version-opponent"]:checked').map((el) => el.value).filter((id) => BOT_BY_ID[id] && id !== V1_ID && id !== V2_ID);
  if (checked.length === 0) {
    notices.push('Pick at least one opponent — keeping the current opponent set.');
  } else {
    state.versions.opponents = BOTS.filter((bot) => checked.includes(bot.id)).map((bot) => bot.id);
  }
  if (valid.length > 12) notices.push('Only the first 12 seeds are used.');
  state.versions.notice = notices.join(' ');
  setHashSilently(buildRouteHash());
  render();
}

// ---------------------------------------------------------------- shared fragments

function botOptions(selectedId) {
  return BOTS.map((bot) => `<option value="${bot.id}"${bot.id === selectedId ? ' selected' : ''}>${esc(bot.name)} · ${esc(bot.role)}</option>`).join('');
}

function noticeHtml(text) {
  if (!text) return '';
  return `<div class="notice" role="status"><span class="notice-icon">!</span><span>${esc(text)}</span></div>`;
}

function screenHead(eyebrow, title, factsHtml) {
  return `<div class="screen-head"><div class="head-title"><div class="eyebrow">${eyebrow}</div><h1>${title}</h1></div><div class="head-facts">${factsHtml}</div></div>`;
}

function headFact(label, valueHtml, extraClass = '') {
  return `<div class="fact ${extraClass}"><span>${label}</span>${valueHtml}</div>`;
}

function transportHtml(prefix, ctx, extraEnd = true) {
  const playLabel = ctx.playing ? '■ PAUSE' : '▶ PLAY';
  const playClass = ctx.playing ? 'is-playing' : '';
  return `<div class="transport">
    <button type="button" class="btn icon" id="${prefix}-back" data-action="${prefix}-back" aria-label="Step back one order" title="Step back">◀</button>
    <button type="button" class="btn play ${playClass}" id="${prefix}-play" data-action="${prefix}-play" aria-pressed="${ctx.playing ? 'true' : 'false'}">${playLabel}</button>
    <button type="button" class="btn icon" id="${prefix}-next" data-action="${prefix}-next" aria-label="Step forward one order" title="Step forward">▶</button>
    ${extraEnd ? `<button type="button" class="btn icon" id="${prefix}-end" data-action="${prefix}-end" aria-label="Jump to the final call" title="Jump to end">▶▶</button>` : ''}
  </div>`;
}

// ---------------------------------------------------------------- screen: Arena

function arenaBidCard(side, event, duel) {
  const action = event.actions[side];
  const bot = duel.bots[side];
  const won = event.outcome.winner === side;
  const kind = action.valid ? 'valid' : action.pass ? 'pass' : 'invalid';
  const stateLabel = action.valid ? 'VALID BID' : action.pass ? 'PASS' : 'INVALID';
  let value;
  if (action.valid) value = String(action.bid);
  else if (action.pass) value = 'PASS';
  else value = truncate(String(action.submitted), 9);
  let foot;
  if (won) foot = `TAKES IT · +${event.outcome.profitCredited[side]} PROFIT`;
  else if (event.outcome.winner === null) foot = action.pass ? 'NO SALE' : `NO SALE · ${invalidReasonText(action.invalidReason).toUpperCase()}`;
  else if (action.pass) foot = 'PASS · NO BID';
  else if (!action.valid) foot = `INVALID · ${invalidReasonText(action.invalidReason).toUpperCase()}`;
  else if (event.outcome.tie) foot = `TIED AT ${action.bid} · SEAT ${event.seats[side]} LOST PRIORITY`;
  else foot = `OUTBID · ${event.outcome.winningBid} WAS LOWER`;

  return `<div class="bid-card ${side} ${kind}${won ? ' is-winner' : ''}" data-side="${side}">
    <div class="bid-top">
      <span class="bid-bot"><i class="swatch ${side}"></i>${esc(bot.name)}</span>
      <span class="bid-tag ${kind}">${stateLabel}</span>
    </div>
    <div class="bid-value" aria-label="${esc(bot.name)} ${action.valid ? `bids ${action.bid}` : action.pass ? 'passes' : `invalid bid ${action.submitted}`}">${esc(value)}${action.valid ? '<small>pts</small>' : ''}</div>
    <div class="bid-foot">${won ? '<span class="win-mark">◆</span> ' : ''}${esc(foot)}</div>
  </div>`;
}

function arenaBotCard(side, bot, info, duel) {
  const meta = getBot(bot.id) || bot;
  const score = info.totalScores[side];
  const capacity = info.capacity[side];
  const seat = info.focusEvent.seats[side];
  const pct = Math.max(0, Math.min(100, (capacity / START_CAPACITY) * 100));
  const legProfit = info.profitThisLeg[side];
  const ordersLeft = info.finished ? 0 : ORDERS_PER_LEG - info.focusEvent.orderIndex + 1;
  return `<aside class="bot-card ${side}" id="arena-bot-${side}" data-bot="${bot.id}">
    <div class="bot-card-top">
      <span class="seat-chip ${seat === 1 ? 'priority' : ''}">SEAT ${seat} · ${seat === 1 ? 'PRIORITY' : 'CHALLENGER'}</span>
      <span class="bot-role">${esc(meta.role || 'BOT')}</span>
    </div>
    <div class="bot-name-row"><i class="swatch ${side}"></i><h2>${esc(bot.name)}</h2></div>
    <div class="bot-score-row">
      <div class="bot-score"><span class="score-label">DUEL SCORE</span><span class="score-value" id="arena-score-${side}">${score}</span></div>
      <div class="bot-leg-profit"><span>LEG ${info.leg} PROFIT</span><b>${legProfit}</b></div>
    </div>
    <div class="meter-row"><span>CAPACITY</span><b><span id="arena-cap-${side}">${capacity}</span> / ${START_CAPACITY}</b></div>
    <div class="meter ${capacity <= 4 ? 'low' : ''}" role="img" aria-label="${esc(bot.name)} has ${capacity} of ${START_CAPACITY} capacity left"><i style="width:${pct}%"></i></div>
    <div class="bot-meta"><span>USED <b>${START_CAPACITY - capacity}</b></span><span>ORDERS LEFT IN LEG <b>${ordersLeft}</b></span></div>
    <p class="bot-blurb">${esc(meta.blurb || '')}</p>
  </aside>`;
}

function ledgerRow(event, duel) {
  const a = event.actions.a;
  const b = event.actions.b;
  const w = event.outcome.winner;
  const bidCell = (side, action) => {
    const cls = action.valid ? 'bid-valid' : action.pass ? 'bid-pass' : 'bid-invalid';
    const win = w === side ? ' is-winner' : '';
    const label = action.valid ? String(action.bid) : action.pass ? 'pass' : `${truncate(String(action.submitted), 5)}!`;
    return `<td class="mono bid-cell ${cls}${win}">${esc(label)}</td>`;
  };
  const winnerText = w === null
    ? '<span class="muted">no sale</span>'
    : `<span class="win-tag ${w}">${esc(w === 'a' ? duel.bots.a.name : duel.bots.b.name)}</span><small class="gain">+${event.outcome.profitCredited[w]}</small>`;
  return `<tr data-event="${event.eventIndex}" class="${w ? `row-${w}` : 'row-none'}">
    <td class="mono order-cell">L${event.leg}·${pad2(event.orderIndex)}</td>
    <td class="num">${event.size}</td>
    <td class="num">${event.ceiling}</td>
    ${bidCell('a', a)}
    ${bidCell('b', b)}
    <td class="winner-cell">${winnerText}</td>
    <td class="mono cap-cell">${event.capacityAfter.a} / ${event.capacityAfter.b}</td>
  </tr>`;
}

function renderArena() {
  const { duel, hash } = arenaDuelInfo();
  const info = stateAtStep(duel, state.arena.step);
  const ctx = state.arena;
  const finished = info.finished;
  const factStatus = finished ? 'FINAL · 60/60' : `LIVE · ${info.step}/60`;
  const focus = info.focusEvent;
  const headline = finished ? '' : focus.outcome.winner === null
    ? `NO SALE · ORDER #${pad2(focus.orderIndex)}`
    : `${(focus.outcome.winner === 'a' ? duel.bots.a.name : duel.bots.b.name).toUpperCase()} TAKES ORDER #${pad2(focus.orderIndex)}`;

  const finishedPanel = `<section class="order-stage finished-panel">
    <div class="finish-kicker">◆ FINAL WHISTLE ◆</div>
    <div class="finish-title">${duel.winner.draw ? 'DEAD HEAT' : `${esc(duel.winner.botKey === 'a' ? duel.bots.a.name : duel.bots.b.name).toUpperCase()} WINS THE DUEL`}</div>
    <div class="finish-score"><span class="a">${esc(duel.bots.a.name)} ${duel.totals.a}</span><em>—</em><span class="b">${duel.totals.b} ${esc(duel.bots.b.name)}</span></div>
    <p class="finish-note">${duel.winner.draw ? 'Both legs level on duel profit; the ledger records a draw.' : `${esc(duel.winner.botId === duel.bots.a.id ? duel.bots.a.name : duel.bots.b.name)} wins by ${duel.winner.margin} on combined two-leg profit.`} ${esc(duel.bots.a.name)} held seat 1 in leg 1; ${esc(duel.bots.b.name)} held seat 1 in leg 2.</p>
    <button type="button" class="btn primary" data-action="arena-restart">▶ RUN THIS DUEL AGAIN</button>
  </section>`;

  const livePanel = `<section class="order-stage" data-event="${focus.eventIndex}">
    <div class="stage-banner"><span class="live-dot"></span><b>NOW CALLING</b><span class="stage-order-label">LEG ${focus.leg} · ORDER ${pad2(focus.orderIndex)} OF 30</span><span class="stage-seat-note">SEAT 1 PRIORITY: ${esc(botNameById(duel, focus.priorityBotId))}</span></div>
    <div class="order-main">
      <div class="order-id"><span>ORDER</span><b>#${pad2(focus.orderIndex)}</b></div>
      <div class="order-stat"><span>SIZE</span><b>${focus.size}</b><small>units</small></div>
      <div class="order-stat"><span>CEILING</span><b>${focus.ceiling}</b><small>pts</small></div>
      <div class="order-stat wide"><span>UNIT COST / MIN BID</span><b>${focus.cost} / ${focus.minBid}</b><small>cost = 3 × size</small></div>
    </div>
    <div class="bid-row">
      ${arenaBidCard('a', focus, duel)}
      ${arenaBidCard('b', focus, duel)}
    </div>
    <div class="stage-foot">
      <span class="outcome-pill ${focus.outcome.winner ? `winner-${focus.outcome.winner}` : 'no-sale'}">${esc(headline)}</span>
      <span class="stage-explain">${esc(summarizeEvent(focus, duel))}</span>
    </div>
  </section>`;

  const leg1 = info.step >= ORDERS_PER_LEG ? duel.legs[0].legProfit : info.profitThisLeg;
  const leg2 = info.step > ORDERS_PER_LEG ? info.profitThisLeg : { a: 0, b: 0 };
  const ledgerRows = info.settledEvents.map((event) => ledgerRow(event, duel)).join('');
  const ledgerBody = ledgerRows || `<div class="empty-state"><b>NO CALLS SETTLED YET</b><span>Order #01 is on the floor. Press PLAY or step forward to open the ledger.</span></div>`;

  screenEl.innerHTML = `
    ${screenHead('01 — NIGHT DISPATCH / LIVE DUEL', 'Arena', `
      ${headFact('SEED', `<strong id="arena-seed-fact">${esc(duel.seed)}</strong>`)}
      ${headFact('DUEL LOG HASH', `<strong class="mono hash-short" id="arena-hash" title="${hash}">${shortHash(hash)}</strong>`, 'hash')}
      ${headFact('CALL STATUS', `<strong id="arena-status-fact" class="${finished ? 'final' : 'live'}">${factStatus}</strong>`)}
    `)}
    ${noticeHtml(ctx.notice)}
    <div class="control-strip">
      <label class="field seed-field"><span>SEED</span><input id="arena-seed" type="text" value="${esc(ctx.seed)}" maxlength="24" spellcheck="false" autocomplete="off" aria-label="Duel seed"></label>
      <label class="field"><span>BOT A · SEAT 1 IN LEG 1</span><select id="arena-a" aria-label="Bot A">${botOptions(ctx.aId)}</select></label>
      <label class="field"><span>BOT B · SEAT 1 IN LEG 2</span><select id="arena-b" aria-label="Bot B">${botOptions(ctx.bId)}</select></label>
      <button type="button" class="btn primary" id="arena-run" data-action="arena-run">RUN DUEL</button>
      <button type="button" class="btn" id="arena-reset" data-action="arena-reset">RESET</button>
      <span class="control-spacer"></span>
      ${transportHtml('arena', ctx, true)}
      <div class="step-readout"><span>STEP</span><b id="arena-step">${info.step}</b><em>/ ${MAX_STEP}</em></div>
    </div>
    <div class="arena-grid">
      ${arenaBotCard('a', duel.bots.a, info, duel)}
      ${finished ? finishedPanel : livePanel}
      ${arenaBotCard('b', duel.bots.b, info, duel)}
    </div>
    <div class="arena-lower">
      <section class="panel ledger-panel">
        <div class="panel-head"><div><h3>SETTLED CALLS</h3><p>Both bids, the winner, profit booked and capacity after each order.</p></div><span class="count-pill">${info.settledEvents.length} / ${TOTAL_EVENTS}</span></div>
        <div class="table-scroll ledger-scroll" id="arena-ledger">
          <table class="data-table ledger-table">
            <thead><tr><th>ORDER</th><th>SIZE</th><th>CEIL</th><th>A BID</th><th>B BID</th><th>WINNER / +PROFIT</th><th>CAP A / B</th></tr></thead>
            <tbody>${ledgerRows}</tbody>
          </table>
          ${ledgerRows ? '' : ledgerBody}
        </div>
      </section>
      <aside class="panel leg-panel">
        <div class="panel-head"><div><h3>DUEL LEDGER</h3><p>${info.settledInLeg} of 30 orders settled in leg ${info.leg}${finished ? ' · complete' : ''}.</p></div><span class="count-pill">${Math.round((info.step / TOTAL_EVENTS) * 100)}%</span></div>
        <div class="progress-track" role="img" aria-label="${info.step} of ${TOTAL_EVENTS} calls settled"><i style="width:${(info.step / TOTAL_EVENTS) * 100}%"></i></div>
        <div class="leg-row ${info.leg === 1 && !finished ? 'active' : ''}">
          <div><span class="leg-tag">LEG 1</span><b>${esc(duel.bots.a.name)} · seat 1 priority</b></div>
          <div class="leg-score"><span class="a">${duel.bots.a.name} ${leg1.a}</span><span class="b">${duel.bots.b.name} ${leg1.b}</span></div>
        </div>
        <div class="leg-row ${info.leg === 2 && !finished ? 'active' : ''}">
          <div><span class="leg-tag">LEG 2</span><b>${esc(duel.bots.b.name)} · seat 1 priority</b></div>
          <div class="leg-score"><span class="a">${duel.bots.a.name} ${leg2.a}</span><span class="b">${duel.bots.b.name} ${leg2.b}</span></div>
        </div>
        <ul class="rule-list">
          <li><b>30</b> orders per leg, the same book twice.</li>
          <li><b>24</b> capacity each leg; a winner spends the order's size.</li>
          <li>Valid bid: integer, <b>&gt; 3 × size</b>, <b>≤ ceiling</b>, capacity ≥ size.</li>
          <li>Lowest valid bid wins; exact tie goes to the leg's priority seat.</li>
        </ul>
      </aside>
    </div>
  `;
  if (ctx.playing) $('#arena-play')?.classList.add('is-playing');
  const ledger = $('#arena-ledger');
  if (ledger) ledger.scrollTop = ledger.scrollHeight;
}

// ---------------------------------------------------------------- screen: Replay

function actionEvidence(side, event, duel) {
  const action = event.actions[side];
  const bot = duel.bots[side];
  const won = event.outcome.winner === side;
  const kind = action.valid ? 'valid' : action.pass ? 'pass' : 'invalid';
  let value;
  let detail;
  if (action.valid) {
    value = `${action.bid} pts`;
    detail = `Valid integer bid. Margin if it wins: +${action.bid - event.cost}. Ceiling ${event.ceiling}; cost ${event.cost}.`;
  } else if (action.pass) {
    value = 'PASS';
    detail = 'No bid submitted. A pass never wins and changes nothing.';
  } else {
    value = `${truncate(String(action.submitted), 12)} — INVALID`;
    detail = `Rejected: ${invalidReasonText(action.invalidReason)}. An invalid numeric bid is treated as no bid.`;
  }
  return `<div class="evidence-row ${side} ${kind}${won ? ' is-winner' : ''}">
    <div class="evidence-side">
      <div class="evidence-bot"><i class="swatch ${side}"></i><b>${esc(bot.name)}</b><span class="seat-mini">SEAT ${event.seats[side]}${event.seats[side] === 1 ? ' · PRIORITY' : ''}</span></div>
      <div class="evidence-action">${esc(value)}</div>
    </div>
    <div class="evidence-detail">${esc(detail)} ${won ? `<b class="win-note">WINNER: +${event.outcome.profitCredited[side]} profit, −${event.size} capacity.</b>` : ''}</div>
  </div>`;
}

function replayExplanation(focus, duel) {
  const A = focus.actions.a;
  const B = focus.actions.b;
  const w = focus.outcome.winner;
  const nameA = duel.bots.a.name;
  const nameB = duel.bots.b.name;
  let rule;
  if (w === null) {
    if (A.pass && B.pass) rule = 'Both bots passed, so no valid bid was on the table. No winner is declared; neither capacity nor profit changes.';
    else if (!A.valid && !B.valid) rule = `Neither bid was valid (${nameA}: ${invalidReasonText(A.invalidReason) || 'pass'}; ${nameB}: ${invalidReasonText(B.invalidReason) || 'pass'}). No winner is declared and nothing is charged.`;
    else rule = 'No valid bid was on the table; nothing is charged.';
  } else if (focus.outcome.reason === 'tie_seat_priority') {
    const winnerName = w === 'a' ? nameA : nameB;
    rule = `Both bids were valid and equal at ${focus.outcome.winningBid}. Seat 1 (${winnerName}) holds priority for this leg, so the exact tie is awarded to ${winnerName}.`;
  } else if (focus.outcome.reason === 'lower_bid') {
    rule = `Both bids were valid. ${nameA} bid ${A.bid} and ${nameB} bid ${B.bid}; the lower valid bid of ${focus.outcome.winningBid} wins, so ${w === 'a' ? nameA : nameB} takes the order.`;
  } else {
    const loser = otherSide(w);
    const loserName = loser === 'a' ? nameA : nameB;
    const loserAction = focus.actions[loser];
    const why = loserAction.pass ? 'passed (no bid)' : `was not valid (${invalidReasonText(loserAction.invalidReason)})`;
    rule = `${loserName} ${why}, so ${w === 'a' ? nameA : nameB}'s valid bid of ${focus.outcome.winningBid} is the only valid bid and wins.`;
  }
  return `${summarizeEvent(focus, duel)} ${rule}`;
}

function renderReplay() {
  const { duel, hash, imported } = replayDuelInfo();
  const ctx = state.replay;
  const info = stateAtStep(duel, ctx.step);
  const focus = info.focusEvent;
  const finished = info.finished;
  const seed = duel.seed;
  const ctxNotice = [ctx.notice, imported ? ctx.importMessage || 'Imported log loaded into Replay.' : ''].filter(Boolean).join(' ');
  const focusSeatText = `LEG ${focus.leg} · ORDER ${pad2(focus.orderIndex)} OF 30 · EVENT ${focus.eventIndex + 1} / 60`;
  const settledLabel = finished ? `60 / 60 settled · final call` : `${ctx.step} / 60 settled · call #${ctx.step + 1}` + ` on the stand`;
  const aScore = info.totalScores.a;
  const bScore = info.totalScores.b;

  const callSheetRows = duel.events.map((event) => {
    const focused = event.eventIndex === focus.eventIndex;
    const w = event.outcome.winner;
    const winName = w === null ? 'no sale' : esc(w === 'a' ? duel.bots.a.name : duel.bots.b.name);
    const tag = event.actions.a.valid || event.actions.b.valid
      ? `${event.actions.a.valid ? event.actions.a.bid : '–'} / ${event.actions.b.valid ? event.actions.b.bid : '–'}`
      : 'no valid bid';
    return `<button type="button" class="sheet-row${focused ? ' is-focus' : ''}" data-action="replay-goto" data-step="${event.eventIndex}" title="Focus this call (${event.eventIndex} events settled)">
      <span class="mono sheet-order">L${event.leg}·${pad2(event.orderIndex)}</span>
      <span class="mono sheet-bids">${esc(tag)}</span>
      <span class="sheet-win ${w || 'none'}">${winName}</span>
      <span class="mono sheet-step">${pad2(event.eventIndex)}</span>
    </button>`;
  }).join('');

  screenEl.innerHTML = `
    ${screenHead('02 — AUDIT ROOM / ORDER FORENSICS', 'Replay', `
      ${headFact('SEED', `<strong id="replay-seed-fact">${esc(seed)}</strong>`)}
      ${headFact('DUEL LOG HASH', `<strong class="mono hash-short" id="replay-hash" title="${hash}">${shortHash(hash)}</strong>`, 'hash')}
      ${headFact('STEP', `<strong id="replay-step-fact">${ctx.step}<small> / ${MAX_STEP}</small></strong>`)}
    `)}
    ${noticeHtml(ctxNotice)}
    <div class="control-strip">
      <label class="field seed-field"><span>SEED</span><input id="replay-seed" type="text" value="${esc(ctx.seed)}" maxlength="24" spellcheck="false" autocomplete="off" aria-label="Replay seed"></label>
      <label class="field"><span>BOT A · SEAT 1 IN LEG 1</span><select id="replay-a" aria-label="Replay Bot A">${botOptions(ctx.aId)}</select></label>
      <label class="field"><span>BOT B · SEAT 1 IN LEG 2</span><select id="replay-b" aria-label="Replay Bot B">${botOptions(ctx.bId)}</select></label>
      <button type="button" class="btn primary" id="replay-load" data-action="replay-load">LOAD DUEL</button>
      <span class="control-spacer"></span>
      ${transportHtml('replay', ctx, true)}
      <div class="step-readout"><span>STEP</span><b id="replay-step">${ctx.step}</b><em>/ ${MAX_STEP}</em></div>
    </div>
    <div class="timeline-row">
      <span class="timeline-end">0</span>
      <input type="range" id="replay-slider" class="timeline-slider" min="0" max="${MAX_STEP}" step="1" value="${ctx.step}" aria-label="Replay step from 0 to 60">
      <span class="timeline-mark">30</span>
      <span class="timeline-end">60</span>
    </div>
    <div class="replay-grid">
      <section class="panel evidence-panel">
        <div class="panel-head">
          <div><h3>ORDER FORENSICS</h3><p>${focusSeatText} · ${settledLabel}</p></div>
          <span class="count-pill">${finished ? 'DUEL COMPLETE' : info.step === 0 ? 'BEFORE THE FIRST CALL' : 'STEP ' + info.step}</span>
        </div>
        ${finished ? `<div class="complete-strip">◆ DUEL COMPLETE — ${duel.winner.draw ? 'DRAW' : `${esc(duel.winner.botKey === 'a' ? duel.bots.a.name : duel.bots.b.name).toUpperCase()} WINS ${Math.max(duel.totals.a, duel.totals.b)}–${Math.min(duel.totals.a, duel.totals.b)}`} ◆</div>` : ''}
        <div class="order-summary-row">
          <div class="order-token"><span>ORDER</span><b>#${pad2(focus.orderIndex)}</b><em>LEG ${focus.leg}</em></div>
          <div class="mini-stat"><span>SIZE</span><b>${focus.size}</b></div>
          <div class="mini-stat"><span>CEILING</span><b>${focus.ceiling}</b></div>
          <div class="mini-stat"><span>COST</span><b>${focus.cost}</b></div>
          <div class="mini-stat"><span>MIN BID</span><b>${focus.minBid}</b></div>
          <div class="mini-stat wide"><span>PRIORITY SEAT</span><b>SEAT 1 · ${esc(botNameById(duel, focus.priorityBotId))}</b></div>
        </div>
        <div class="evidence-list">
          ${actionEvidence('a', focus, duel)}
          ${actionEvidence('b', focus, duel)}
        </div>
        <div class="explain-box">
          <div class="explain-label">WHY THIS ORDER WENT THIS WAY</div>
          <p id="replay-explanation">${esc(replayExplanation(focus, duel))}</p>
        </div>
        <div class="delta-row">
          <div><span>CAPACITY BEFORE</span><b class="mono"><i class="swatch a"></i>${focus.capacityBefore.a} <i class="swatch b"></i>${focus.capacityBefore.b}</b></div>
          <div><span>CAPACITY AFTER</span><b class="mono"><i class="swatch a"></i>${focus.capacityAfter.a} <i class="swatch b"></i>${focus.capacityAfter.b}</b></div>
          <div><span>PROFIT BOOKED</span><b class="mono"><i class="swatch a"></i>+${focus.outcome.profitCredited.a} <i class="swatch b"></i>+${focus.outcome.profitCredited.b}</b></div>
          <div><span>DUEL TOTALS AFTER</span><b class="mono"><i class="swatch a"></i>${focus.totalAfter.a} <i class="swatch b"></i>${focus.totalAfter.b}</b></div>
        </div>
        <div class="full-hash-row"><span>FULL LOG HASH</span><code id="replay-full-hash">${hash}</code></div>
        <div class="replay-verified"><span class="verified-dot"></span><span>DETERMINISTIC REPLAY · same seed, pair and step reproduce this log hash byte for byte.</span></div>
      </section>
      <aside class="replay-side">
        <div class="scoreboard-strip">
          <div class="score-chip a"><span class="score-bot"><i class="swatch a"></i>${esc(duel.bots.a.name)}</span><b id="replay-score-a">${aScore}</b><small>PTS · CAP ${info.capacity.a}</small></div>
          <div class="score-mid">SCORE<br>AFTER STEP ${info.step}</div>
          <div class="score-chip b"><span class="score-bot"><i class="swatch b"></i>${esc(duel.bots.b.name)}</span><b id="replay-score-b">${bScore}</b><small>PTS · CAP ${info.capacity.b}</small></div>
        </div>
        <section class="panel sheet-panel">
          <div class="panel-head"><div><h3>60-CALL SHEET</h3><p>Click any call to put it on the stand. The number is how many calls are settled.</p></div><span class="count-pill">${focus.eventIndex + 1} / 60</span></div>
          <div class="sheet-scroll" id="replay-sheet">
            <div class="sheet-head"><span>ORDER</span><span>A / B BIDS</span><span>WINNER</span><span>STEP</span></div>
            ${callSheetRows}
          </div>
        </section>
      </aside>
    </div>
  `;
  const focusedRow = $('.sheet-row.is-focus');
  if (focusedRow) focusedRow.scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------- screen: Leaderboard

function renderLeaderboard() {
  const league = ensureLeague();
  const table = league.table;
  const top = table[0];
  const second = table[1];
  const tiedTop = second && second.points === top.points;
  const totalDraws = league.matches.filter((m) => m.draw).length;
  const rosterIndex = Object.fromEntries(league.bots.map((bot, i) => [bot.id, i]));
  const shortCode = (id) => ({ sprint: 'SPR', marge: 'MRG', taktik: 'TKT', 'zufall-fix': 'ZUF', 'taktik-v2': 'TK2' })[id] || id.slice(0, 3).toUpperCase();

  const headNote = tiedTop
    ? `${top.name} and ${second.name} finish level on ${top.points} points. ${top.name} takes rank 1 on average margin (${fmtSigned(Number(fmtDecimal(top.avgMargin)))} vs ${fmtSigned(Number(fmtDecimal(second.avgMargin)))}).`
    : `${top.name} clears the field by ${top.points - second.points} point${top.points - second.points === 1 ? '' : 's'}.`;

  const rows = table.map((row) => `<tr class="rank-${row.rank}${row.rank === 1 ? ' is-top' : ''}">
    <td class="rank-cell"><span class="rank-num">${pad2(row.rank)}</span></td>
    <td><div class="bot-cell"><i class="swatch ${row.rank % 2 === 1 ? 'a' : 'b'}"></i><div><b>${esc(row.name)}</b><small>${esc(row.role)}</small></div></div></td>
    <td class="num">${row.played}</td>
    <td class="num win-cell">${row.wins}</td>
    <td class="num">${row.draws}</td>
    <td class="num">${row.losses}</td>
    <td class="num pts-cell"><b>${row.points}</b></td>
    <td class="num">${fmtDecimal(row.avgScore)}</td>
    <td class="num">${fmtSigned(Number(fmtDecimal(row.avgMargin)))}</td>
  </tr>`).join('');

  const matrixHeader = table.map((row) => `<th title="${esc(row.name)}">${shortCode(row.id)}</th>`).join('');
  const matrixRows = table.map((row) => {
    const cells = table.map((col) => {
      if (col.id === row.id) return '<td class="matrix-cell diag">—</td>';
      const cell = league.matrix[rosterIndex[row.id]][rosterIndex[col.id]];
      const label = cell.kind === 'win' ? 'W' : cell.kind === 'loss' ? 'L' : 'D';
      return `<td class="matrix-cell ${cell.kind}" title="${esc(row.name)} ${label} vs ${esc(col.name)} by ${fmtSigned(cell.margin)}"><b>${label}</b><small>${fmtSigned(cell.margin)}</small></td>`;
    }).join('');
    return `<tr><th class="matrix-row-head"><i class="swatch ${row.rank % 2 === 1 ? 'a' : 'b'}"></i>${esc(row.name)}</th>${cells}</tr>`;
  }).join('');

  const fixtures = league.matches.map((m) => `<div class="fixture-chip${m.draw ? ' draw' : ''}">
    <span class="fixture-pair"><b class="${m.winnerBotId === m.aId ? 'winner' : ''}">${esc(m.aName)}</b> <em>${m.scoreA}</em><span class="fixture-dash">—</span><em>${m.scoreB}</em> <b class="${m.winnerBotId === m.bId ? 'winner' : ''}">${esc(m.bName)}</b></span>
    <span class="fixture-result">${m.draw ? 'DRAW' : `${esc(m.winnerBotId === m.aId ? m.aName : m.bName)} +${Math.abs(m.margin)}`}</span>
  </div>`).join('');

  screenEl.innerHTML = `
    ${screenHead('03 — SEASON TABLE / ALL-FIVE ROUND ROBIN', 'Leaderboard', `
      ${headFact('LEAGUE SEED', `<strong>${esc(league.seed)}</strong>`)}
      ${headFact('FIXTURES', `<strong>${league.matchCount}<small> duels</small></strong>`)}
      ${headFact('ORDER CALLS', `<strong>${league.matchCount * TOTAL_EVENTS}<small> simulated</small></strong>`)}
    `)}
    <section class="headline-strip">
      <div class="headline-rank"><span>RANK 01</span><b>${esc(top.name).toUpperCase()}</b></div>
      <div class="headline-copy">
        <h2>${esc(top.name)} tops the table${tiedTop ? ' on tie-break' : ''}</h2>
        <p>${esc(headNote)} ${top.wins}W · ${top.draws}D · ${top.losses}L over four double-seat duels.</p>
      </div>
      <div class="headline-stats">
        <div><span>TOP POINTS</span><b>${top.points}</b></div>
        <div><span>DRAWN DUELS</span><b>${totalDraws}</b></div>
        <div><span>AVG MARGIN</span><b>${fmtSigned(Number(fmtDecimal(top.avgMargin)))}</b></div>
      </div>
    </section>
    <div class="leader-grid">
      <section class="panel leader-table-panel">
        <div class="panel-head"><div><h3>STANDINGS</h3><p>3 points per duel win, 1 per draw, 0 per loss. Each pair meets once in a double-seat duel.</p></div><span class="count-pill">5 BOTS · 10 DUELS</span></div>
        <table class="data-table standings-table" id="standings-table">
          <thead><tr><th>#</th><th>BOT</th><th class="num">P</th><th class="num">W</th><th class="num">D</th><th class="num">L</th><th class="num">PTS</th><th class="num">AVG PROFIT</th><th class="num">AVG MARGIN</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p class="table-note"><b>Avg profit</b> is average duel profit (both legs combined; 24 capacity resets each leg). <b>Avg margin</b> is average (own score − opponent score). Ties are ordered by points, wins, average margin, average profit, then bot ID.</p>
      </section>
      <aside class="panel matrix-panel">
        <div class="panel-head"><div><h3>HEAD-TO-HEAD</h3><p>Row bot's result and score margin against each column bot.</p></div><span class="count-pill">W / D / L</span></div>
        <table class="matrix-table" aria-label="Head-to-head matrix">
          <thead><tr><th></th>${matrixHeader}</tr></thead>
          <tbody>${matrixRows}</tbody>
        </table>
        <div class="matrix-legend"><span><i class="legend-dot win"></i>W win</span><span><i class="legend-dot draw"></i>D draw</span><span><i class="legend-dot loss"></i>L loss</span><span>margin = row − column</span></div>
      </aside>
    </div>
    <section class="fixture-strip">
      <div class="fixture-title"><span>MATCH LOG</span><small>seed ${esc(league.seed)} · every duel = 30 orders × 2 legs with seats swapped</small></div>
      <div class="fixture-grid">${fixtures}</div>
    </section>
  `;
}

// ---------------------------------------------------------------- screen: Versions

function versionTallyCard(kind, label, title, tally) {
  return `<section class="summary-card ${kind}">
    <div class="summary-top"><span class="summary-label">${label}</span><span class="summary-id">${esc(title)}</span></div>
    <div class="summary-main"><span class="summary-points" id="versions-${kind}-points">${tally.points}</span><span class="summary-unit">PTS</span></div>
    <div class="summary-record"><span>W ${tally.wins}</span><span>D ${tally.draws}</span><span>L ${tally.losses}</span><span class="record-total">${tally.wins + tally.draws + tally.losses} duels</span></div>
    <div class="summary-meta">Duel profit <b>${tally.totalProfit}</b> · Avg margin <b>${fmtSigned(Number(fmtDecimal(tally.avgMargin)))}</b></div>
  </section>`;
}

function renderVersions() {
  const vc = versionResultInfo();
  const ctx = state.versions;
  const material = vc.changedOrders.filter((c) => c.material).length;
  const totalCalls = vc.fixtureCount * TOTAL_EVENTS;
  const opponentChecks = BOTS.filter((bot) => bot.id !== V1_ID && bot.id !== V2_ID).map((bot) => `<label class="check-chip"><input type="checkbox" name="version-opponent" value="${bot.id}"${ctx.opponents.includes(bot.id) ? ' checked' : ''}><span>${esc(bot.name)}</span></label>`).join('');

  const delta = vc.delta;
  const deltaClass = delta.points > 0 ? 'positive' : delta.points < 0 ? 'negative' : 'even';
  const deltaCard = `<section class="summary-card delta ${deltaClass}">
    <div class="summary-top"><span class="summary-label">DELTA · V2 − V1</span><span class="summary-id">SAME SAMPLE</span></div>
    <div class="summary-main"><span class="summary-points" id="versions-delta-points">${fmtSigned(delta.points)}</span><span class="summary-unit">PTS</span></div>
    <div class="summary-record"><span>W ${fmtSigned(delta.wins)}</span><span>D ${fmtSigned(delta.draws)}</span><span>L ${fmtSigned(delta.losses)}</span><span class="record-total">${vc.duelCount} duels</span></div>
    <div class="summary-meta">Duel profit <b>${fmtSigned(delta.totalProfit)}</b> · Avg margin <b>${fmtSigned(Number(fmtDecimal(delta.avgMargin)))}</b></div>
  </section>`;

  const changeRows = vc.changedOrders.map((c) => {
    const oldWinner = c.old.winner === null ? 'no sale' : c.old.winner === 'a' ? vc.v1.name : c.opponentName;
    const newWinner = c.new.winner === null ? 'no sale' : c.new.winner === 'a' ? vc.v2.name : c.opponentName;
    const swingAClass = c.profitSwingA > 0 ? 'pos' : c.profitSwingA < 0 ? 'neg' : '';
    const swingBClass = c.profitSwingB > 0 ? 'pos' : c.profitSwingB < 0 ? 'neg' : '';
    return `<div class="change-row${c.material ? ' material' : ''}">
      <div class="change-id">
        <span class="seed-badge">SEED ${esc(c.seed)}</span>
        <span class="fixture-tag">vs ${esc(c.opponentName)}</span>
        <span class="order-tag">LEG ${c.leg} · ORDER ${pad2(c.orderIndex)} · SIZE ${c.size} / CEIL ${c.ceiling}</span>
      </div>
      <div class="change-bids">
        <div class="bid-line"><span class="v-tag v1">V1</span><b class="a">${esc(c.oldText.a)}</b><em>vs</em><b class="b">${esc(c.oldText.b)}</b><span class="arrow">→</span><span class="winner-tag">${esc(oldWinner)}</span></div>
        <div class="bid-line"><span class="v-tag v2">V2</span><b class="a">${esc(c.newText.a)}</b><em>vs</em><b class="b">${esc(c.newText.b)}</b><span class="arrow">→</span><span class="winner-tag">${esc(newWinner)}</span></div>
      </div>
      <div class="change-effect">
        <span class="swing ${swingAClass}">${esc(vc.v2.name)} ${fmtSigned(c.profitSwingA)}</span>
        <span class="swing ${swingBClass}">${esc(c.opponentName)} ${fmtSigned(c.profitSwingB)}</span>
      </div>
      <div class="change-reason"><span class="reason-mark">Δ</span>${esc(c.reason)}</div>
    </div>`;
  }).join('');

  const fixtureRows = vc.fixtures.map((f) => {
    const changedResult = f.v1.outcome !== f.v2.outcome;
    const label = (r) => `${r.outcome === 'win' ? 'W' : r.outcome === 'draw' ? 'D' : 'L'} ${r.score}–${r.opponentScore}`;
    return `<div class="fixture-row${changedResult ? ' changed' : ''}">
      <span class="fx-seed">SEED ${esc(f.seed)}</span>
      <span class="fx-opp">vs ${esc(f.opponentName)}</span>
      <span class="fx-result v1 ${f.v1.outcome}">V1 ${label(f.v1)}</span>
      <span class="fx-arrow">→</span>
      <span class="fx-result v2 ${f.v2.outcome}">V2 ${label(f.v2)}</span>
    </div>`;
  }).join('');

  screenEl.innerHTML = `
    ${screenHead('04 — ITERATION LAB / TAKTIK V1 VS V2', 'Version comparison', `
      ${headFact('SAMPLE', `<strong>${vc.seeds.length}<small> seeds × ${vc.opponents.length} opponents</small></strong>`)}
      ${headFact('FIXTURES', `<strong id="versions-fixture-count">${vc.fixtureCount}<small> paired · ${vc.duelCount} duels</small></strong>`)}
      ${headFact('CHANGED CALLS', `<strong class="accent" id="versions-changed-count">${vc.changedCount}<small> / ${totalCalls}</small></strong>`)}
    `)}
    ${noticeHtml(ctx.notice)}
    <div class="control-strip versions-controls">
      <label class="field seeds-field"><span>SEEDS · COMMA SEPARATED</span><input id="versions-seeds" type="text" value="${esc(ctx.seedsInput)}" maxlength="160" spellcheck="false" autocomplete="off" aria-label="Version comparison seeds"></label>
      <div class="field checks-field"><span>OPPONENTS · SAME SET FOR BOTH VERSIONS</span><div class="check-row">${opponentChecks}</div></div>
      <button type="button" class="btn primary" id="versions-run" data-action="versions-run">RERUN COMPARISON</button>
      <button type="button" class="btn" id="versions-reset" data-action="versions-reset">DEFAULTS</button>
    </div>
    <div class="summary-grid">
      ${versionTallyCard('v1', 'BASELINE', vc.v1.name, vc.v1)}
      ${versionTallyCard('v2', 'REVISION', vc.v2.name, vc.v2)}
      ${deltaCard}
    </div>
    <div class="versions-grid">
      <section class="panel changes-panel">
        <div class="panel-head"><div><h3>ORDERS WHOSE OUTCOME CHANGED</h3><p>${material} outcome-changing call${material === 1 ? '' : 's'} (winner or credited profit) and ${vc.changedCount - material} bid-only difference${vc.changedCount - material === 1 ? '' : 's'} across the paired logs. Outcome changes are listed first.</p></div><span class="count-pill">${vc.changedCount} CHANGES</span></div>
        <div class="changes-scroll" id="versions-changes">
          ${changeRows || `<div class="empty-state"><b>NO CHANGED CALLS IN THIS SAMPLE</b><span>Both versions produced identical bids, winners and profit in every paired call. Add another seed or opponent to widen the sample.</span></div>`}
        </div>
      </section>
      <aside class="panel fixtures-panel">
        <div class="panel-head"><div><h3>PAIRED FIXTURES</h3><p>Same seed, same opponent, both versions. Changed results are flagged.</p></div><span class="count-pill">V2 ${vc.v2.wins}W–${vc.v2.draws}D–${vc.v2.losses}L</span></div>
        <div class="fixtures-scroll" id="versions-fixtures">${fixtureRows}</div>
      </aside>
    </div>
  `;
}

// ---------------------------------------------------------------- screen: Developer

function renderDeveloper() {
  const ctx = state.dev;
  const { duel, hash, text } = ensureDevExport();
  const short = shortHash(hash);
  const bytesKb = (new Blob([text]).size / 1024).toFixed(1);
  const importResultClass = ctx.importOk === true ? 'success' : ctx.importOk === false ? 'error' : '';
  const importResultText = ctx.importMessage || 'Paste a Botarena duel log and import it into Replay. Invalid or tampered input is rejected with a reason.';

  screenEl.innerHTML = `
    ${screenHead('05 — BUILDER\'S DESK / CONTRACT & LOGS', 'Developer', `
      ${headFact('DEFAULT EXPORT', `<strong>${esc(duel.seed)}<small> · ${esc(duel.bots.a.name)} vs ${esc(duel.bots.b.name)}</small></strong>`)}
      ${headFact('DUEL LOG HASH', `<strong class="mono hash-short" id="dev-export-hash-short">${short}</strong>`, 'hash')}
      ${headFact('FORMAT', `<strong>JSON<small> · canonical SHA-256</small></strong>`)}
    `)}
    <div class="dev-docs">
      <section class="panel doc-card">
        <div class="panel-head"><div><h3>BOT CONTRACT</h3><p>A bot is a pure function from visible state to an integer bid or pass.</p></div><span class="count-pill">state → bid | pass</span></div>
        <div class="doc-body">
          <p><code>run(state)</code> returns an <b>integer bid</b> or <code>'pass'</code> / <code>null</code>. A valid bid is an integer with <code>bid &gt; 3 × size</code>, <code>bid ≤ ceiling</code> and <code>capacity ≥ size</code>. Lowest valid bid wins; exact ties go to seat 1 for that leg.</p>
          <pre class="code-block"><code>${esc(botExamples.minimum)}</code></pre>
        </div>
      </section>
      <section class="panel doc-card">
        <div class="panel-head"><div><h3>VISIBLE STATE &amp; DETERMINISM</h3><p>No opponent's current bid, no clock, no Math.random().</p></div><span class="count-pill">pure</span></div>
        <div class="doc-body">
          <p class="state-line"><code>seed, botId, botName, leg, seat, orderIndex, ordersRemaining, size, ceiling, cost, minBid, capacity, initialCapacity, opponentCapacity, profit, opponentProfit, totalProfit, opponentTotalProfit, history, rngSeed</code></p>
          <p><b>history</b> lists completed calls in this leg: size, ceiling, my/opponent submitted action, valid flag, valid bid and winner. <b>rngSeed</b> is a 32-bit seed derived from duel seed + bot ID + leg + orderIndex; Zufall-fix feeds it to mulberry32. No built-in calls <code>Math.random()</code> or reads the clock.</p>
          <p>Add a bot in <code>game/src/bots.js</code>: export an object <code>{ id, name, run(state) }</code>, then add it to <code>BOTS</code>. The roster drives Arena, League, Versions and Developer automatically. A log hash is SHA-256 of <code>canonicalJson(log)</code> (keys sorted, no whitespace, finite numbers only), so same seed + same bots always yields the same 64-hex hash across reload, Arena, Replay and export.</p>
        </div>
      </section>
    </div>
    <div class="dev-io">
      <section class="panel io-panel export-panel">
        <div class="panel-head"><div><h3>EXPORT FULL DUEL LOG</h3><p>Complete 60-event JSON for the pair below. Rebuild it from the engine at any time.</p></div><span class="count-pill">${bytesKb} KB</span></div>
        <div class="io-controls">
          <label class="field seed-field small"><span>SEED</span><input id="dev-seed" type="text" value="${esc(ctx.seed)}" maxlength="24" spellcheck="false" autocomplete="off" aria-label="Export seed"></label>
          <label class="field"><span>BOT A</span><select id="dev-a" aria-label="Export Bot A">${botOptions(ctx.aId)}</select></label>
          <label class="field"><span>BOT B</span><select id="dev-b" aria-label="Export Bot B">${botOptions(ctx.bId)}</select></label>
          <button type="button" class="btn" id="dev-build" data-action="dev-build">REBUILD</button>
        </div>
        <textarea id="dev-export-log" class="code-area export-area" readonly spellcheck="false" aria-label="Exported duel log JSON">${esc(text)}</textarea>
        <div class="io-footer">
          <span class="io-hash">HASH <code id="dev-export-hash">${hash}</code></span>
          <span class="io-actions">
            <button type="button" class="btn small" id="dev-download" data-action="dev-download">DOWNLOAD .JSON</button>
            <button type="button" class="btn small" id="dev-copy" data-action="dev-copy">COPY</button>
          </span>
        </div>
        ${ctx.copyMessage ? `<div class="io-status ${ctx.copyOk ? 'success' : 'error'}" id="dev-copy-status">${esc(ctx.copyMessage)}</div>` : ''}
      </section>
      <section class="panel io-panel import-panel">
        <div class="panel-head"><div><h3>IMPORT FULL DUEL LOG</h3><p>Parse, validate shape, then re-simulate built-in pairs to verify determinism before loading Replay.</p></div><span class="count-pill">→ REPLAY</span></div>
        <textarea id="dev-import-log" class="code-area import-area" spellcheck="false" placeholder="Paste the full JSON log here (for example, copy the export on the left, or paste an Arena log)…" aria-label="Import duel log JSON">${esc(ctx.importDraft)}</textarea>
        <div class="io-footer">
          <span class="io-note">No code is executed. <code>__proto__</code>-style keys and tampered totals are rejected.</span>
          <button type="button" class="btn primary" id="dev-import" data-action="dev-import">IMPORT TO REPLAY</button>
        </div>
        <div class="io-result ${importResultClass}" id="dev-import-result" role="status">${esc(importResultText)}</div>
      </section>
    </div>
  `;
  const exportArea = $('#dev-export-log');
  if (exportArea) exportArea.scrollTop = 0;
  const importArea = $('#dev-import-log');
  if (importArea) importArea.scrollTop = importArea.scrollHeight;
}

// ---------------------------------------------------------------- render shell

function renderNav() {
  $$('.tab').forEach((tab) => {
    const active = tab.dataset.route === state.route;
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  const status = $('#global-status');
  if (status) {
    let text = 'READY';
    if (state.route === 'arena') text = state.arena.playing ? 'ARENA · PLAYING' : `ARENA · STEP ${state.arena.step}/${MAX_STEP}`;
    else if (state.route === 'replay') text = state.replay.playing ? 'REPLAY · PLAYING' : `REPLAY · STEP ${state.replay.step}/${MAX_STEP}`;
    else if (state.route === 'leaderboard') text = 'LEAGUE · 10 DUELS';
    else if (state.route === 'versions') text = 'VERSIONS · PAIRED SAMPLE';
    else if (state.route === 'developer') text = 'DEVELOPER · LOG I/O';
    status.textContent = text;
  }
  const footer = $('#footer-meta');
  if (footer) footer.textContent = 'OFFLINE · NO WALLET · NO NETWORK';
}

function render() {
  if (!screenEl) return;
  if (state.route === 'arena') renderArena();
  else if (state.route === 'replay') renderReplay();
  else if (state.route === 'leaderboard') renderLeaderboard();
  else if (state.route === 'versions') renderVersions();
  else if (state.route === 'developer') renderDeveloper();
  renderNav();
}

// ---------------------------------------------------------------- events

async function copyExportText() {
  const text = cache.devText || '';
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      state.dev.copyOk = true;
      state.dev.copyMessage = `Copied ${text.length.toLocaleString('en-US')} characters of the duel log to the clipboard.`;
      return;
    }
    throw new Error('clipboard API unavailable');
  } catch (error) {
    const area = $('#dev-export-log');
    if (area) {
      area.focus();
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      state.dev.copyOk = ok;
      state.dev.copyMessage = ok ? 'Copied the duel log using the browser selection fallback.' : 'Clipboard is blocked here — select the JSON in the export box and copy it manually.';
    } else {
      state.dev.copyOk = false;
      state.dev.copyMessage = 'Clipboard is blocked here — select the JSON in the export box and copy it manually.';
    }
  }
}

function downloadExportText() {
  const text = cache.devText || '';
  const { duel } = ensureDevExport();
  const safe = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, '_');
  const filename = `botarena-${safe(duel.seed)}-${safe(duel.bots.a.id)}-vs-${safe(duel.bots.b.id)}.json`;
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  state.dev.copyOk = true;
  state.dev.copyMessage = `Download prepared: ${filename} (${text.length.toLocaleString('en-US')} characters).`;
  render();
}

function importDraft() {
  const result = verifyImportedLog(state.dev.importDraft || '', BOTS);
  if (!result.ok) {
    state.dev.importOk = false;
    const detail = result.errors && result.errors.length ? ` ${result.errors.slice(0, 3).join(' · ')}` : '';
    state.dev.importMessage = `${result.message}${detail}`;
    render();
    return;
  }
  stopPlayback();
  const log = result.log;
  state.replay.seed = log.seed;
  state.replay.aId = log.bots.a.id;
  state.replay.bId = log.bots.b.id;
  state.replay.step = MAX_STEP;
  state.replay.playing = false;
  state.replay.importedLog = log;
  state.replay.importVerified = result.engineVerified;
  state.replay.importMessage = result.message;
  state.replay.notice = '';
  state.dev.importOk = true;
  state.dev.importMessage = result.message;
  state.route = 'replay';
  setHashSilently(buildRouteHash('replay'));
  render();
}

function handleClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target || !screenEl.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'arena-run') { event.preventDefault(); applyArenaControls(); return; }
  if (action === 'arena-reset') { event.preventDefault(); stopPlayback(); state.arena.step = 0; state.arena.notice = ''; setHashSilently(buildRouteHash('arena')); render(); return; }
  if (action === 'arena-play') { event.preventDefault(); togglePlayback('arena'); return; }
  if (action === 'arena-back') { event.preventDefault(); setStep('arena', state.arena.step - 1); return; }
  if (action === 'arena-next') { event.preventDefault(); setStep('arena', state.arena.step + 1); return; }
  if (action === 'arena-end') { event.preventDefault(); setStep('arena', MAX_STEP); return; }
  if (action === 'arena-restart') {
    event.preventDefault(); stopPlayback(); state.arena.step = 0; state.arena.notice = ''; setHashSilently(buildRouteHash('arena')); render(); startPlayback('arena'); return;
  }
  if (action === 'replay-load') { event.preventDefault(); loadReplayControls(); return; }
  if (action === 'replay-play') { event.preventDefault(); togglePlayback('replay'); return; }
  if (action === 'replay-back') { event.preventDefault(); setStep('replay', state.replay.step - 1); return; }
  if (action === 'replay-next') { event.preventDefault(); setStep('replay', state.replay.step + 1); return; }
  if (action === 'replay-end') { event.preventDefault(); setStep('replay', MAX_STEP); return; }
  if (action === 'replay-goto') { event.preventDefault(); const step = Number(target.dataset.step); setStep('replay', Number.isFinite(step) ? step : 0); return; }
  if (action === 'versions-run') { event.preventDefault(); applyVersionsControls(); return; }
  if (action === 'versions-reset') {
    event.preventDefault(); stopPlayback();
    state.versions.seeds = [...DEFAULT_VERSION_SEEDS];
    state.versions.opponents = [...DEFAULT_VERSION_OPPONENTS];
    state.versions.seedsInput = DEFAULT_VERSION_SEEDS.join(', ');
    state.versions.notice = '';
    setHashSilently(buildRouteHash('versions'));
    render();
    return;
  }
  if (action === 'dev-build') {
    event.preventDefault(); stopPlayback();
    const notices = [];
    const seed = validatedSeedInput($('#dev-seed') ? $('#dev-seed').value : state.dev.seed, notices, 'seed');
    let aId = validatedBotInput($('#dev-a') ? $('#dev-a').value : state.dev.aId, DEFAULT_ARENA.aId, 'Bot A', notices);
    let bId = validatedBotInput($('#dev-b') ? $('#dev-b').value : state.dev.bId, DEFAULT_ARENA.bId, 'Bot B', notices);
    [aId, bId] = distinctPair(aId, bId, notices);
    state.dev.seed = seed; state.dev.aId = aId; state.dev.bId = bId;
    state.dev.copyMessage = notices.length ? notices.join(' ') : 'Rebuilt export log from the engine.';
    state.dev.copyOk = true;
    render();
    return;
  }
  if (action === 'dev-download') { event.preventDefault(); downloadExportText(); return; }
  if (action === 'dev-copy') { event.preventDefault(); copyExportText().then(() => render()); return; }
  if (action === 'dev-import') { event.preventDefault(); importDraft(); return; }
}

function handleChange(event) {
  const target = event.target;
  if (!target || !target.id) return;
  const id = target.id;
  if (id === 'arena-seed' || id === 'arena-a' || id === 'arena-b') { applyArenaControls({ fromChange: true }); return; }
  if (id === 'replay-seed' || id === 'replay-a' || id === 'replay-b') { loadReplayControls(); return; }
  if (id === 'replay-slider') { setStep('replay', Number(target.value)); return; }
  if (id === 'dev-seed' || id === 'dev-a' || id === 'dev-b') {
    const notices = [];
    const seed = validatedSeedInput(id === 'dev-seed' ? target.value : state.dev.seed, notices, 'seed');
    let aId = validatedBotInput(id === 'dev-a' ? target.value : state.dev.aId, DEFAULT_ARENA.aId, 'Bot A', notices);
    let bId = validatedBotInput(id === 'dev-b' ? target.value : state.dev.bId, DEFAULT_ARENA.bId, 'Bot B', notices);
    [aId, bId] = distinctPair(aId, bId, notices);
    state.dev.seed = seed; state.dev.aId = aId; state.dev.bId = bId;
    state.dev.copyMessage = notices.length ? notices.join(' ') : '';
    state.dev.copyOk = notices.length === 0;
    render();
    return;
  }
}

function handleInput(event) {
  const target = event.target;
  if (!target || !target.id) return;
  if (target.id === 'dev-import-log') state.dev.importDraft = target.value;
  if (target.id === 'versions-seeds') state.versions.seedsInput = target.value;
}

function handleKeydown(event) {
  if (event.key !== 'Enter') return;
  const id = event.target && event.target.id;
  if (id === 'arena-seed') { event.preventDefault(); applyArenaControls(); }
  if (id === 'replay-seed') { event.preventDefault(); loadReplayControls(); }
  if (id === 'versions-seeds') { event.preventDefault(); applyVersionsControls(); }
  if (id === 'dev-seed') { event.preventDefault(); const btn = $('#dev-build'); if (btn) btn.click(); }
}

// ---------------------------------------------------------------- debug bridge for tests

function exposeDebug() {
  window.__botarena = {
    version: '1.0',
    getState() {
      const league = state.league;
      const versions = cache.versionsResult;
      return {
        route: state.route,
        arena: { seed: state.arena.seed, aId: state.arena.aId, bId: state.arena.bId, step: state.arena.step, playing: state.arena.playing, hash: arenaDuelInfo().hash, notice: state.arena.notice },
        replay: { seed: state.replay.seed, aId: state.replay.aId, bId: state.replay.bId, step: state.replay.step, playing: state.replay.playing, imported: Boolean(state.replay.importedLog), hash: replayDuelInfo().hash, notice: state.replay.notice, importMessage: state.replay.importMessage },
        versions: { seeds: [...state.versions.seeds], opponents: [...state.versions.opponents], notice: state.versions.notice, changedCount: versions ? versions.changedCount : null, fixtureCount: versions ? versions.fixtureCount : null, deltaPoints: versions ? versions.delta.points : null, hashKey: cache.versionsKey },
        dev: { seed: state.dev.seed, aId: state.dev.aId, bId: state.dev.bId, hash: cache.devHash, key: cache.devKey },
        league: league ? { seed: league.seed, table: league.table.map((r) => ({ id: r.id, played: r.played, wins: r.wins, draws: r.draws, losses: r.losses, points: r.points, avgScore: r.avgScore, avgMargin: r.avgMargin })) } : null,
      };
    },
    getArenaHash() { return arenaDuelInfo().hash; },
    getReplayHash() { return replayDuelInfo().hash; },
    getReplayLog() { return replayDuelInfo().duel; },
    getArenaLog() { return arenaDuelInfo().duel; },
    getLeague() { return ensureLeague(); },
    getVersions() { return versionResultInfo(); },
    getDevExport() { const info = ensureDevExport(); return { hash: info.hash, text: info.text }; },
    parseHash,
  };
}

// ---------------------------------------------------------------- boot

function init() {
  screenEl = document.getElementById('screen');
  screenEl.addEventListener('click', handleClick);
  screenEl.addEventListener('change', handleChange);
  screenEl.addEventListener('input', handleInput);
  screenEl.addEventListener('keydown', handleKeydown);
  window.addEventListener('hashchange', () => {
    const parsed = parseHash();
    applyRoute(parsed, true);
  });
  window.addEventListener('beforeunload', clearTimer);
  exposeDebug();
  const initial = parseHash();
  applyRoute(initial, true);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
