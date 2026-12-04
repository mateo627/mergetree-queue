import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  planMergeMatrix,
  parseBatchOutput,
  parseSingleOutput,
  MergeTreeParseError,
  attestLanding,
  verifyReceipt,
  CasStore,
  CasError,
  canonicalJson,
  compileGlob,
  globMatch,
  GlobError,
} from '../src/index.mjs';
import { buildRepo, fingerprint, fwd, git, lines, scratch, testEnv } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'src', 'cli.mjs');
const WORKER = join(HERE, 'fixtures', 'cas-worker.mjs');
const CANARY = join(HERE, 'fixtures', 'canary.mjs');
const cleanup = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const track = (d) => {
  cleanup.push(d);
  return d;
};

// ---------------------------------------------------------------------------
// Fixture: 15 branches off main. Expected conflicts:
//   b00, b01, b02 rewrite line 1 of shared/conf.txt differently
//   b05, b06      rewrite line 5 differently
//   b10, b11      add x/new.txt with different contents (add/add)
// every other branch only adds its own file.
// ---------------------------------------------------------------------------
const BRANCHES = Array.from({ length: 15 }, (_, i) => `b${String(i).padStart(2, '0')}`);

function buildMatrixRepo() {
  const commits = [{ ref: 'refs/heads/main', mark: 1, files: { 'shared/conf.txt': lines(10), 'README.md': 'fixture\n' } }];
  BRANCHES.forEach((b, i) => {
    const files = { [`own/${b}.txt`]: `${b}\n` };
    if (i <= 2) files['shared/conf.txt'] = lines(10, { 1: `first line by ${b}` });
    if (i === 5 || i === 6) files['shared/conf.txt'] = lines(10, { 5: `fifth line by ${b}` });
    if (i === 10 || i === 11) files['x/new.txt'] = `created by ${b}\n`;
    commits.push({ ref: `refs/heads/${b}`, mark: 10 + i, from: 1, files });
  });
  commits.push({ ref: 'refs/heads/orphan', mark: 50, files: { 'unrelated.txt': 'no shared history\n' } });
  commits.push({ ref: 'refs/heads/main-next', mark: 51, from: 1, files: { 'shared/conf.txt': lines(10, { 1: 'first line on main-next' }) } });
  return buildRepo(commits, { resets: [{ ref: 'refs/heads/b13-alias', from: 23 }, { ref: 'refs/tags/v1', from: 1 }] });
}

