// Token Radar's entrypoint (Node 22, standard library only).
//
// It reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>), scores every
// rankable pre-token protocol with the model in lib/model.ts, writes the ranked board to
// /output/board.json, writes the dashboard's data beside the page as data.js, copies this
// repository's dashboard/ and screenshots/ to /output, and writes /output/dossier.json with the
// vendored make.fun library, so the judge reads exactly the page and the board this run produced.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html,
// dashboard/app.css and dashboard/app.js read /output/data.js, which this program writes from the
// same board the gate checks. Nothing here reaches the network; the snapshot is the only input.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardDiagnostics, boardIssue, buildRadar, dataScript, parseSnapshot, type BoardRow } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps: the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
/** The gate's screenshot geometry: long side at most 1440, short side at least 800 pixels. */
const SHOT_LONG_MAX = 1440;
const SHOT_SHORT_MIN = 800;

/** A PNG or JPEG file's pixel size from its own header, or null when it is neither. */
function shotSize(bytes: Buffer): { width: number; height: number } | null {
  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 24 && pngMagic.every((b, i) => bytes[i] === b)) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // A JPEG: walk the markers to the first start-of-frame that carries the size.
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1]!;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      const len = bytes.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
      }
      at += 2 + len;
    }
  }
  return null;
}

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dash = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length !== 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in exactly 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
  // The gate refuses a screenshot whose long side is past 1440 or whose short side is under
  // 800 pixels, so the program refuses it first, while the file can still be retaken.
  const size = shotSize(readFileSync(join(out, 'screenshots', name)));
  if (size === null) {
    process.stderr.write(`token radar: screenshots/${name} is neither a PNG nor a JPEG\n`);
    process.exit(1);
  }
  const long = Math.max(size.width, size.height);
  const short = Math.min(size.width, size.height);
  if (long > SHOT_LONG_MAX || short < SHOT_SHORT_MIN) {
    process.stderr.write(`token radar: screenshots/${name} is ${size.width}x${size.height}: the long side is at most ${SHOT_LONG_MAX} and the short side at least ${SHOT_SHORT_MIN}\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const diag = boardDiagnostics(board, snapshot);

const verify = process.argv.includes('--verify');
if (verify) {
  const written = JSON.parse(readFileSync(join(out, 'board.json'), 'utf8')) as { rows: BoardRow[] };
  const fresh = buildRadar(snapshot).board;
  const problems: string[] = [];
  if (written.rows.length !== fresh.length) problems.push(`board.json holds ${written.rows.length} rows while the recompute holds ${fresh.length}`);
  const rowsToCheck = Math.min(written.rows.length, fresh.length);
  for (let i = 0; i < rowsToCheck; i++) {
    const onDisk = written.rows[i]!;
    const recomputed = fresh[i]!;
    if (onDisk.slug !== recomputed.slug || onDisk.rank !== recomputed.rank) {
      problems.push(`row ${i + 1} is ${onDisk.slug} at rank ${onDisk.rank} on disk and ${recomputed.slug} at rank ${recomputed.rank} recomputed`);
    }
    if (onDisk.implied_value_usd !== recomputed.implied_value_usd) {
      problems.push(`row ${i + 1} ${onDisk.slug} is worth $${onDisk.implied_value_usd} on disk and $${recomputed.implied_value_usd} recomputed`);
    }
    if (JSON.stringify(onDisk.farm_steps) !== JSON.stringify(recomputed.farm_steps)) {
      problems.push(`row ${i + 1} ${onDisk.slug} has different farm steps on disk and recomputed`);
    }
  }
  const writtenIssue = boardIssue(written.rows, snapshot);
  if (writtenIssue !== null) problems.push(`the written board fails the gate: ${writtenIssue}`);
  process.stdout.write(`token radar: verify checked ${fresh.length} rows against the written board: ${problems.length} mismatch${problems.length === 1 ? '' : 'es'}\n`);
  process.stdout.write(`token radar: verify diagnostics: ${diag.rows} rows, ${diag.categories.length} categories, median $${diag.median_implied_value_usd ?? 0}, watchlist ${diag.watchlist_covered}/${diag.watchlist_size}, steps ${diag.min_farm_steps}..${diag.max_farm_steps}\n`);
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`token radar: verify mismatch: ${problem}\n`);
    process.exit(1);
  }
}

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dash.length} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
process.stdout.write(`token radar: diagnostics: ${diag.rows} rows in ${diag.categories.length} categories, median implied value $${diag.median_implied_value_usd ?? 0}, watchlist ${diag.watchlist_covered} of ${diag.watchlist_size}, farm steps ${diag.min_farm_steps} to ${diag.max_farm_steps}\n`);
