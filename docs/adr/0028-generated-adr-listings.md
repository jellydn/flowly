# 28. ADR listings come from the records, not from hand-maintained copies

Date: 2026-12-19

## Status

Accepted

## Context

Six places listed the ADRs by hand: the index table in `docs/adr/README.md`,
one landing page card for each ADR in `docs/index.html`, the Decisions table
in `.planning/codebase/ARCHITECTURE.md`, the record range in the `README.md`
and `STRUCTURE.md` trees, and the next-number example in the ADR README.
`STRUCTURE.md` and `TESTING.md` also kept a count of the test files.
`npm run check:docs` failed when a copy did not match the files, so every pull
request that added an ADR or a test file had to change each copy.

On 2026-12-19 ten parallel pull requests (#220, #221, #224, #225, #226, #235,
#237, #238, #239, #240) conflicted in these lists. Each one inserted rows at
the same place as the others, so each thread had to merge `main` and add its
rows again by hand. A generated copy
that is committed has the same problem: two pull requests that each
regenerate it still insert at the same place.

## Decision

1. **The records are the only ADR listing.** Each record holds its number
   (file name and `# N. Title` heading), title, and the first line under
   `## Status`. No other file keeps a list, range, count, or next number.
2. **`npm run adr:list` generates the index on demand** (`scripts/adr-index.ts`).
   It prints a Markdown table of every record with its title and status, and
   the next free number on the branch. GitHub's folder view of `docs/adr/`
   lists the records for readers.
3. **The landing page and the codemap link to the index.** The landing page
   keeps one ADR index card. The codemap keeps the prose about decisions that
   shape a layer, but not a row for each record.
4. **`npm run check:docs` checks the records instead of the copies.** It fails
   when a record has no readable number, title, or status, when two records
   use the same number, and when one of the removed listings or a test count
   comes back.

## Consequences

### 📋 Positive

- Two pull requests that each add an ADR change only their own files, so Git
  merges them without a conflict.
- Two pull requests that pick the same number now fail `check:docs` after the
  second one merges `main`. Before, Git merged both files without a sign.
- The index always matches the records, because nothing can go stale.

### 📋 Negative

- The index with titles and statuses is a command, not a page on GitHub. The
  folder view shows only file names.
- The landing page no longer shows one card with a summary for each ADR.
- `npm run adr:list` sees only the current branch. Authors still check open
  pull requests before they take a number.