describe('merge matrix planner', () => {
  let repo;
  before(() => {
    repo = buildMatrixRepo();
    track(repo.dir);
  });

  test('plans 15 branches / 105 pairs with zero bytes written to the source repository', () => {
    const fpBefore = fingerprint(repo.dir);
    const plan = planMergeMatrix({ repo: repo.dir, branches: [...BRANCHES, 'b03'] });
    const fpAfter = fingerprint(repo.dir);
    assert.equal(fpAfter, fpBefore, 'source repository changed');

    assert.equal(plan.branches.length, 15);
    assert.equal(plan.duplicateNamesRemoved, 1);
    assert.equal(plan.namePairs, 105);
    assert.equal(plan.uniqueMerges, 105);
    assert.equal(plan.mergeMode, 'batch');
    assert.deepEqual(plan.conflictBuckets, [['b00', 'b01', 'b02'], ['b05', 'b06'], ['b10', 'b11']]);
    assert.deepEqual(plan.parallel, ['b03', 'b04', 'b07', 'b08', 'b09', 'b12', 'b13', 'b14']);

    const conflicting = plan.pairs.filter((p) => p.status !== 'clean').map((p) => `${p.a}-${p.b}`);
    assert.deepEqual(conflicting, ['b00-b01', 'b00-b02', 'b01-b02', 'b05-b06', 'b10-b11']);
    const addAdd = plan.pairs.find((p) => p.a === 'b10' && p.b === 'b11');
    assert.deepEqual(addAdd.conflictedPaths, ['x/new.txt']);
    assert.ok(addAdd.conflictTypes.length > 0 && addAdd.conflictTypes.every((t) => t.startsWith('CONFLICT')), JSON.stringify(addAdd.conflictTypes));

    // Lanes cover every branch once and never hold a conflicting pair.
    const conflictSet = new Set(conflicting);
    assert.deepEqual(plan.lanes.flat().sort(), [...BRANCHES].sort());
    for (const lane of plan.lanes) {
      for (const a of lane) for (const b of lane) assert.ok(!conflictSet.has(`${a}-${b}`), `lane holds ${a}-${b}`);
    }
    assert.equal(plan.lanes.length, 3);
  });

  test('per-pair mode gives the same answer as the batched mode', () => {
    const a = planMergeMatrix({ repo: repo.dir, branches: BRANCHES });
    const b = planMergeMatrix({ repo: repo.dir, branches: BRANCHES, batch: false });
    assert.equal(b.mergeMode, 'single');
    assert.deepEqual(b.pairs, a.pairs);
    assert.deepEqual(b.conflictBuckets, a.conflictBuckets);
  });

  test('pairs are deduplicated by commit id', () => {
    const plan = planMergeMatrix({ repo: repo.dir, branches: ['b13', 'b13-alias', 'b12'] });
    assert.equal(plan.namePairs, 3);
    assert.equal(plan.uniqueMerges, 1);
    assert.equal(plan.pairs[0].identical, true);
    assert.equal(plan.pairs[0].status, 'clean');
  });

  test('a pair that cannot be merged is an error and is serialized (fail closed)', () => {
    const plan = planMergeMatrix({ repo: repo.dir, branches: ['b03', 'orphan', 'b04'] });
    assert.equal(plan.mergeMode, 'single', 'batch must fall back when git refuses one pair');
    const bad = plan.pairs.filter((p) => p.status === 'error').map((p) => `${p.a}-${p.b}`);
    assert.deepEqual(bad, ['b03-orphan', 'orphan-b04']);
    assert.match(plan.pairs.find((p) => p.status === 'error').error, /unrelated histories/);
    assert.deepEqual(plan.conflictBuckets, [['b03', 'orphan', 'b04']]);
    assert.deepEqual(plan.parallel, []);
  });

  test('branches that conflict with the base are blocked', () => {
    const plan = planMergeMatrix({ repo: repo.dir, base: 'main-next', branches: ['b00', 'b03', 'b05'] });
    assert.deepEqual(plan.blockedByBase, ['b00']);
    assert.deepEqual(plan.parallel, ['b03', 'b05']);
  });

  test('names resolve like git (tags, full refs, ids) and revision expressions are refused', () => {
    const plan = planMergeMatrix({ repo: repo.dir, branches: ['v1', 'refs/heads/b03', repo.oid(14).slice(0, 12)] });
    assert.deepEqual(plan.branches.map((b) => b.commit), [repo.oid(1), repo.oid(13), repo.oid(14)]);
    for (const bad of ['b03~1', 'b03^', 'main..b03', '-x', 'HEAD@{1}', 'a b', 'b03:x']) {
      assert.throws(() => planMergeMatrix({ repo: repo.dir, branches: [bad] }), (e) => e.code === 'INVALID_REVISION', bad);
    }
    assert.throws(() => planMergeMatrix({ repo: repo.dir, branches: ['nosuch'] }), (e) => e.code === 'UNKNOWN_REVISION');
  });

  test('inherited GIT_* environment cannot redirect writes into the source', () => {
    const fpBefore = fingerprint(repo.dir);
    const objects = join(repo.dir, '.git', 'objects');
    const r = spawnSync(process.execPath, [CLI, 'plan', '--repo', repo.dir, 'b00', 'b01', 'b05'], {
      env: {
        ...process.env,
        GIT_DIR: join(repo.dir, '.git'),
        GIT_OBJECT_DIRECTORY: objects,
        GIT_INDEX_FILE: join(repo.dir, '.git', 'index'),
        GIT_CONFIG_PARAMETERS: "'core.hookspath'='/nonexistent'",
      },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).conflictBuckets, [['b00', 'b01']]);
    assert.equal(fingerprint(repo.dir), fpBefore, 'source repository changed');
  });
});

