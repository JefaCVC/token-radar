// Token Radar — the entrypoint: one sealed snapshot in, one ranked board out.
//
// Run it with Node 22 (standard library only, no network, no install).
// The grader runs it bare, from any working directory, with the sealed
// input mounted at MAKEFUN_INPUT_DIR and the output at MAKEFUN_OUTPUT_DIR:
//
//   node main.ts
//
// A local run may name the snapshot instead:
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

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

/** The dossier's text cap, in UTF-8 bytes: the entry is read at this cap. */
const DOSSIER_TEXT_CAP = 65536;

/** The repository root: the directory this file lives in. */
const ROOT = fileURLToPath(new URL('.', import.meta.url));

/**
 * Where the sealed snapshot lives. The grader runs this file bare, with no
 * arguments, from a working directory that is not the repository, and mounts
 * the input at MAKEFUN_INPUT_DIR (default /input). A local run may name the
 * snapshot instead: `--input <snapshot.json>` or `--input <directory>`,
 * where a directory means its snapshot.json. The resolved path is returned
 * whether or not the file is there; run() reports a missing snapshot.
 */
function inputFile(argv: string[]): string {
  const at = argv.indexOf('--input');
  if (at !== -1 && at + 1 < argv.length) {
    const given = argv[at + 1]!;
    if (given.endsWith('.json')) return given;
    return join(given, 'snapshot.json');
  }
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  return join(inputDir, 'snapshot.json');
}

/** Copy one file's bytes, verbatim, from the repository into the output. */
function copyInto(from: string, to: string): void {
  cpSync(from, to);
}

/** The dashboard files the entry ships, by name, in the order they are written. */
const DASHBOARD_FILES = ['index.html', 'app.js', 'app.css'];

function run(): void {
  const input = inputFile(process.argv.slice(2));
  if (!existsSync(input) || !statSync(input).isFile()) {
    console.error(`no snapshot at ${input}: pass --input <snapshot.json|directory> or mount the sealed /input`);
    process.exit(1);
  }
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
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
