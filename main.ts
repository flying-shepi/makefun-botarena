// Botarena entrypoint: stage the static game and screenshots, then write dossier.json.
// Uses only Node built-ins plus the vendored make.fun library. Safe to rerun and CWD-independent.

import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-game.ts';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.env.MAKEFUN_OUTPUT_DIR || '/output');
const gameSrc = join(here, 'game');
const shotsSrc = join(here, 'screenshots');

if (outDir === here) {
  throw new Error('Refusing to stage Botarena into its own source directory: set MAKEFUN_OUTPUT_DIR elsewhere.');
}

const caps = {
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
};

const gameOut = join(outDir, 'game');
const shotsOut = join(outDir, 'screenshots');

// Clean only the three outputs this script owns, so reruns are idempotent and never leave stale files behind.
rmSync(gameOut, { recursive: true, force: true });
rmSync(shotsOut, { recursive: true, force: true });
rmSync(join(outDir, 'dossier.json'), { force: true });
mkdirSync(outDir, { recursive: true });

cpSync(gameSrc, gameOut, { recursive: true });
mkdirSync(shotsOut, { recursive: true });

const shotNames = readdirSync(shotsSrc, { withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
  .map((entry) => entry.name)
  .sort();
for (const name of shotNames) {
  cpSync(join(shotsSrc, name), join(shotsOut, name));
}

const dossier = buildDossier(outDir, caps);
writeFileSync(join(outDir, 'dossier.json'), dossier);

console.log(
  `Botarena staged to ${outDir}: ${shotNames.length} screenshot(s), dossier.json ${dossier.byteLength} bytes.`,
);