describe('merge-tree output parser (fail closed)', () => {
  const T = 'a'.repeat(40);
  const ok = Buffer.from(`0\0${T}\0f.txt\0\x001\0f.txt\0CONFLICT (contents)\0CONFLICT (content): Merge conflict in f.txt\n\0\x001\0${T}\0\0\0`);

  test('accepts the documented format', () => {
    const r = parseBatchOutput(ok, 2);
    assert.equal(r[0].clean, false);
    assert.deepEqual(r[0].conflictedPaths, ['f.txt']);
    assert.equal(r[0].messages[0].type, 'CONFLICT (contents)');
    assert.equal(r[1].clean, true);
    assert.equal(parseSingleOutput(Buffer.from(`${T}\0\0`), 0).clean, true);
  });

  test('refuses malformed output', () => {
    const bad = [
      [`2\0${T}\0\0\0`, 1, 'unknown status'],
      [`1\0${T}\0\0\0extra\0`, 1, 'trailing fields'],
      [`1\0nothex\0\0\0`, 1, 'bad tree id'],
      [`1\0${T}\0f.txt\0\0\0`, 1, 'clean merge with conflicted files'],
      [`0\0${T}\0f.txt\0`, 1, 'truncated'],
      [`1\0${T}\0\0\0`, 2, 'fewer results than requested'],
      [`1\0${T}\0\0x\0f\0t\0m\0\0`, 1, 'bad path count'],
      [`1\0${T}\0\0\0`.slice(0, -1), 1, 'missing final NUL'],
    ];
    for (const [s, n, why] of bad) assert.throws(() => parseBatchOutput(Buffer.from(s), n), MergeTreeParseError, why);
    assert.throws(() => parseSingleOutput(Buffer.from(`${T}\0\0`), 128), MergeTreeParseError);
    assert.throws(() => parseSingleOutput(Buffer.from(`${T}\0x.txt\0\0`), 0), MergeTreeParseError);
  });
});

