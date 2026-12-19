#!/usr/bin/env node
/**
 * Operator CLI for the local project registry (ADR 0011, ADR 0020).
 *
 *   npm run project -- register <path>
 *   npm run project -- list
 *   npm run project -- show <id>
 *   npm run project -- adopt <id> eval-results|memory <legacy-path>
 *
 * Select a project for the assistant, eval and memory CLIs with
 * FLOWLY_PROJECT=<id>. The registry lives under FLOWLY_HOME (default ~/.flowly).
 */
import process from 'node:process';
import {
  adoptLegacyState,
  flowlyHome,
  listProjects,
  registerProject,
  resolveProject,
} from '../projects/registry.ts';

const USAGE =
  'Usage: npm run project -- register <path> | list | show <id> | adopt <id> eval-results|memory <legacy-path>';

function main(): void {
  const [command, first, second, third] = process.argv.slice(2);
  const home = flowlyHome(process.env);
  if (command === 'register' && first) {
    print(registerProject(home, first));
  } else if (command === 'list') {
    print(listProjects(home));
  } else if (command === 'show' && first) {
    print(resolveProject(home, first));
  } else if (
    command === 'adopt' &&
    first &&
    (second === 'eval-results' || second === 'memory') &&
    third
  ) {
    console.log(`Copied legacy ${second} to ${adoptLegacyState(home, first, second, third)}.`);
  } else {
    throw new Error(USAGE);
  }
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

try {
  main();
} catch (error) {
  console.error(`[flowly-project] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
