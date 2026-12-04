// Isolated, read-only view of a Git repository.
//
// The source repository is never handed to Git. We locate its object
// directory and refs ourselves, by reading files, and create a throwaway bare
// repository whose only link to the source is objects/info/alternates. Every
// Git command then runs against that store with:
//
//   * an environment built from an allowlist (no inherited GIT_* variables),
//   * system and global config disabled (GIT_CONFIG_NOSYSTEM, empty
//     GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM files),
//   * --no-replace-objects and GIT_NO_REPLACE_OBJECTS=1,
//   * core.bare=true, core.fsmonitor=false, core.hooksPath pointing at an
//     empty directory and core.attributesFile at an empty file owned by the
//     store (an empty string is NOT used: Git resolves an empty hooksPath to
//     the filesystem root), and HEAD pointing at an unborn ref so no in-tree
//     .gitattributes is consulted.
//
// The source's config, hooks, attributes and merge drivers are therefore
// never read, and Git only ever writes into the store (alternates are
// read-only by design).

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

export const MIN_GIT_VERSION = [2, 40, 0];

export class StoreError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const ENV_ALLOW = ['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR'];

const fwd = (p) => p.split(sep).join('/');

function readText(p) {
  return readFileSync(p, 'utf8');
}

/**
 * Find the git directory, common directory and object directory of a
 * repository path by reading files only. Handles normal checkouts, bare
 * repositories, linked worktrees and submodule-style ".git" files.
 */
export function locateSource(repoPath) {
  const repo = resolve(repoPath);
  if (!existsSync(repo)) throw new StoreError('NOT_A_REPOSITORY', `path does not exist: ${repoPath}`);
  let gitDir;
  const dotGit = join(repo, '.git');
  if (existsSync(dotGit)) {
    const st = statSync(dotGit);
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const m = /^gitdir: (.+?)\s*$/m.exec(readText(dotGit));
      if (!m) throw new StoreError('NOT_A_REPOSITORY', '.git file has no gitdir line');
      gitDir = isAbsolute(m[1]) ? m[1] : resolve(repo, m[1]);
    }
  } else if (existsSync(join(repo, 'HEAD')) && existsSync(join(repo, 'objects'))) {
    gitDir = repo;
  } else {
    throw new StoreError('NOT_A_REPOSITORY', `not a git repository: ${repoPath}`);
  }
  let commonDir = gitDir;
  const commonFile = join(gitDir, 'commondir');
  if (existsSync(commonFile)) {
    const c = readText(commonFile).trim();
    commonDir = isAbsolute(c) ? c : resolve(gitDir, c);
  }
  const objectsDir = join(commonDir, 'objects');
  if (!existsSync(objectsDir) || !statSync(objectsDir).isDirectory()) {
    throw new StoreError('NOT_A_REPOSITORY', 'repository has no objects directory');
  }
  let config = '';
  try {
    config = readText(join(commonDir, 'config'));
  } catch {
    config = '';
  }
  const objectFormat = /^\s*objectformat\s*=\s*sha256\s*$/im.test(config) ? 'sha256' : 'sha1';
  const reftable = /^\s*refstorage\s*=\s*reftable\s*$/im.test(config) || existsSync(join(commonDir, 'reftable'));
  const shallowFile = join(commonDir, 'shallow');
  const shallow = existsSync(shallowFile) && readText(shallowFile).trim().length > 0;
  const grafts = existsSync(join(commonDir, 'info', 'grafts'));
  return { repo, gitDir, commonDir, objectsDir, objectFormat, reftable, shallow, grafts };
}

const OID_RE = { sha1: /^[0-9a-f]{40}$/, sha256: /^[0-9a-f]{64}$/ };

