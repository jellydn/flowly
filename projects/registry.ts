import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Operator-owned local project registry (ADR 0011, ADR 0020). The registry
 * file and per-project state live under FLOWLY_HOME, outside every registered
 * root, so model output, job text and candidate files cannot add a project.
 * A binding grants read-only inspection only: no host execution or publication.
 */
export type ProjectBinding = {
  id: string;
  root: string;
  /** Canonical common Git directory; absent for non-Git folders. */
  gitCommonDir?: string;
};

export type ProjectContext = ProjectBinding & {
  /** Validated directory the reader is confined to (root or a subdirectory). */
  cwd: string;
  stateDir: string;
  evalResultsDir: string;
  memoryStorePath: string;
};

export type LegacyStateKind = 'eval-results' | 'memory';

type Env = Record<string, string | undefined>;
type RegistryFile = { version: 1; projects: ProjectBinding[] };

const PROJECT_ID = /^prj_[0-9a-f]{16}$/;
/** Paths that select state for one process; mixing them with a project would cross scopes. */
const LEGACY_PATH_VARIABLES = [
  'REPOSITORY_PATH',
  'FLOWLY_EVAL_RESULTS_DIR',
  'FLUE_EVAL_RESULTS_DIR',
  'FLOWLY_MEMORY_STORE',
];

export function flowlyHome(env: Env): string {
  const home = env.FLOWLY_HOME ?? path.join(os.homedir(), '.flowly');
  if (!path.isAbsolute(home)) throw new Error('FLOWLY_HOME must be an absolute path.');
  return home;
}

export function listProjects(home: string): ProjectBinding[] {
  return readRegistry(home).projects;
}

/** Register an existing local directory under a new opaque project ID. */
export function registerProject(home: string, rootInput: string): ProjectBinding {
  const root = canonicalDirectory(path.resolve(rootInput), 'Project root');
  assertOutside(root, canonicalHome(home));
  const registry = readRegistry(home);
  const overlap = registry.projects.find(
    (project) => isInside(project.root, root) || isInside(root, project.root),
  );
  if (overlap) throw new Error(`Project root overlaps registered project ${overlap.id}.`);
  const gitCommonDir = readGitCommonDir(root);
  const binding: ProjectBinding = {
    id: `prj_${randomBytes(8).toString('hex')}`,
    root,
    ...(gitCommonDir ? { gitCommonDir } : {}),
  };
  writeRegistry(home, { version: 1, projects: [...registry.projects, binding] });
  return binding;
}

/**
 * Resolve the project selected by FLOWLY_PROJECT. Returns undefined in legacy
 * REPOSITORY_PATH mode. Every check fails closed: an unknown ID, a moved or
 * replaced root, a changed Git identity or an escaping cwd is an error.
 */
export function projectContextFromEnv(env: Env): ProjectContext | undefined {
  const id = env.FLOWLY_PROJECT;
  if (id === undefined || id === '') return undefined;
  const conflicting = LEGACY_PATH_VARIABLES.filter((name) => env[name] !== undefined);
  if (conflicting.length > 0) {
    throw new Error(`FLOWLY_PROJECT cannot be combined with ${conflicting.join(', ')}.`);
  }
  return resolveProject(flowlyHome(env), id, env.FLOWLY_PROJECT_CWD ?? '.');
}

export function resolveProject(home: string, id: string, targetCwd = '.'): ProjectContext {
  if (!PROJECT_ID.test(id)) throw new Error('FLOWLY_PROJECT is not a valid project ID.');
  const binding = readRegistry(home).projects.find((project) => project.id === id);
  if (!binding) throw new Error(`Project ${id} is not registered.`);
  let root: string;
  try {
    root = canonicalDirectory(binding.root, 'Project root');
  } catch {
    throw new Error(`Project ${id} root is missing or not a directory.`);
  }
  if (root !== binding.root) throw new Error(`Project ${id} root no longer resolves to itself.`);
  if (readGitCommonDir(root) !== binding.gitCommonDir) {
    throw new Error(`Project ${id} Git identity changed since registration.`);
  }
  assertOutside(root, canonicalHome(home));
  const stateDir = path.join(home, 'projects', id);
  return {
    ...binding,
    cwd: resolveTargetCwd(root, targetCwd),
    stateDir,
    evalResultsDir: path.join(stateDir, 'eval-results'),
    memoryStorePath: path.join(stateDir, 'repository-instincts.json'),
  };
}

