// casref: content-addressed canonical-JSON blob store with atomic
// compare-and-swap refs.
//
// Layout under the store root (which must not be a symlink or junction):
//   objects/<2 hex>/<62 hex>   immutable canonical JSON, named by SHA-256
//   refs/<scope>               {"gen":N,"hash":"<sha256>"}
//   locks/<scope>.lock         O_EXCL lock file {"pid","host","nonce","t"}
//   tmp/                       staging for atomic renames
//
// Reads re-hash every blob and refuse it on mismatch (tampering or
// corruption) and also refuse bytes that are not in canonical form.
// A CAS update takes the scope's lock (created with O_EXCL), compares the
// current hash with the expected one, re-checks that it still owns the lock,
// and renames a staged ref file into place. A lock whose owner process is
// gone (same host, PID no longer alive) is broken under a second O_EXCL
// "breaker" lock, and only if it still holds the same owner nonce.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalJson, sha256Hex } from './canonical-json.mjs';

export class CasError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'CasError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const HASH_RE = /^[0-9a-f]{64}$/;
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const HOST = hostname();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses to rename over a file another process is reading, and may
// briefly refuse reads during a rename. Retry those transient codes.
function retrying(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!TRANSIENT.has(err.code) || attempt >= 200) throw err;
      sleepSync(1 + (attempt % 10));
    }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function refuseSymlink(p, what) {
  let st;
  try {
    st = lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) throw new CasError('SYMLINK_REFUSED', `${what} is a symbolic link or junction: refusing to use it`);
  return true;
}

function ensureDir(p, what) {
  if (!refuseSymlink(p, what)) mkdirSync(p, { recursive: true });
  refuseSymlink(p, what);
  if (!statSync(p).isDirectory()) throw new CasError('NOT_A_DIRECTORY', `${what} is not a directory`);
}