/** Snapshot every ref (loose overrides packed) by reading files. */
export function readSourceRefs(loc) {
  if (loc.reftable) throw new StoreError('REFTABLE_UNSUPPORTED', 'reftable ref storage is not supported');
  const oidRe = OID_RE[loc.objectFormat];
  const refs = new Map();
  const symrefs = new Map();
  const packed = join(loc.commonDir, 'packed-refs');
  if (existsSync(packed)) {
    for (const line of readText(packed).split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const sp = line.indexOf(' ');
      const oid = line.slice(0, sp);
      const name = line.slice(sp + 1).trim();
      if (oidRe.test(oid) && name.startsWith('refs/')) refs.set(name, oid);
    }
  }
  const walk = (dir, prefix) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      const name = `${prefix}/${ent.name}`;
      if (ent.isDirectory()) walk(full, name);
      else if (ent.isFile()) {
        const v = readText(full).trim();
        if (oidRe.test(v)) refs.set(name, v);
        else if (v.startsWith('ref: ')) symrefs.set(name, v.slice(5).trim());
      }
    }
  };
  walk(join(loc.commonDir, 'refs'), 'refs');
  const resolveSym = (name, hops = 0) => {
    if (hops > 5) return null;
    if (refs.has(name)) return refs.get(name);
    if (symrefs.has(name)) return resolveSym(symrefs.get(name), hops + 1);
    return null;
  };
  for (const [name, target] of symrefs) {
    const oid = resolveSym(target);
    if (oid) refs.set(name, oid);
  }
  let head = null;
  const headFile = join(loc.gitDir, 'HEAD');
  if (existsSync(headFile)) {
    const v = readText(headFile).trim();
    head = oidRe.test(v) ? v : v.startsWith('ref: ') ? resolveSym(v.slice(5).trim()) : null;
  }
  return { refs, head };
}

