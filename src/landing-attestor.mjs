// O(changed) landing attestor.
//
// Given an approved commit (the reviewed base) and a candidate commit (what
// is about to land), it proves, using only Git plumbing inside an isolated
// store:
//
//   1. the repository is not shallow and has no grafts (history is complete
//      and not rewritten);
//   2. the approved commit is on the candidate's first-parent chain, so the
//      candidate is the approved commit plus new commits on top;
//   3. every path whose blob, mode or existence differs between the two
//      trees matches one of the allowed globs.
//
// Work is proportional to the commits and tree entries that changed:
// `rev-list --first-parent <candidate> ^<approved>` walks only new commits,
// and `diff-tree` skips identical subtrees by object id.
//
// On success it returns a receipt and its seal: the SHA-256 of the receipt's
// canonical JSON.

import { IsolatedStore, StoreError, locateSource } from './isolated-store.mjs';
import { compileGlob, firstMatch } from './glob.mjs';
import { canonicalJson, sha256Hex } from './canonical-json.mjs';

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RAW_RE = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADMTUX])$/;

function refuse(code, message, extra = {}) {
  return { ok: false, refusals: [{ code, message, ...extra }] };
}

export function parseDiffTreeRaw(buf) {
  const fields = buf.toString('utf8').split('\0');
  if (fields.pop() !== '') throw new StoreError('MALFORMED_DIFF_TREE_OUTPUT', 'diff-tree output does not end with NUL');
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const m = RAW_RE.exec(fields[i]);
    const path = fields[i + 1];
    if (!m || path === undefined || path === '') {
      throw new StoreError('MALFORMED_DIFF_TREE_OUTPUT', `unexpected diff-tree record ${JSON.stringify(String(fields[i]).slice(0, 120))}`);
    }
    changes.push({ path, status: m[5], oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4] });
  }
  return changes;
}

/**
 * attestLanding({ repo, approved, candidate, allow, maxCommits })
 * Returns { ok: true, receipt, seal } or { ok: false, refusals: [...] }.
 * Throws StoreError / GlobError for unusable input (bad glob, unknown ref).
 */
export function attestLanding({ repo, approved, candidate, allow, maxCommits = 10_000 }) {
  if (!Array.isArray(allow) || allow.length === 0) throw new StoreError('USAGE', 'at least one allowed glob is required');
  const globs = allow.map(compileGlob);
  if (typeof approved !== 'string' || !FULL_OID.test(approved)) {
    throw new StoreError('USAGE', 'approved must be a full lowercase commit id (40 or 64 hex characters)');
  }
  if (!Number.isInteger(maxCommits) || maxCommits < 1) throw new StoreError('USAGE', 'maxCommits must be a positive integer');

  const loc = locateSource(repo);
  if (loc.shallow) return refuse('SHALLOW_CLONE', 'repository is a shallow clone; history cannot be verified');
  if (loc.grafts) return refuse('GRAFTS_PRESENT', 'repository has info/grafts; history may be rewritten');

  const store = IsolatedStore.create(repo);
  try {
    let approvedCommit;
    try {
      approvedCommit = store.resolveCommit(approved);
    } catch (err) {
      if (err.code === 'UNKNOWN_REVISION') return refuse('APPROVED_NOT_FOUND', `approved commit ${approved} is not in the repository`);
      throw err;
    }
    if (approvedCommit !== approved) {
      return refuse('APPROVED_NOT_A_COMMIT', 'approved id does not name a commit directly');
    }
    const candidateCommit = store.resolveCommit(candidate);

    // First-parent chain from candidate back to (excluding) approved.
    const rl = store.git(['rev-list', '--first-parent', '--parents', `--max-count=${maxCommits + 1}`, candidateCommit, `^${approvedCommit}`, '--']);
    const lines = rl.stdout.toString().split('\n').filter(Boolean);
    if (lines.length === 0) {
      return refuse(
        candidateCommit === approvedCommit ? 'NO_CHANGES' : 'NOT_A_DESCENDANT',
        candidateCommit === approvedCommit ? 'candidate is the approved commit' : 'candidate is an ancestor of the approved commit',
      );
    }
    if (lines.length > maxCommits) {
      return refuse('TOO_MANY_COMMITS', `more than ${maxCommits} commits between approved and candidate`);
    }
    const chain = lines.map((l) => {
      const [commit, ...parents] = l.split(' ');
      return { commit, parents };
    });
    for (let k = 0; k < chain.length - 1; k++) {
      if (chain[k].parents[0] !== chain[k + 1].commit) {
        return refuse('FIRST_PARENT_MISMATCH', 'first-parent chain is not contiguous', { at: chain[k].commit });
      }
    }
    const oldest = chain[chain.length - 1];
    if (oldest.parents[0] !== approvedCommit) {
      return refuse('FIRST_PARENT_MISMATCH', 'approved commit is not on the candidate\'s first-parent chain', {
        oldestNewCommit: oldest.commit,
        itsFirstParent: oldest.parents[0] ?? null,
      });
    }

    // Changed paths between the two trees.
    const dt = store.git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '--full-index', approvedCommit, candidateCommit, '--']);
    const changes = parseDiffTreeRaw(dt.stdout);
    const outside = [];
    for (const ch of changes) {
      ch.matchedGlob = firstMatch(globs, ch.path);
      if (ch.matchedGlob === null) outside.push(ch.path);
    }
    if (outside.length) {
      return {
        ok: false,
        refusals: [{ code: 'OUT_OF_SCOPE_CHANGE', message: `${outside.length} changed path(s) match no allowed glob`, paths: outside }],
      };
    }

    const receipt = {
      schema: 'mergetree-queue/landing-receipt@1',
      objectFormat: store.source.objectFormat,
      approved: approvedCommit,
      candidate: candidateCommit,
      allow: [...allow],
      firstParentChain: chain.reverse(),
      changes,
      counts: { commits: chain.length, changes: changes.length },
    };
    return { ok: true, receipt, seal: sha256Hex(canonicalJson(receipt)) };
  } finally {
    store.dispose();
  }
}

/** Recompute a receipt's seal. */
export function verifyReceipt({ receipt, seal }) {
  try {
    return typeof seal === 'string' && sha256Hex(canonicalJson(receipt)) === seal;
  } catch {
    return false;
  }
}
