// Read-only merge-conflict matrix planner.
//
// Every unordered pair of distinct branch tips is merged in memory with
// `git merge-tree --write-tree` inside an isolated store (see
// isolated-store.mjs). Pairs are deduplicated by commit id, all pairs run in
// one batched `--stdin -z --messages` invocation, and if that batch fails or
// its output does not parse exactly, each pair is retried on its own. Any
// pair that still cannot be merged is classified as an error and treated as
// a conflict (fail closed).

import { IsolatedStore, StoreError } from './isolated-store.mjs';

export class MergeTreeParseError extends Error {
  constructor(message) {
    super(`unexpected merge-tree output: ${message}`);
    this.name = 'MergeTreeParseError';
    this.code = 'MALFORMED_MERGE_TREE_OUTPUT';
  }
}

const TREE_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const COUNT_RE = /^(?:0|[1-9][0-9]{0,6})$/;

function take(fields, i, what) {
  if (i >= fields.length) throw new MergeTreeParseError(`truncated before ${what}`);
  return fields[i];
}

// Parses "<tree>NUL<path>NUL...NUL<messages>" starting at fields[i].
// Messages end at an empty field (batched form) or at the end (single form).
function parseOneMerge(fields, i, batched) {
  const tree = take(fields, i++, 'tree id');
  if (!TREE_RE.test(tree)) throw new MergeTreeParseError(`bad tree id ${JSON.stringify(tree.slice(0, 80))}`);
  const conflictedPaths = [];
  for (;;) {
    const f = take(fields, i++, 'conflicted file list');
    if (f === '') break;
    conflictedPaths.push(f);
  }
  const messages = [];
  for (;;) {
    if (!batched && i === fields.length) break;
    const f = take(fields, i++, 'message record');
    if (f === '') {
      if (batched) break;
      throw new MergeTreeParseError('empty message record');
    }
    if (!COUNT_RE.test(f)) throw new MergeTreeParseError(`bad path count ${JSON.stringify(f.slice(0, 80))}`);
    const n = Number(f);
    const paths = [];
    for (let k = 0; k < n; k++) paths.push(take(fields, i++, 'message path'));
    const type = take(fields, i++, 'message type');
    const message = take(fields, i++, 'message text');
    if (type === '') throw new MergeTreeParseError('empty message type');
    messages.push({ paths, type, message: message.replace(/\n$/, '') });
  }
  return { next: i, tree, conflictedPaths, messages };
}

function splitFields(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const fields = s.split('\0');
  if (fields.pop() !== '') throw new MergeTreeParseError('output does not end with NUL');
  return fields;
}

/** Strictly parse `git merge-tree --write-tree --stdin -z --messages --name-only` output. */
export function parseBatchOutput(buf, expected) {
  const fields = splitFields(buf);
  const results = [];
  let i = 0;
  while (results.length < expected) {
    const status = take(fields, i++, 'merge status');
    if (status !== '0' && status !== '1') throw new MergeTreeParseError(`bad merge status ${JSON.stringify(status.slice(0, 80))}`);
    const r = parseOneMerge(fields, i, true);
    i = r.next;
    const clean = status === '1';
    if (clean && r.conflictedPaths.length) throw new MergeTreeParseError('clean merge lists conflicted files');
    results.push({ clean, tree: r.tree, conflictedPaths: r.conflictedPaths, messages: r.messages });
  }
  if (i !== fields.length) throw new MergeTreeParseError(`${fields.length - i} unexpected trailing fields`);
  return results;
}

/** Strictly parse single-pair `git merge-tree --write-tree -z --messages --name-only` output. */
export function parseSingleOutput(buf, exitCode) {
  if (exitCode !== 0 && exitCode !== 1) throw new MergeTreeParseError(`exit code ${exitCode}`);
  const fields = splitFields(buf);
  const r = parseOneMerge(fields, 0, false);
  const clean = exitCode === 0;
  if (clean && r.conflictedPaths.length) throw new MergeTreeParseError('clean merge lists conflicted files');
  return { clean, tree: r.tree, conflictedPaths: r.conflictedPaths, messages: r.messages };
}

const BASE_ARGS = ['merge-tree', '--write-tree', '-z', '--messages', '--name-only'];

function summarize(res) {
  return {
    status: res.clean ? 'clean' : 'conflict',
    tree: res.tree,
    conflictedPaths: res.conflictedPaths,
    conflictTypes: [...new Set(res.messages.map((m) => m.type).filter((t) => t.startsWith('CONFLICT')))],
  };
}