function parseVersion(s) {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

function versionAtLeast(v, min) {
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

const REV_NAME_RE = /^(?!-)(?!.*\.\.)(?!.*[\s~^:?*[\\\0])(?!.*@\{)[^\0]{1,1024}$/;

export class IsolatedStore {
  constructor(loc, root) {
    this.source = loc;
    this.root = root;
    this.dir = join(root, 'store.git');
    this.home = join(root, 'home');
    this.emptyConfig = join(root, 'empty-config');
    this.noHooks = join(root, 'no-hooks');
    this.noAttributes = join(root, 'no-attributes');
    this.disposed = false;
    this._refs = null;
  }

  static create(repoPath) {
    const loc = locateSource(repoPath);
    if (loc.reftable) throw new StoreError('REFTABLE_UNSUPPORTED', 'reftable ref storage is not supported');
    const alt = fwd(resolve(loc.objectsDir));
    if (/[\r\n]/.test(alt) || alt.startsWith('"') || alt.startsWith('#')) {
      throw new StoreError('UNSAFE_PATH', 'source object path cannot be written to an alternates file safely');
    }
    const root = mkdtempSync(join(tmpdir(), 'mergetree-queue-'));
    const store = new IsolatedStore(loc, root);
    try {
      mkdirSync(store.home);
      mkdirSync(store.noHooks);
      writeFileSync(store.emptyConfig, '');
      writeFileSync(store.noAttributes, '');
      const ver = store.rawGit(['version'], { noGitDir: true }).stdout.toString();
      const v = parseVersion(ver);
      if (!v || !versionAtLeast(v, MIN_GIT_VERSION)) {
        throw new StoreError('GIT_TOO_OLD', `Git ${MIN_GIT_VERSION.join('.')} or newer is required (found ${ver.trim()})`);
      }
      store.gitVersion = v.join('.');
      const initArgs = ['init', '--bare', '--quiet', '--template=', `--object-format=${loc.objectFormat}`, store.dir];
      store.rawGit(initArgs, { noGitDir: true });
      const q = (p) => `"${fwd(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      appendFileSync(
        join(store.dir, 'config'),
        [
          '[core]',
          '\tbare = true',
          `\thooksPath = ${q(store.noHooks)}`,
          `\tattributesFile = ${q(store.noAttributes)}`,
          '\tfsmonitor = false',
          '\tlogAllRefUpdates = false',
          '[gc]',
          '\tauto = 0',
          '[maintenance]',
          '\tauto = false',
          '',
        ].join('\n'),
      );
      mkdirSync(join(store.dir, 'objects', 'info'), { recursive: true });
      writeFileSync(join(store.dir, 'objects', 'info', 'alternates'), `${alt}\n`);
      writeFileSync(join(store.dir, 'HEAD'), 'ref: refs/mergetree-queue/unborn\n');
    } catch (err) {
      store.dispose();
      throw err;
    }
    return store;
  }

  env() {
    const env = {};
    for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
    Object.assign(env, {
      HOME: this.home,
      USERPROFILE: this.home,
      XDG_CONFIG_HOME: this.home,
      LC_ALL: 'C',
      LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: this.emptyConfig,
      GIT_CONFIG_SYSTEM: this.emptyConfig,
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_DIR: this.dir,
    });
    return env;
  }

  configArgs() {
    return [
      '--no-replace-objects',
      '-c', 'core.bare=true',
      '-c', `core.hooksPath=${fwd(this.noHooks)}`,
      '-c', `core.attributesFile=${fwd(this.noAttributes)}`,
      '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false',
      '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false',
      '-c', 'merge.renormalize=false',
      '-c', 'diff.external=',
      '-c', 'protocol.allow=never',
    ];
  }

  rawGit(args, { input, okCodes = [0], noGitDir = false } = {}) {
    if (this.disposed) throw new StoreError('DISPOSED', 'store already disposed');
    const env = this.env();
    if (noGitDir) delete env.GIT_DIR;
    const r = spawnSync('git', [...this.configArgs(), ...args], {
      cwd: this.root,
      env,
      input,
      maxBuffer: 1 << 30,
      windowsHide: true,
    });
    if (r.error) throw new StoreError('GIT_SPAWN_FAILED', `could not run git: ${r.error.message}`);
    if (!okCodes.includes(r.status)) {
      throw new StoreError('GIT_FAILED', `git ${args[0]} exited with ${r.status}`, {
        status: r.status,
        stderr: r.stderr.toString().trim().slice(0, 2000),
      });
    }
    return r;
  }

  git(args, opts) {
    return this.rawGit(args, opts);
  }

  refs() {
    if (!this._refs) this._refs = readSourceRefs(this.source);
    return this._refs;
  }

  /**
   * Resolve a branch name, ref name or object id (as Git's DWIM rules do for
   * refs) to a commit id. Revision expressions (~, ^, :, .., @{}) are refused.
   */
  resolveCommit(name) {
    if (typeof name !== 'string' || !REV_NAME_RE.test(name)) {
      throw new StoreError('INVALID_REVISION', `not a plain ref name or object id: ${JSON.stringify(name)}`);
    }
    const { refs, head } = this.refs();
    let oid = null;
    if (name === 'HEAD') oid = head;
    else {
      for (const cand of [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]) {
        if (refs.has(cand)) {
          oid = refs.get(cand);
          break;
        }
      }
    }
    if (!oid && /^[0-9a-fA-F]{4,64}$/.test(name)) oid = name.toLowerCase();
    if (!oid) throw new StoreError('UNKNOWN_REVISION', `unknown revision ${JSON.stringify(name)}`);
    const r = this.rawGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${oid}^{commit}`], { okCodes: [0, 1, 128] });
    const out = r.stdout.toString().trim();
    if (r.status !== 0 || !OID_RE[this.source.objectFormat].test(out)) {
      throw new StoreError('UNKNOWN_REVISION', `${JSON.stringify(name)} does not name a commit`);
    }
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export function createIsolatedStore(repoPath) {
  return IsolatedStore.create(repoPath);
}

/** Run `fn(store)` with a fresh store and always dispose it. */
export function withIsolatedStore(repoPath, fn) {
  const store = IsolatedStore.create(repoPath);
  try {
    return fn(store);
  } finally {
    store.dispose();
  }
}
