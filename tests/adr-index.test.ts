import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseAdr, readAdrRecords } from '../scripts/adr-index.ts';

const record = (heading: string, status: string) =>
  `# ${heading}\n\nDate: 2026-12-19\n\n## Status\n\n${status}\n\n## Context\n\nAccepted later.\n`;

test('parseAdr reads unpadded heading numbers and status lines with detail', () => {
  assert.deepEqual(parseAdr('0024-repair.md', record('24. Repair loop', 'Rejected (2026-11-25)')), {
    number: '0024',
    file: '0024-repair.md',
    title: 'Repair loop',
    status: 'Rejected (2026-11-25)',
  });
});

test('parseAdr rejects a heading number that differs from the file number', () => {
  const error = parseAdr('0026-cost.md', record('25. Cost events', 'Accepted'));
  assert.match(String(error), /heading number 25 does not match the file number 0026/);
});

test('parseAdr rejects an unknown status instead of reading a later section', () => {
  assert.match(String(parseAdr('0001-a.md', record('1. A', 'Done'))), /## Status/);
  assert.match(String(parseAdr('0001-a.md', '# 1. A\n\n## Context\n\nAccepted\n')), /## Status/);
});

test('readAdrRecords reports two records that share a number', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'adr-index-'));
  try {
    writeFileSync(path.join(dir, '0026-cost.md'), record('26. Cost', 'Accepted'));
    writeFileSync(path.join(dir, '0026-checks.md'), record('26. Checks', 'Proposed'));
    writeFileSync(path.join(dir, 'template.md'), record('[NUMBER]. [TITLE]', 'Proposed'));
    const { records, errors } = readAdrRecords(dir);
    assert.equal(records.length, 2);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /0026-cost\.md: number 0026 is already used by 0026-checks\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
