#!/usr/bin/env node
/**
 * Drift guard for the codemap layout docs.
 *
 * Asserts that `.planning/codebase/STRUCTURE.md`'s per-directory
 * "Contains:" lists match the real tree in both directions:
 *
 *   1. every documented file/dir exists (no stale entries), and
 *   2. every real source file/dir is documented (new files can't silently
 *      rot the layout docs).
 *
 * It also validates parenthetical subdir lists (e.g. `eval/framework/` and
 * `github/events/` — the lists that twice missed a new module). A missing
 * expected pattern is a hard failure, not a silent pass.
 *
 * Finally it checks that every ADR record in `docs/adr/` has a readable
 * number, title, and status and a number no other record uses, and that no
 * hand-maintained ADR listing or test count is back (ADR 0028).
 *
 * Run via `npm run check:docs` (part of `npm run check`, which CI runs).
 * Exit 0 when the docs match the tree, 1 with a per-item list otherwise.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readAdrRecords } from './adr-index.ts';

const STRUCTURE = '.planning/codebase/STRUCTURE.md';
const TESTING = '.planning/codebase/TESTING.md';
const LANDING = 'docs/index.html';
const ARCHITECTURE = '.planning/codebase/ARCHITECTURE.md';
const ADR_INDEX = 'docs/adr/README.md';
const README = 'README.md';
const DEMO_README = 'demo/README.md';
const EVAL_README = 'eval/README.md';
const DESIGN_PROMPT = '.design/next-prompt.md';

/**
 * The layout sections the guard validates. STRUCTURE.md also contains
 * "Special Directories" headers (`.planning/`, `dist/`, …) that match the
 * same heading syntax; restricting to this allow-list keeps those from
 * being validated as source dirs.
 */
const LAYOUT_DIRS = new Set([
  'agents/',
  'tools/',
  'investigation/',
  'planner/',
  'reliability/',
  'review/',
  'github/',
  'index/',
  'scripts/',
  'eval/',
  'demo/',
  'docs/',
  'tests/',
]);

/** Top-level entries that are generated/ignored and never documented. */
const IGNORED_TOP_LEVEL = new Set([
  '.git',
  '.flue-vite',
  '.freebuff',
  '.worktrees',
  'dist',
  'node_modules',
  'results', // eval/ results dir created by `npm run eval`
]);

/** Sections described by pattern (`.test.ts` files), not by per-file lists. */
const UNLISTED_SECTIONS = new Set(['tests/']);

/**
 * Hand-maintained listings that ADR 0028 removed. Each one changed whenever a
 * pull request added an ADR or a test file, so parallel pull requests
 * conflicted on it. Their return fails the check.
 */