function mergePairs(store, pairs, { batch = true } = {}) {
  const out = new Map();
  let mode = 'single';
  if (batch && pairs.length) {
    try {
      const input = pairs.map(([a, b]) => `${a} ${b}\n`).join('');
      const r = store.git([...BASE_ARGS, '--stdin'], { input, okCodes: [0, 1, 128, 129] });
      if (r.status === 0) {
        const parsed = parseBatchOutput(r.stdout, pairs.length);
        pairs.forEach(([a, b], k) => out.set(`${a} ${b}`, summarize(parsed[k])));
        mode = 'batch';
      }
    } catch (err) {
      if (!(err instanceof MergeTreeParseError)) throw err;
    }
  }
  if (mode !== 'batch') {
    for (const [a, b] of pairs) {
      const r = store.git([...BASE_ARGS, a, b], { okCodes: [0, 1, 128, 129] });
      try {
        out.set(`${a} ${b}`, summarize(parseSingleOutput(r.stdout, r.status)));
      } catch (err) {
        if (!(err instanceof MergeTreeParseError)) throw err;
        out.set(`${a} ${b}`, {
          status: 'error',
          tree: null,
          conflictedPaths: [],
          conflictTypes: [],
          error: r.stderr.toString().trim().split('\n').pop().slice(0, 500) || err.message,
        });
      }
    }
  }
  return { results: out, mode };
}

/**
 * Plan landing lanes for `branches`.
 * Options: repo (path), branches (names or ids), base (optional target
 * branch: every branch is also merged with it), batch (default true).
 */
export function planMergeMatrix({ repo, branches, base = null, batch = true }) {
  if (!Array.isArray(branches) || branches.length === 0) {
    throw new StoreError('USAGE', 'at least one branch is required');
  }
  const store = IsolatedStore.create(repo);
  try {
    const names = [];
    const seen = new Set();
    let duplicateNames = 0;
    for (const b of branches) {
      if (seen.has(b)) {
        duplicateNames++;
        continue;
      }
      seen.add(b);
      names.push(b);
    }
    const tip = new Map(names.map((n) => [n, store.resolveCommit(n)]));
    const baseTip = base === null ? null : store.resolveCommit(base);

    // Deduplicate by unordered commit pair.
    const work = new Map();
    const addWork = (x, y) => {
      if (x === y) return null;
      const [a, b] = x < y ? [x, y] : [y, x];
      const key = `${a} ${b}`;
      if (!work.has(key)) work.set(key, [a, b]);
      return key;
    };
    const namePairs = [];
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        namePairs.push({ a: names[i], b: names[j], key: addWork(tip.get(names[i]), tip.get(names[j])) });
      }
    }
    const baseChecks = baseTip === null ? [] : names.map((n) => ({ branch: n, key: addWork(tip.get(n), baseTip) }));

    const { results, mode } = mergePairs(store, [...work.values()], { batch });
    const IDENTICAL = { status: 'clean', tree: null, conflictedPaths: [], conflictTypes: [], identical: true };
    const lookup = (key) => (key === null ? IDENTICAL : results.get(key));

    const pairs = namePairs.map((p) => ({ a: p.a, b: p.b, ...lookup(p.key) }));
    const baseResults = baseChecks.map((c) => ({ branch: c.branch, ...lookup(c.key) }));

    // Conflict graph: an edge for every pair that is not clean.
    const adj = new Map(names.map((n) => [n, new Set()]));
    for (const p of pairs) {
      if (p.status !== 'clean') {
        adj.get(p.a).add(p.b);
        adj.get(p.b).add(p.a);
      }
    }

    // Connected components with more than one branch must land one at a time.
    const compOf = new Map();
    const conflictBuckets = [];
    for (const n of names) {
      if (compOf.has(n) || adj.get(n).size === 0) continue;
      const comp = [];
      const stack = [n];
      compOf.set(n, comp);
      while (stack.length) {
        const x = stack.pop();
        comp.push(x);
        for (const y of adj.get(x)) {
          if (!compOf.has(y)) {
            compOf.set(y, comp);
            stack.push(y);
          }
        }
      }
      comp.sort((x, y) => names.indexOf(x) - names.indexOf(y));
      conflictBuckets.push(comp);
    }

    // Lanes: greedy colouring in input order; each lane is pairwise conflict-free.
    const lanes = [];
    for (const n of names) {
      let placed = false;
      for (const lane of lanes) {
        if (lane.every((m) => !adj.get(n).has(m))) {
          lane.push(n);
          placed = true;
          break;
        }
      }
      if (!placed) lanes.push([n]);
    }

    const blockedByBase = baseResults.filter((r) => r.status !== 'clean').map((r) => r.branch);
    return {
      schema: 'mergetree-queue/plan@1',
      objectFormat: store.source.objectFormat,
      gitVersion: store.gitVersion,
      base: base === null ? null : { name: base, commit: baseTip },
      branches: names.map((n) => ({ name: n, commit: tip.get(n) })),
      duplicateNamesRemoved: duplicateNames,
      namePairs: pairs.length,
      uniqueMerges: work.size,
      mergeMode: mode,
      parallel: names.filter((n) => adj.get(n).size === 0 && !blockedByBase.includes(n)),
      conflictBuckets,
      lanes,
      blockedByBase,
      pairs,
      baseResults,
    };
  } finally {
    store.dispose();
  }
}
