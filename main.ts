// Token Radar — the entrypoint: one sealed snapshot in, one ranked board out.
//
// Run it from the repository root with Node 22 (standard library only, no
// network, no install):
//
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
//
// It writes board.json, data.js, the dashboard, the screenshots and
// dossier.json into the output directory. Two runs from the same snapshot
// produce byte-identical output: the model is a pure function of the
// snapshot, every file is written in the same order, and the dossier is
// canonical JSON.
//
// The run refuses a board that fails the gate in lib/model.ts (too few
// rows, a missing watchlist slug, ranks out of order, or farm steps out
// of shape) instead of writing an entry the scorer would reject.

import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

/** The dossier's text cap, in UTF-8 bytes: the entry is read at this cap. */
const DOSSIER_TEXT_CAP = 65536;

/** The repository root: the directory this file lives in. */
const ROOT = fileURLToPath(new URL('.', import.meta.url));

/** The value of `--input <path>` on the command line, or null when absent. */
function inputFile(argv: string[]): string | null {
  const at = argv.indexOf('--input');
  if (at === -1 || at + 1 >= argv.length) return null;
  return argv[at + 1]!;
}

/** Copy one file's bytes, verbatim, from the repository into the output. */
function copyInto(from: string, to: string): void {
  cpSync(from, to);
}

/** The dashboard files the entry ships, by name, in the order they are written. */
const DASHBOARD_FILES = ['index.html', 'app.js', 'app.css'];

function run(): void {
  const input = inputFile(process.argv.slice(2));
  if (input === null) {
    console.error('usage: node main.ts --input <snapshot.json>');
    process.exit(1);
  }
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? 'out';
  const snapshot = parseSnapshot(readFileSync(input, 'utf8'));
  const { board, radar } = buildRadar(snapshot);
  const refused = boardIssue(board, snapshot);
  if (refused !== null) throw new Error(`board refused: ${refused}`);

  mkdirSync(join(outDir, 'dashboard'), { recursive: true });
  mkdirSync(join(outDir, 'screenshots'), { recursive: true });

  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`, 'utf8');
  writeFileSync(join(outDir, 'data.js'), dataScript(radar), 'utf8');
  for (const name of DASHBOARD_FILES) copyInto(join(ROOT, 'dashboard', name), join(outDir, 'dashboard', name));
  for (const name of readdirSync(join(ROOT, 'screenshots')).filter((n) => /\.jpe?g$/i.test(n) || /\.png$/i.test(n)).sort()) {
    copyInto(join(ROOT, 'screenshots', name), join(outDir, 'screenshots', name));
  }
  writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: DOSSIER_TEXT_CAP }));
  console.log(`Token Radar: ${board.length} rows, $${radar.totalImplied.toLocaleString('en-US')} total implied, wrote ${outDir}/`);
}

run();