const REMOVED_LISTINGS = [
  { file: ADR_INDEX, pattern: /^\|\s*\[\d{4}\]\(/m, what: 'an ADR index table row' },
  { file: ADR_INDEX, pattern: /docs\/adr\/\d{4}-your-title/, what: 'a fixed next ADR number' },
  { file: ARCHITECTURE, pattern: /^\|\s*\[\d{4}/m, what: 'an ADR Decisions table row' },
  { file: LANDING, pattern: /doc-card-type">ADR \d{4}/, what: 'a doc-card for one ADR' },
  { file: README, pattern: /records \(\d{4}[–-]/, what: 'an ADR number range' },
  { file: STRUCTURE, pattern: /`adr\/` \(\d{4}[–-]/, what: 'an ADR number range' },
  { file: STRUCTURE, pattern: /\(\d+ files|\d+ `\.test\.ts`/, what: 'a test file count' },
  { file: TESTING, pattern: /# \d+ test files/, what: 'a test file count' },
];

/** Shorthand like `doc-aware-demo.ts/.sh` → `doc-aware-demo.ts` + `.sh`. */
function expandShorthand(token: string): string[] {
  const match = token.match(/^(.+?)\.([a-z0-9]{1,5})\/\.([a-z0-9]{1,5})$/);
  if (!match) return [token];
  const [, base, ext1, ext2] = match;
  return [`${base}.${ext1}`, `${base}.${ext2}`];
}

/** Documented top-level names derived from a token (`benchmarks/x.json` → `benchmarks`). */
function topLevelName(token: string): string {
  const first = token.split('/')[0];
  return first.endsWith('/') ? first.slice(0, -1) : first;
}

/** Parse "Contains:" lists per section from STRUCTURE.md. */
function parseContainsLines(text: string): Array<{ dir: string; contains: string }> {
  const sections: Array<{ dir: string; contains: string }> = [];
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const section = line.match(/^\*\*`(.+)`:\*\*$/);
    if (section) {
      current = section[1];
      continue;
    }
    const contains = line.match(/^- Contains: (.*)$/);
    if (contains && current) {
      sections.push({ dir: current, contains: contains[1] });
    }
  }
  return sections;
}

/** Assert a documented path exists; push a clear error otherwise. */
function assertExists(
  errors: string[],
  where: string,
  token: string,
  full: string,
  isDirToken: boolean,
): void {
  try {
    const isDir = statSync(full).isDirectory();
    if (isDirToken && !isDir) {
      errors.push(`${where}: \`${token}\` is documented as a dir but is a file`);
    }
  } catch {
    errors.push(`${where}: documented \`${token}\` does not exist`);
  }
}

/**
 * Validate a `subdir/ (name, name, …)` parenthetical list (e.g. eval/framework,
 * github/events). It validates TypeScript module names without extensions and
 * accepts explicit extensions for mixed directories such as `eval/repository/`.
 * Descriptive parentheticals over other formats (e.g. `docs/adr/`
 * `(0001–0004, README, template)` over `.md` files) are skipped.
 */
function validateParenthetical(errors: string[], dir: string, contains: string): void {
  for (const match of contains.matchAll(/`([^`]+\/)`\s*\(([^)]*)\)/g)) {
    const [, subdir, namesRaw] = match;
    const subPath = path.join(dir, subdir);

    let rawEntries: string[] = [];
    try {
      rawEntries = readdirSync(subPath, { withFileTypes: true })
        .filter((e) => !IGNORED_TOP_LEVEL.has(e.name))
        .filter((e) => !e.name.endsWith('.test.ts'))
        .map((e) => e.name);
    } catch {
      rawEntries = [];
    }
    if (rawEntries.length === 0 || !rawEntries.some((n) => n.endsWith('.ts'))) return;

    const names = namesRaw
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
    const documentedFiles = names.map((name) => (name.includes('.') ? name : `${name}.ts`));

    for (const documentedFile of documentedFiles) {
      try {
        statSync(path.join(subPath, documentedFile));
      } catch {
        errors.push(
          `${STRUCTURE} ${dir}: \`${subdir}${documentedFile}\` is documented but does not exist`,
        );
      }
    }
    for (const real of rawEntries) {
      if (!documentedFiles.includes(real)) {
        errors.push(`${STRUCTURE} ${dir}: \`${subdir}${real}\` exists but is not documented`);
      }
    }
  }
}

function main(): void {
  const structure = readFileSync(STRUCTURE, 'utf8');
  const errors: string[] = [];

  const readme = readFileSync(README, 'utf8');
  const demoReadme = readFileSync(DEMO_README, 'utf8');
  const evalReadme = readFileSync(EVAL_README, 'utf8');
  const designPrompt = readFileSync(DESIGN_PROMPT, 'utf8');
  for (const [, reference] of designPrompt.matchAll(/`(eval\/[^`]+)`/g)) {
    // Report output is created at runtime and need not exist in a fresh checkout.
    if (reference === 'eval/results/') continue;
    assertExists(errors, DESIGN_PROMPT, reference, reference, reference.endsWith('/'));
  }
  for (const required of ['./demo/README.md', './eval/README.md']) {
    if (!readme.includes(required)) errors.push(`${README}: missing newcomer link \`${required}\``);
  }
  for (const required of [
    'npm run demo:repository',
    'npm run demo:factory',
    'npm run demo:end-to-end',
  ]) {
    if (!demoReadme.includes(required)) {
      errors.push(`${DEMO_README}: missing command \`${required}\``);
    }
  }
  for (const required of [
    'npm run eval:repository',
    'npm run check:eval',
    'eval/suites/sample.json',
  ]) {
    if (!evalReadme.includes(required)) {
      errors.push(`${EVAL_README}: missing command or path \`${required}\``);
    }
  }

  const sections = parseContainsLines(structure);
  const seenDirs = new Set<string>();
  for (const { dir } of sections) seenDirs.add(dir);

  for (const dir of LAYOUT_DIRS) {
    if (!seenDirs.has(dir)) {
      errors.push(
        `${STRUCTURE}: no "Contains:" section for \`${dir}\` — parsing broke or the section was removed`,
      );
    }
  }

  for (const { dir, contains } of sections) {
    if (!LAYOUT_DIRS.has(dir)) continue;

    if (UNLISTED_SECTIONS.has(dir)) continue;

    const tokens = [...contains.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const documentedFiles = tokens.flatMap(expandShorthand);
    const documentedTopLevel = new Set(
      documentedFiles.map(topLevelName).filter((n) => !n.startsWith('.')),
    );

    // Direction 1: every documented entry must exist.
    for (const token of documentedFiles) {
      assertExists(
        errors,
        `${STRUCTURE} ${dir}`,
        token,
        path.join(dir, token),
        token.endsWith('/'),
      );
    }

    // Parenthetical subdir lists (bench/, events/) — the lists that rotted twice.
    validateParenthetical(errors, dir, contains);

    // Direction 2: every real source entry must be documented.
    const realEntries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !IGNORED_TOP_LEVEL.has(e.name))
      .filter((e) => !e.name.endsWith('.test.ts'))
      .map((e) => e.name);
    for (const entry of realEntries) {
      if (!documentedTopLevel.has(entry)) {
        errors.push(`${STRUCTURE} ${dir}: \`${entry}\` exists but is not documented`);
      }
    }
  }

  // The ADR files are the only ADR listing (ADR 0028); `npm run adr:list` reads them.
  const adr = readAdrRecords();
  errors.push(...adr.errors);
  for (const { file, pattern, what } of REMOVED_LISTINGS) {
    if (pattern.test(readFileSync(file, 'utf8'))) {
      errors.push(
        `${file}: ${what} is back; ADR 0028 removed it because parallel pull requests conflict on it`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(`[check-doc-tree] ${errors.length} drift item(s) in layout docs:`);
    for (const error of errors) console.error(`  - ${error}`);
    console.error('[check-doc-tree] Fix the docs above; `npm run adr:list` prints the ADR index.');
    process.exit(1);
  }

  const documentedFiles = sections
    .filter(({ dir }) => LAYOUT_DIRS.has(dir))
    .flatMap(({ contains }) => [...contains.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  console.error(
    `[check-doc-tree] OK — ${LAYOUT_DIRS.size} sections, ${documentedFiles.length} documented entries, ` +
      `${adr.records.length} ADR records readable, no removed listing is back.`,
  );
}

main();
