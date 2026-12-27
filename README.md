[![make.fun](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)
[![rank](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/flying-shepi/makefun-botarena/rank.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)
[![reward](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/flying-shepi/makefun-botarena/reward.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b?utm_source=github&utm_medium=readme&utm_campaign=u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)

# Botarena — Midnight Freight Dispatch

Botarena is a static, offline, no-build browser game about a two-seat auction arena.
Five deterministic bots compete for 30 freight orders, twice, with seats swapped, and
every single bid can be replayed, exported, re-imported and hash-checked.

The visual direction is a nocturnal dispatch control room: ink-blue panels, amber for
Seat A, teal for Seat B, Bahnschrift display type, and local monospace for hashes and
ledgers. There are no CDNs, webfonts, trackers, wallets, or network requests. Everything
is vanilla HTML, CSS and ES modules.

## Open and play

Serve the `game/` directory with any local static HTTP server and open the printed URL.
ES modules do not run from `file://` in most browsers, so a local HTTP server is needed
(no install or build is required; Python's built-in server is enough):

```sh
python -m http.server 8080 --directory game
# then open http://127.0.0.1:8080/
```

No dependency installation, bundler, or compilation step is involved. The app opens
straight onto the live Arena; there is no splash screen to dismiss.

### Deep links

Every screen has a shareable hash route. Query order is arbitrary and bad values are
replaced or clamped with a visible notice in the app.

- `#arena?seed=42&a=sprint&b=taktik-v2&step=17` — Arena mid-duel after 17 settled calls.
- `#replay?seed=42&a=sprint&b=taktik-v2&step=37` — Replay focused on call 38 (Leg 2, Order 8).
- `#leaderboard` — full five-bot round robin on the fixed season seed `season-13`.
- `#versions` — default Taktik v1 vs v2 sample (six seeds × three opponents).
- `#versions?seeds=42,7&opponents=sprint,marge` — any valid seed/opponent subset.
- `#developer` — bot contract, determinism notes, full log export and import.

Changing controls updates the hash in place; reloading or opening the same link
reproduces the same state and log hash.

## The five screens

1. **Arena** — pick a seed and any two different built-ins, then run, pause, step forward,
   step back, jump to the end, or reset. A live scoreboard shows each bot's duel score,
   capacity bar, current leg profit and seat for the current leg. The order stage shows
   the order on the floor, both bids, validity, winner/profit, and the settled-call ledger
   records both submitted actions, the winner, profit booked and capacity after each order.
2. **Replay** — open any seed/pair (or an imported log) as a completed 60-call record.
   Scrub with the slider, transport buttons, or click any row of the 60-call sheet. The
   forensics panel explains why the focused order went the way it did: valid/invalid/pass
   actions, lower bid, seat-priority tie-break, capacity before/after, profit booked and
   running duel totals. The seed, 12-character short hash and full 64-character SHA-256
   log hash are shown.
3. **Leaderboard** — a complete round robin over all five built-ins: 10 unordered pairs,
   each played as one double-seat duel (both seat orders, 60 order calls). Three points per
   duel win, one per draw, zero per loss. Shows matches played, W/D/L, points, average duel
   profit and average score margin, plus a head-to-head matrix and the full match log.
4. **Version comparison** — Taktik v1 vs Taktik v2 against the same opponents and the same
   seeds. The default sample is seeds `11, 29, 42, 77, 101, 2026` × opponents `sprint`,
   `marge`, `zufall-fix`: 18 paired fixtures and 36 duels. It summarises match points,
   W/D/L, duel profit and average margin, and lists every call where the two logs differ
   (outcome-changing calls first, then bid-only differences), with old vs new bids/winner
   and the profit swing. In the default sample Taktik v2 scores 54 points against v1's 48
   (+6), and 613 of 1080 calls differ (510 outcome changes plus 103 bid-only changes).
   Edit the seeds or opponent checkboxes and rerun to recompute everything honestly.
5. **Developer** — documents the bot contract and deterministic log contract, shows a
   complete exportable duel log, and lets you rebuild, download, copy, or import a log.
   Import parses JSON, validates the shape, re-simulates built-in pairs and compares the
   canonical result before loading Replay. Invalid JSON, wrong shape, tampered totals or a
   flipped winner are rejected with a friendly reason and no crash.

## Game rules

- Each duel sequence has **30 delivery orders**. Each order has integer `size` 1–5 and
  integer `ceiling` 8–28, generated deterministically from the seed. Every order admits at
  least one valid bid (`ceiling > 3 × size`).
- A fresh leg starts each bot at **24 capacity**. Capacity resets for the second leg.
- Unit cost is **3 points per capacity unit**.
- A bid is valid only when it is an **integer**, `remainingCapacity >= size`,
  `bid > 3 × size`, and `bid <= ceiling`. A pass, non-integer, over-ceiling,
  at-or-below-cost, or capacity-infeasible bid is invalid and is treated as no bid.
  Invalid numeric bids can never win.
- If both bids are valid, the **lowest bid wins**. If only one is valid, that bot wins.
  If both are valid and exactly equal, the order goes to the **priority seat** for that leg:
  seat 1. If neither is valid, there is no winner and nothing changes.
- The winner's capacity falls by `size`; the winner's profit rises by `bid - 3 × size`
  (always at least 1 for a valid win). Profits never go negative.
- A duel is **two complete plays of the same 30-order sequence with seats swapped**:
  Leg 1 has Bot A in seat 1 (priority), Leg 2 has Bot B in seat 1 (priority). Total score
  is each bot's profit summed across both legs. Higher total wins; an equal total is a draw.

## Bot interface

A bot is a **pure, deterministic function** `run(state)` returning an integer bid or
`'pass'` / `null`. It never sees the opponent's current bid, never calls `Math.random()`,
and never reads the clock. Built-in bots only read the visible state below.

```js
export const myBot = {
  id: 'my-bot',
  name: 'My Bot',
  run(state) {
    if (state.capacity < state.size) return 'pass';
    const bid = 3 * state.size + 1;
    return bid <= state.ceiling ? bid : 'pass';
  },
};
```

The visible state passed to every bot is:

| Field | Meaning |
|---|---|
| `schema` | `botarena.bot-state/1` |
| `seed` | Duel seed token |
| `botId`, `botName` | The bidder's identity |
| `leg` | `1` or `2` |
| `seat` | `1` (priority) or `2` for this leg |
| `orderIndex` | Current order number, 1–30 |
| `ordersRemaining` | Orders left in this leg, including the current one |
| `size`, `ceiling`, `cost`, `minBid` | Current order facts (`cost = 3 × size`, `minBid = cost + 1`) |
| `capacity` | Own remaining capacity before this order |
| `initialCapacity` | 24 |
| `opponentCapacity` | Opponent's public remaining capacity before this order |
| `profit` | Own profit booked so far in this leg |
| `opponentProfit` | Opponent's profit booked so far in this leg |
| `totalProfit` | Own duel profit including earlier legs |
| `opponentTotalProfit` | Opponent's duel profit including earlier legs |
| `history` | Completed calls this leg, from this bot's perspective: order index/size/ceiling, my and opponent submitted action, validity, valid bid and winner (`self`/`opponent`/`none`) |
| `rngSeed` | Unsigned 32-bit seed derived from `SHA-256("botarena/rng/v1|seed|botId|leg|orderIndex")` |

`history` contains only public information: every submitted action is revealed once an
order settles. The opponent's current bid is never present.

### Built-in bots

- **Sprint** (`sprint`, Volume) — a disciplined low-margin ladder over cost (cost + 1 to
  + 4). It guards capacity for small, high-frequency parcels and skips bulky loads unless
  capacity has piled up.
- **Marge** (`marge`, Premium) — profit-first. Requires a real absolute margin and a
  sensible return per capacity unit, then bids close to the ceiling to secure generous
  orders.
- **Taktik** (`taktik`, Adaptive v1) — shadow-prices capacity against remaining orders
  and estimates the rival's aggression as the plain mean fraction of maximum profit they
  bid, then shades its own bid.
- **Zufall-fix** (`zufall-fix`, Chaos) — seeded mulberry32 picks over the valid bid range,
  with occasional deliberate passes. It uses `state.rngSeed`, never `Math.random()`.
- **Taktik v2** (`taktik-v2`, Adaptive v2) — a revised adaption: recency-weighted rival
  estimate that treats passes as information, a slightly firmer capacity reserve,
  seat-aware tie handling (strictly undercutting in seat 2), and a guaranteed-win branch
  that bids just enough when the opponent cannot hold the parcel. It genuinely improves
  on v1 in the default paired sample.

### Adding a bot

1. Open `game/src/bots.js` and export another `{ id, name, run(state) }` object (plus
   optional `role` and `blurb` strings).
2. Add it to the `BOTS` array. `BOT_IDS` and `BOT_BY_ID` derive from that roster.
3. Reload the page. Arena selectors, the League round robin, Version opponents and the
   Developer import verifier all use the roster automatically. Nothing else needs editing.

## Determinism and the log hash

- `game/src/hash.js` contains a synchronous SHA-256 implementation and `canonicalJson`.
  `canonicalJson` sorts object keys recursively by UTF-16 code unit, emits no whitespace,
  normalises `-0` to `0` through `JSON.stringify`, and rejects non-finite numbers,
  `undefined`, functions and symbols. One log value has exactly one byte spelling.
- `logHash(log)` is the lowercase 64-hex SHA-256 of the canonical JSON bytes. The UI shows
  `logHash.slice(0, 12)` in large monospace, with the full hash available in the title,
  Replay panel and Developer screen.
- The log has **no timestamps, random IDs, animation state or environment data**. It holds
  the schema/version, seed, bot IDs/names, rules, order sequence, all 60 settled order
  events (30 per leg), both leg summaries, totals and winner. Each event records both
  submitted actions, validity and rejection reasons, seat priority, capacity before/after,
  leg profit before/after, duel totals before/after, order winner, winning bid/seat,
  tie-break reason and exact profit/capacity credited.
- The same seed + same bot pair therefore yields byte-identical canonical JSON and the
  same hash on reload, in Arena, in Replay, and after export/import.
- `Zufall-fix` uses the engine-provided `rngSeed` with `mulberry32`; seat swaps change
  `leg` and `orderIndex` inputs, so each leg is still deterministic.
- Import verifies built-in pairs by running a clean engine replay and comparing canonical
  JSON. Logs naming bots outside the roster can be structurally valid and are loaded with
  that limitation stated; no code from a log is ever executed.

## Build and dossier entrypoint

`main.ts` runs under Node 22+ with no flags or dependencies. It imports only Node
built-ins and `./vendor/makefun-game.ts`. It resolves `game/` and `screenshots/` beside
itself with `fileURLToPath(import.meta.url)`, so it works from any current directory:

```sh
MAKEFUN_OUTPUT_DIR=/tmp/botarena-output node main.ts
```

On PowerShell:

```powershell
$env:MAKEFUN_OUTPUT_DIR = "$env:TEMP\botarena-output"
node main.ts
```

The script cleans only the outputs it owns (`game/`, `screenshots/`, `dossier.json`)
inside the output directory, copies the whole static game tree and every screenshot, and
writes `dossier.json` using the vendored `buildDossier` with these caps:

```js
{
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
}
```

Rerunning produces byte-identical output. `vendor/makefun-game.ts` is the untouched kit
library; its SHA-256 is
`dc67187521b24025ff952f8c231485a6eb92d6d71d29edd2a08154ffb4376129`.

## Project layout

```
botarena/
  game/
    index.html        browser root
    style.css         midnight dispatch visual system
    package.json      module marker only; no dependencies or build
    src/hash.js       canonical JSON + synchronous SHA-256 + mulberry32
    src/engine.js     orders, bid validation, double-seat simulation, stateAtStep, validateLog
    src/bots.js       five built-in bots + roster + examples
    src/league.js     round robin, version comparison, import verification
    src/app.js        hash routing, five screens, playback, export/import
  screenshots/        1280×800 PNGs captured from the running app (palette-optimised)
  main.ts             staging + dossier entrypoint
  vendor/             verbatim make.fun library
  .makefun/owner.json entry wallet metadata
  LICENSE             MIT
  README.md           this file
```

## Deterministic sample facts

- League seed `season-13`: 10 duels, 600 order calls. Marge and Taktik v2 both finish on
  10 points; Marge ranks first on average margin. The table includes a drawn duel and is
  sorted by points, wins, average margin, average profit, then bot ID.
- Arena deep link `#arena?seed=42&a=sprint&b=taktik-v2&step=17` has log hash
  `3af62a41bd87c310b2c78d6cc1c7ff53ba32d781c50f9fb89ee2b8022cf9506d`; the same hash
  appears in Replay for that pair and in its exported log.
- Version sample: Taktik v1 48 points (16W 0D 2L), Taktik v2 54 points (18W 0D 0L),
  delta +6 points, +84 duel profit; 613 changed calls, of which 510 change the winner or
  credited profit.

## Constraints

- Static and offline: no network calls, no external assets, no analytics, no wallet.
- No build, no frameworks, no package dependencies.
- Standard MIT license; see [LICENSE](LICENSE).
- Owner metadata: `.makefun/owner.json`.
