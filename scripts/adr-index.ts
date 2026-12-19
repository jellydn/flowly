#!/usr/bin/env node
/**
 * The ADR index, generated from the records in `docs/adr/` (ADR 0028).
 *
 * No file keeps a hand-maintained list of ADRs: two pull requests that each
 * add a record would both insert a row at the same place and conflict. Each
 * record is the source of truth for its own number (file name and `# N.`
 * heading), title, and `## Status`.
 *
 * `npm run adr:list` prints the index as a Markdown table and the next free
 * number on this branch. `npm run check:docs` uses `readAdrRecords` to reject
 * records that the index cannot read and numbers that two records share.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ADR_DIR = 'docs/adr';

const STATUSES = ['Proposed', 'Accepted', 'Rejected', 'Deprecated', 'Superseded'];

export interface AdrRecord {
  number: string;
  file: string;
  title: string;
  status: string;
}

/** Parse one record; returns an error string when a field cannot be read. */
export function parseAdr(file: string, text: string): AdrRecord | string {
  const number = file.slice(0, 4);
  const heading = text.match(/^# (\d+)\. (.+)$/m);
  if (!heading) return `${file}: first heading must be "# N. Title"`;
  if (Number(heading[1]) !== Number(number)) {
    return `${file}: heading number ${heading[1]} does not match the file number ${number}`;
  }
  const status = text.match(/^## Status\s*\n+(.+)$/m)?.[1].trim() ?? '';
  if (!STATUSES.includes(status.split(/\s/)[0])) {
    return `${file}: "## Status" must start with one of ${STATUSES.join(', ')}`;
  }
  return { number, file, title: heading[2].trim(), status };
}

/** Every numbered record in `dir`, sorted, plus the errors that block the index. */
export function readAdrRecords(dir = ADR_DIR): { records: AdrRecord[]; errors: string[] } {
  const records: AdrRecord[] = [];
  const errors: string[] = [];
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}-.*\.md$/.test(f))
    .sort();
  for (const file of files) {
    const parsed = parseAdr(file, readFileSync(path.join(dir, file), 'utf8'));
    if (typeof parsed === 'string') {
      errors.push(`${dir}/${parsed}`);
      continue;
    }
    const twin = records.find((r) => r.number === parsed.number);
    if (twin) {
      errors.push(
        `${dir}/${file}: number ${parsed.number} is already used by ${twin.file}; take the next free number`,
      );
    }
    records.push(parsed);
  }
  return { records, errors };
}

export function renderAdrIndex(records: AdrRecord[]): string {
  const rows = records.map((r) => `| [${r.number}](./${r.file}) | ${r.title} | ${r.status} |`);
  return ['| ADR | Title | Status |', '| --- | --- | --- |', ...rows].join('\n');
}

function main(): void {
  const { records, errors } = readAdrRecords();
  for (const error of errors) console.error(`[adr-index] ${error}`);
  console.log(renderAdrIndex(records));
  const last = records.at(-1)?.number ?? '0000';
  const next = String(Number(last) + 1).padStart(4, '0');
  console.error(
    `\n[adr-index] ${records.length} records. Next free number on this branch: ${next}. ` +
      'Check open pull requests too: they can hold higher numbers.',
  );
  if (errors.length > 0) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