describe('hostile repository', () => {
  test('merge drivers, hooks and fsmonitor configured in the source never run', () => {
    const work = track(scratch('mtq-hostile-'));
    const canaryFile = join(work, 'canary.txt');
    const hooks = join(work, 'hooks');
    mkdirSync(hooks);
    const run = `node "${fwd(CANARY)}" "${fwd(canaryFile)}"`;
    for (const h of ['pre-commit', 'post-commit', 'post-checkout', 'post-merge', 'pre-merge-commit', 'reference-transaction', 'pre-auto-gc', 'fsmonitor']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\n${run} hook-${h}\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    const repo = buildRepo(
      [
        { ref: 'refs/heads/main', mark: 1, files: { '.gitattributes': '* merge=evil\n', 'shared.txt': lines(5) } },
        { ref: 'refs/heads/h1', mark: 2, from: 1, files: { 'shared.txt': lines(5, { 1: 'h1' }) } },
        { ref: 'refs/heads/h2', mark: 3, from: 1, files: { 'shared.txt': lines(5, { 1: 'h2' }) } },
        { ref: 'refs/heads/h3', mark: 4, from: 2, files: { 'docs.md': 'x\n' } },
      ],
      { dir: join(work, 'source') },
    );
    git(repo.dir, ['config', 'merge.evil.driver', `${run} merge-driver %O %A %B`]);
    git(repo.dir, ['config', 'core.hooksPath', fwd(hooks)]);
    git(repo.dir, ['config', 'core.fsmonitor', fwd(join(hooks, 'fsmonitor'))]);

    // Positive control: in a copy, ordinary git really does run the driver and hooks.
    const control = join(work, 'control');
    cpSync(repo.dir, control, { recursive: true });
    git(control, ['checkout', '-q', 'h1']);
    git(control, ['merge', '--no-edit', 'h2'], { ok: [0, 1] });
    git(control, ['merge', '--abort'], { ok: [0, 128] });
    git(control, ['commit', '-q', '--allow-empty', '-m', 'control']);
    const fired = readFileSync(canaryFile, 'utf8');
    assert.match(fired, /merge-driver/, 'positive control: merge driver did not run');
    assert.match(fired, /hook-pre-commit/, 'positive control: hook did not run');
    rmSync(canaryFile);

    // The tools under test, on the original repository.
    const fpBefore = fingerprint(repo.dir);
    const plan = planMergeMatrix({ repo: repo.dir, base: 'main', branches: ['h1', 'h2', 'h3'] });
    // h3 is built on h1, so it conflicts with h2 as well.
    assert.deepEqual(plan.conflictBuckets, [['h1', 'h2', 'h3']]);
    assert.equal(plan.pairs.find((p) => p.a === 'h1' && p.b === 'h2').status, 'conflict');
    const att = attestLanding({ repo: repo.dir, approved: repo.oid(2), candidate: 'h3', allow: ['*.md'] });
    assert.equal(att.ok, true, JSON.stringify(att.refusals));
    assert.equal(existsSync(canaryFile), false, `canary fired: ${existsSync(canaryFile) ? readFileSync(canaryFile, 'utf8') : ''}`);
    assert.equal(fingerprint(repo.dir), fpBefore, 'source repository changed');
  });
});

describe('landing attestor', () => {
  let repo;
  before(() => {
    repo = buildRepo([
      { ref: 'refs/heads/main', mark: 1, files: { 'docs/a.md': 'a\n', 'src/x.js': 'const x = 1;\n', 'README.md': 'r\n' } },
      { ref: 'refs/heads/main', mark: 2, from: 1, files: { 'README.md': 'r2\n' } },
      { ref: 'refs/heads/good', mark: 3, from: 2, files: { 'docs/a.md': 'a2\n', 'docs/guide/b.md': 'b\n' } },
      { ref: 'refs/heads/good', mark: 4, from: 3, files: { 'docs/a.md': 'a3\n' } },
      { ref: 'refs/heads/bad', mark: 5, from: 2, files: { 'docs/a.md': 'a2\n', 'src/x.js': 'const x = 2;\n' } },
      { ref: 'refs/heads/feature', mark: 6, from: 1, files: { 'docs/c.md': 'c\n' } },
      { ref: 'refs/heads/swapped', mark: 7, from: 6, merges: [2], files: {} },
      // fast-import starts a merge from its first parent's tree, so the merged file is listed.
      { ref: 'refs/heads/proper-merge', mark: 8, from: 2, merges: [6], files: { 'docs/c.md': 'c\n' } },
    ]);
    track(repo.dir);
  });
  const approved = () => repo.oid(2);

  test('clean in-scope commits produce a sealed receipt, without touching the source', () => {
    const fpBefore = fingerprint(repo.dir);
    const r = attestLanding({ repo: repo.dir, approved: approved(), candidate: 'good', allow: ['docs/**'] });
    assert.equal(fingerprint(repo.dir), fpBefore);
    assert.equal(r.ok, true, JSON.stringify(r.refusals));
    assert.deepEqual(r.receipt.firstParentChain.map((c) => c.commit), [repo.oid(3), repo.oid(4)]);
    assert.deepEqual(r.receipt.changes.map((c) => [c.path, c.status, c.matchedGlob]), [
      ['docs/a.md', 'M', 'docs/**'],
      ['docs/guide/b.md', 'A', 'docs/**'],
    ]);
    assert.match(r.seal, /^[0-9a-f]{64}$/);
    assert.equal(verifyReceipt(r), true);
    const forged = structuredClone(r.receipt);
    forged.changes[0].path = 'src/x.js';
    assert.equal(verifyReceipt({ receipt: forged, seal: r.seal }), false);
  });

  test('a merge with the approved commit as first parent is accepted', () => {
    const r = attestLanding({ repo: repo.dir, approved: approved(), candidate: 'proper-merge', allow: ['docs/**'] });
    assert.equal(r.ok, true, JSON.stringify(r.refusals));
    assert.deepEqual(r.receipt.changes.map((c) => c.path), ['docs/c.md']);
  });

  test('a one-byte edit outside the allowed globs is refused', () => {
    const r = attestLanding({ repo: repo.dir, approved: approved(), candidate: 'bad', allow: ['docs/**'] });
    assert.equal(r.ok, false);
    assert.equal(r.refusals[0].code, 'OUT_OF_SCOPE_CHANGE');
    assert.deepEqual(r.refusals[0].paths, ['src/x.js']);
  });

  test('wrong first parent is refused', () => {
    const r = attestLanding({ repo: repo.dir, approved: approved(), candidate: 'swapped', allow: ['**'] });
    assert.equal(r.ok, false);
    assert.equal(r.refusals[0].code, 'FIRST_PARENT_MISMATCH');
    assert.equal(r.refusals[0].itsFirstParent, repo.oid(1));
  });

  test('candidates that are not descendants, or no change, are refused', () => {
    assert.equal(attestLanding({ repo: repo.dir, approved: approved(), candidate: repo.oid(1), allow: ['**'] }).refusals[0].code, 'NOT_A_DESCENDANT');
    assert.equal(attestLanding({ repo: repo.dir, approved: approved(), candidate: 'main', allow: ['**'] }).refusals[0].code, 'NO_CHANGES');
    assert.equal(attestLanding({ repo: repo.dir, approved: approved(), candidate: 'good', allow: ['**'], maxCommits: 1 }).refusals[0].code, 'TOO_MANY_COMMITS');
    assert.equal(attestLanding({ repo: repo.dir, approved: 'f'.repeat(40), candidate: 'good', allow: ['**'] }).refusals[0].code, 'APPROVED_NOT_FOUND');
    assert.throws(() => attestLanding({ repo: repo.dir, approved: 'main', candidate: 'good', allow: ['**'] }), /full lowercase commit id/);
  });

  test('shallow clones are refused', () => {
    const shallow = track(scratch('mtq-shallow-'));
    git(shallow, ['clone', '-q', '--depth', '1', '--branch', 'good', pathToFileURL(repo.dir).href, 'clone']);
    const dir = join(shallow, 'clone');
    const head = git(dir, ['rev-parse', 'HEAD']);
    const r = attestLanding({ repo: dir, approved: head, candidate: head, allow: ['**'] });
    assert.equal(r.refusals[0].code, 'SHALLOW_CLONE');
  });

  test('grafts are refused', () => {
    const copy = track(scratch('mtq-grafts-'));
    cpSync(repo.dir, copy, { recursive: true });
    mkdirSync(join(copy, '.git', 'info'), { recursive: true });
    writeFileSync(join(copy, '.git', 'info', 'grafts'), `${repo.oid(5)} ${repo.oid(2)}\n`);
    const r = attestLanding({ repo: copy, approved: approved(), candidate: 'good', allow: ['**'] });
    assert.equal(r.refusals[0].code, 'GRAFTS_PRESENT');
  });
});

describe('globs', () => {
  const m = (g, p) => globMatch(compileGlob(g), p);
  test('matching rules', () => {
    assert.ok(m('docs/**', 'docs/a.md'));
    assert.ok(m('docs/**', 'docs/x/y/z.md'));
    assert.ok(!m('docs/**', 'docs'));
    assert.ok(!m('docs/**', 'xdocs/a.md'));
    assert.ok(m('**/*.md', 'a.md'));
    assert.ok(m('**/*.md', 'x/y/a.md'));
    assert.ok(!m('**/*.md', 'x/y/a.mdx'));
    assert.ok(m('src/*.js', 'src/a.js'));
    assert.ok(!m('src/*.js', 'src/a/b.js'));
    assert.ok(m('a/**/b', 'a/b'));
    assert.ok(m('a/**/b', 'a/x/y/b'));
    assert.ok(!m('a/**/b', 'a/xb'));
    assert.ok(m('file?.txt', 'file1.txt'));
    assert.ok(!m('file?.txt', 'file/.txt'));
    assert.ok(!m('*.md', 'docs/a.md'));
  });

  test('hostile patterns stay fast', () => {
    const t0 = performance.now();
    assert.ok(!m(`${'*a'.repeat(200)}b`, 'a'.repeat(4000)));
    assert.ok(performance.now() - t0 < 2000);
  });

  test('unsupported syntax is refused', () => {
    for (const bad of ['', '/abs', '!neg', 'a/[bc]', 'a/{b,c}', 'a\\b', 'a//b', 'a/../b', './a', 'a**b', 'a/**b']) {
      assert.throws(() => compileGlob(bad), GlobError, bad);
    }
  });
});

describe('casref', () => {
  test('canonical JSON: key order does not change the hash; lossy values are refused', () => {
    const dir = track(scratch('mtq-cas-'));
    const s = CasStore.open(dir);
    assert.equal(s.put({ b: 1, a: [true, null, 'x'] }), s.put({ a: [true, null, 'x'], b: 1 }));
    assert.equal(canonicalJson({ b: 1, a: { d: -0, c: 1.5 } }), '{"a":{"c":1.5,"d":0},"b":1}');
    for (const bad of [{ a: undefined }, { a: NaN }, { a: new Date(0) }, [1, , 3], { a: 1n }]) {
      assert.throws(() => s.put(bad), /canonical|non-finite|unsupported|undefined|sparse/i);
    }
  });

  test('a one-byte corruption is detected on read and blocks CAS to it', async () => {
    const dir = track(scratch('mtq-cas-'));
    const s = CasStore.open(dir);
    const h = s.put({ hello: 'world', n: 42 });
    const p = join(dir, 'objects', h.slice(0, 2), h.slice(2));
    const bytes = readFileSync(p);
    bytes[bytes.indexOf('4')] = '5'.charCodeAt(0);
    writeFileSync(p, bytes);
    assert.throws(() => s.get(h), (e) => e instanceof CasError && e.code === 'TAMPERED');
    await assert.rejects(s.cas('main', null, h), (e) => e.code === 'TAMPERED');
    assert.throws(() => s.put({ hello: 'world', n: 42 }), (e) => e.code === 'TAMPERED');
  });

  test('compare-and-swap semantics', async () => {
    const s = CasStore.open(track(scratch('mtq-cas-')));
    const h1 = s.put({ v: 1 });
    const h2 = s.put({ v: 2 });
    assert.deepEqual(await s.cas('q', null, h1), { ok: true, previous: null, current: h1, gen: 1 });
    assert.deepEqual(await s.cas('q', null, h2), { ok: false, code: 'MISMATCH', expected: null, actual: h1, gen: 1 });
    assert.equal((await s.cas('q', h1, h2)).gen, 2);
    assert.deepEqual(s.readRef('q'), { gen: 2, hash: h2 });
    assert.equal(s.readRef('other'), null);
    assert.throws(() => s.get('../../etc/passwd'), (e) => e.code === 'INVALID_HASH');
    await assert.rejects(s.cas('../x', null, h1), (e) => e.code === 'INVALID_SCOPE');
    await assert.rejects(s.cas('q', h2, 'f'.repeat(64)), (e) => e.code === 'NOT_FOUND');
  });

  test('concurrent multi-process CAS race loses no updates', async () => {
    const dir = track(scratch('mtq-race-'));
    CasStore.open(dir);
    const WORKERS = 6;
    const EACH = 25;
    const runs = await Promise.all(
      Array.from({ length: WORKERS }, () =>
        new Promise((res, rej) => {
          const c = spawn(process.execPath, [WORKER, dir, 'counter', String(EACH)], { stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          c.stdout.on('data', (d) => (out += d));
          c.stderr.on('data', (d) => (err += d));
          c.on('close', (code) => (code === 0 ? res(JSON.parse(out)) : rej(new Error(`worker exited ${code}: ${err}`))));
        }),
      ),
    );
    const s = CasStore.open(dir);
    const ref = s.readRef('counter');
    assert.equal(s.get(ref.hash).count, WORKERS * EACH, 'lost updates');
    assert.equal(ref.gen, WORKERS * EACH);
    assert.equal(runs.reduce((n, r) => n + r.done, 0), WORKERS * EACH);
    assert.ok(runs.reduce((n, r) => n + r.mismatches, 0) > 0, 'race did not produce contention');
  });

  test('a lock left by a dead process is recovered; a live owner is respected', async () => {
    const dir = track(scratch('mtq-lock-'));
    const s = CasStore.open(dir, { lockTimeoutMs: 1500 });
    const h = s.put({ v: 1 });
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const lockFile = join(dir, 'locks', 'q.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: Number(dead.stdout), host: hostname(), nonce: 'stale', t: 0 }));
    assert.equal((await s.cas('q', null, h)).ok, true);
    assert.equal(existsSync(lockFile), false);

    const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: live.pid, host: hostname(), nonce: 'live', t: Date.now() }));
      const h2 = s.put({ v: 2 });
      await assert.rejects(s.cas('q', h, h2), (e) => e.code === 'LOCK_TIMEOUT');
      live.kill();
      await new Promise((r) => live.on('exit', r));
      assert.equal((await s.cas('q', h, h2)).ok, true);
    } finally {
      live.kill();
    }
  });

  test('a symlinked or junctioned store root is refused', () => {
    const base = track(scratch('mtq-link-'));
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => CasStore.open(link), (e) => e.code === 'SYMLINK_REFUSED');
    const store2 = join(base, 'store2');
    mkdirSync(store2);
    symlinkSync(real, join(store2, 'objects'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => CasStore.open(store2), (e) => e.code === 'SYMLINK_REFUSED');
  });
});