/**
 * Explicitly assign legacy unscoped state to one project by copying it into the
 * project's state directory. The source stays in place, and existing project
 * state is never overwritten. Unassigned legacy state is never read in project
 * mode, so it stays quarantined.
 */
export function adoptLegacyState(
  home: string,
  id: string,
  kind: LegacyStateKind,
  source: string,
): string {
  const project = resolveProject(home, id);
  const target = kind === 'eval-results' ? project.evalResultsDir : project.memoryStorePath;
  // A merge into existing state could stop half-way on a name conflict.
  if (existsSync(target)) throw new Error(`Project ${id} already has ${kind}; nothing was copied.`);
  mkdirSync(path.dirname(target), { recursive: true });
  // Copy beside the target, then rename, so a failed copy leaves no partial state.
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    cpSync(path.resolve(source), temporary, { recursive: true, errorOnExist: true });
    // rename would silently replace a file created after the check; link fails instead.
    // A directory rename already fails on a non-empty target.
    if (statSync(temporary).isDirectory()) renameSync(temporary, target);
    else linkSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return target;
}

function resolveTargetCwd(root: string, targetCwd: string): string {
  if (targetCwd.includes('\0') || path.isAbsolute(targetCwd)) {
    throw new Error('FLOWLY_PROJECT_CWD must be relative to the project root.');
  }
  const candidate = path.resolve(root, targetCwd);
  if (!isInside(root, candidate)) throw new Error('FLOWLY_PROJECT_CWD escapes the project root.');
  const canonical = canonicalDirectory(candidate, 'FLOWLY_PROJECT_CWD');
  if (!isInside(root, canonical)) {
    throw new Error('FLOWLY_PROJECT_CWD resolves outside the project root.');
  }
  return canonical;
}

function readGitCommonDir(root: string): string | undefined {
  // Drop inherited GIT_* variables so a caller's GIT_DIR cannot redirect the lookup.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  try {
    const output = execFileSync(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return realpathSync(output.trim());
  } catch {
    return undefined;
  }
}

function readRegistry(home: string): RegistryFile {
  let raw: string;
  try {
    raw = readFileSync(registryPath(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, projects: [] };
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<RegistryFile>;
  if (
    parsed.version !== 1 ||
    !Array.isArray(parsed.projects) ||
    !parsed.projects.every(
      (project) =>
        PROJECT_ID.test(project?.id) &&
        typeof project.root === 'string' &&
        path.isAbsolute(project.root),
    )
  ) {
    throw new Error(`Project registry ${registryPath(home)} is invalid.`);
  }
  return parsed as RegistryFile;
}

function writeRegistry(home: string, registry: RegistryFile): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = registryPath(home);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function registryPath(home: string): string {
  return path.join(home, 'projects.json');
}

/** FLOWLY_HOME may not exist yet; canonicalize its nearest existing ancestor. */
function canonicalHome(home: string): string {
  let existing = home;
  while (true) {
    try {
      return path.join(realpathSync(existing), path.relative(existing, home));
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return home;
      existing = parent;
    }
  }
}

function assertOutside(root: string, home: string): void {
  if (isInside(root, home) || isInside(home, root)) {
    throw new Error('FLOWLY_HOME and project roots must not contain each other.');
  }
}

function canonicalDirectory(candidate: string, label: string): string {
  const canonical = realpathSync(candidate);
  if (!statSync(canonical).isDirectory()) throw new Error(`${label} must be a directory.`);
  return canonical;
}

/** Path-segment containment; `/a/app-2` is not inside `/a/app`. */
function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}