function writeExclusive(path, data) {
  const fd = openSync(path, 'wx');
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

function readJsonFile(path) {
  return JSON.parse(retrying(() => readFileSync(path, 'utf8')));
}

export class CasStore {
  constructor(root, { lockTimeoutMs = 10_000, staleEmptyLockMs = 5_000 } = {}) {
    this.root = resolve(root);
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleEmptyLockMs = staleEmptyLockMs;
    ensureDir(this.root, 'store root');
    for (const d of ['objects', 'refs', 'locks', 'tmp']) ensureDir(join(this.root, d), `store ${d} directory`);
  }

  static open(root, opts) {
    return new CasStore(root, opts);
  }

  objectPath(hash) {
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) throw new CasError('INVALID_HASH', `not a SHA-256 hex digest: ${JSON.stringify(String(hash).slice(0, 80))}`);
    return join(this.root, 'objects', hash.slice(0, 2), hash.slice(2));
  }

  /** Store a JSON value; returns its SHA-256 hash. Idempotent. */
  put(value) {
    const text = canonicalJson(value);
    const hash = sha256Hex(text);
    const path = this.objectPath(hash);
    const shard = join(this.root, 'objects', hash.slice(0, 2));
    ensureDir(shard, 'object shard directory');
    if (existsSync(path)) {
      this.get(hash); // verifies the existing copy; throws TAMPERED if it is not intact
      return hash;
    }
    const tmp = join(this.root, 'tmp', `${hash}.${randomUUID()}`);
    writeExclusive(tmp, text);
    try {
      retrying(() => renameSync(tmp, path));
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      if (!existsSync(path)) throw err;
    }
    this.get(hash);
    return hash;
  }

  /** Read and verify a blob. Throws TAMPERED on any mismatch. */
  get(hash) {
    const path = this.objectPath(hash);
    if (refuseSymlink(path, `object ${hash}`) === false) throw new CasError('NOT_FOUND', `no object ${hash}`);
    const bytes = retrying(() => readFileSync(path));
    if (sha256Hex(bytes) !== hash) throw new CasError('TAMPERED', `object ${hash} does not match its hash`);
    const text = bytes.toString('utf8');
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new CasError('TAMPERED', `object ${hash} is not valid JSON`);
    }
    if (canonicalJson(value) !== text) throw new CasError('TAMPERED', `object ${hash} is not in canonical form`);
    return value;
  }

  refPath(scope) {
    if (typeof scope !== 'string' || !SCOPE_RE.test(scope)) throw new CasError('INVALID_SCOPE', `invalid scope name ${JSON.stringify(String(scope).slice(0, 80))}`);
    return join(this.root, 'refs', scope);
  }

  /** Current ref value: { gen, hash } or null when the scope has no ref. */
  readRef(scope) {
    const path = this.refPath(scope);
    if (!refuseSymlink(path, `ref ${scope}`)) return null;
    let v;
    try {
      v = readJsonFile(path);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new CasError('CORRUPT_REF', `ref ${scope} is unreadable`);
    }
    if (!v || !Number.isInteger(v.gen) || v.gen < 1 || !HASH_RE.test(v.hash)) throw new CasError('CORRUPT_REF', `ref ${scope} is malformed`);
    return { gen: v.gen, hash: v.hash };
  }

  async #acquire(scope) {
    const lockPath = join(this.root, 'locks', `${scope}.lock`);
    const me = { pid: process.pid, host: HOST, nonce: randomUUID(), t: Date.now() };
    const body = JSON.stringify(me);
    const deadline = Date.now() + this.lockTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        writeExclusive(lockPath, body);
        return { lockPath, nonce: me.nonce };
      } catch (err) {
        if (err.code !== 'EEXIST' && !TRANSIENT.has(err.code)) throw err;
      }
      this.#maybeBreakStale(lockPath);
      if (Date.now() > deadline) throw new CasError('LOCK_TIMEOUT', `timed out waiting for the lock on ${scope}`);
      await sleep(1 + Math.floor(Math.random() * Math.min(20, 2 + attempt)));
    }
  }

  #owner(lockPath) {
    try {
      return { ok: true, value: readJsonFile(lockPath) };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: false, gone: true };
      return { ok: false, gone: false };
    }
  }

  #isStale(lockPath, owner) {
    if (owner.ok) return owner.value.host === HOST && !pidAlive(owner.value.pid);
    // Unreadable (being written, or its writer died mid-write): stale only when old.
    try {
      return Date.now() - statSync(lockPath).mtimeMs > this.staleEmptyLockMs;
    } catch {
      return false;
    }
  }

  #maybeBreakStale(lockPath) {
    const seen = this.#owner(lockPath);
    if (seen.gone || !this.#isStale(lockPath, seen)) return;
    const breaker = `${lockPath}.break`;
    try {
      writeExclusive(breaker, JSON.stringify({ pid: process.pid, host: HOST }));
    } catch (err) {
      if (err.code !== 'EEXIST') return;
      // A breaker left by a dead process would block recovery forever.
      const b = this.#owner(breaker);
      if (b.ok && b.value.host === HOST && !pidAlive(b.value.pid)) {
        try {
          unlinkSync(breaker);
        } catch {
          // someone else removed it
        }
      }
      return;
    }
    try {
      const again = this.#owner(lockPath);
      const same = seen.ok ? again.ok && again.value.nonce === seen.value.nonce : !again.ok && !again.gone;
      if (same && this.#isStale(lockPath, again)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // already released
        }
      }
    } finally {
      try {
        unlinkSync(breaker);
      } catch {
        // ignore
      }
    }
  }

  #stillOwned(lock) {
    const o = this.#owner(lock.lockPath);
    return o.ok && o.value.nonce === lock.nonce;
  }

  #release(lock) {
    if (this.#stillOwned(lock)) {
      try {
        retrying(() => unlinkSync(lock.lockPath));
      } catch {
        // ignore
      }
    }
  }

  /**
   * Atomically set `scope` to `next` if it currently holds `expected`
   * (null means "the scope has no ref yet").
   * Returns { ok: true, previous, current, gen } or
   *         { ok: false, code: 'MISMATCH', expected, actual, gen }.
   */
  async cas(scope, expected, next) {
    const refPath = this.refPath(scope);
    if (expected !== null && (typeof expected !== 'string' || !HASH_RE.test(expected))) {
      throw new CasError('INVALID_HASH', 'expected must be a SHA-256 hex digest or null');
    }
    this.get(next); // the new target must exist and be intact
    const lock = await this.#acquire(scope);
    try {
      const cur = this.readRef(scope);
      const actual = cur ? cur.hash : null;
      if (actual !== expected) return { ok: false, code: 'MISMATCH', expected, actual, gen: cur ? cur.gen : 0 };
      const gen = (cur ? cur.gen : 0) + 1;
      const tmp = join(this.root, 'tmp', `ref.${scope}.${lock.nonce}`);
      writeExclusive(tmp, `${JSON.stringify({ gen, hash: next })}\n`);
      if (!this.#stillOwned(lock)) {
        unlinkSync(tmp);
        throw new CasError('LOCK_LOST', `lock on ${scope} was taken over; update not applied`);
      }
      refuseSymlink(refPath, `ref ${scope}`);
      retrying(() => renameSync(tmp, refPath));
      return { ok: true, previous: actual, current: next, gen };
    } finally {
      this.#release(lock);
    }
  }
}

export function openCasStore(root, opts) {
  return CasStore.open(root, opts);
}