describe('CLI', () => {
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8', env: testEnv() });

  test('plan, attest refusal, cas-put / cas-cas / cas-get', () => {
    const repo = buildRepo([
      { ref: 'refs/heads/main', mark: 1, files: { 'a.txt': lines(3) } },
      { ref: 'refs/heads/x', mark: 2, from: 1, files: { 'a.txt': lines(3, { 1: 'x' }) } },
      { ref: 'refs/heads/y', mark: 3, from: 1, files: { 'a.txt': lines(3, { 1: 'y' }) } },
    ]);
    track(repo.dir);
    const plan = run(['plan', '--repo', repo.dir, 'x', 'y']);
    assert.equal(plan.status, 0, plan.stderr);
    assert.deepEqual(JSON.parse(plan.stdout).conflictBuckets, [['x', 'y']]);

    const att = run(['attest', '--repo', repo.dir, '--approved', repo.oid(1), '--candidate', 'x', '--allow', 'docs/**']);
    assert.equal(att.status, 2);
    assert.equal(JSON.parse(att.stdout).refusals[0].code, 'OUT_OF_SCOPE_CHANGE');

    const store = track(scratch('mtq-cli-cas-'));
    const put = run(['cas-put', '--store', store], '{"b":2,"a":1}');
    assert.equal(put.status, 0, put.stderr);
    const { hash } = JSON.parse(put.stdout);
    assert.equal(run(['cas-cas', '--store', store, '--scope', 's', '--expected', 'none', '--new', hash]).status, 0);
    assert.equal(run(['cas-cas', '--store', store, '--scope', 's', '--expected', 'none', '--new', hash]).status, 2);
    assert.deepEqual(JSON.parse(run(['cas-get', '--store', store, hash]).stdout).value, { a: 1, b: 2 });
    const err = run(['cas-get', '--store', store, 'nothex']);
    assert.equal(err.status, 1);
    assert.equal(JSON.parse(err.stdout).error.code, 'INVALID_HASH');
    assert.equal(run(['bogus']).status, 64);
  });
});
