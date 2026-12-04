# mergetree-queue

Read-only building blocks for a merge queue, on Git 2.40+ plumbing and Node.js 22+, with zero runtime dependencies:

- **Merge-conflict matrix planner.** Merges every pair of branch tips in memory with `git merge-tree --write-tree`, then groups branches into conflict-free lanes that can land in parallel and conflict buckets that must land one at a time.
- **Landing attestor.** Proves that a candidate commit is an approved commit plus new commits on its first-parent chain, and that every changed path matches an allowed glob. It emits a receipt sealed with SHA-256. The work is proportional to what changed, not to the size of the repository.
- **casref.** A content-addressed store of canonical-JSON blobs named by SHA-256, verified on every read, with atomic per-scope compare-and-swap refs.

Everything is clean-room, written from the public Git documentation (`git-merge-tree`, `git-rev-list`, `git-diff-tree`, `gitrepository-layout`, `git-config`).

## Never touching the source repository

The planner and attestor never run Git in the repository you point them at. They read its `.git` files directly to find the object directory and refs. They then create a throwaway bare repository in the system temp directory, linked to the source only through `objects/info/alternates`. Every Git command runs against that store with:

- an environment built from an allowlist, so inherited `GIT_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_CONFIG_PARAMETERS` and similar variables are dropped;
- system and global config disabled, plus `--no-replace-objects`;
- `core.bare=true`, `core.fsmonitor=false`, and `core.hooksPath` and `core.attributesFile` pointing at an empty directory and an empty file owned by the store, with `HEAD` on an unborn ref.

The store never reads the source's config, hooks, attributes or merge drivers. Git writes only into the store, because alternates are read-only. The test suite proves both claims:

- It fingerprints every byte of the source repository before and after planning 15 branches (105 pairs) and requires an exact match.
- It configures the source with a hostile `.gitattributes` merge driver, `core.hooksPath` and `core.fsmonitor`, all pointing at a canary script. It first shows that ordinary Git in a copy of the repository does fire the canary (positive control). It then runs the planner and attestor on the original and requires that the canary never fires.

An empty `core.hooksPath=` is deliberately **not** used: Git resolves an empty hooks path to the filesystem root (`/post-merge`), so the store points it at an empty directory instead.

## API

```js
import { planMergeMatrix, attestLanding, verifyReceipt, CasStore } from 'mergetree-queue';

const plan = planMergeMatrix({ repo: '/path/to/repo', base: 'main', branches: ['feat-a', 'feat-b', 'feat-c'] });
// { parallel: ['feat-c'], conflictBuckets: [['feat-a', 'feat-b']], lanes: [['feat-a', 'feat-c'], ['feat-b']],
//   blockedByBase: [], pairs: [{ a, b, status: 'clean'|'conflict'|'error', conflictedPaths, conflictTypes, tree }],
//   namePairs, uniqueMerges, mergeMode: 'batch'|'single', ... }

const r = attestLanding({ repo, approved: '<full commit id>', candidate: 'feat-c', allow: ['docs/**', '**/*.md'] });
// { ok: true, receipt: { approved, candidate, firstParentChain, changes: [{ path, status, oldOid, newOid, matchedGlob }], ... }, seal }
// { ok: false, refusals: [{ code: 'OUT_OF_SCOPE_CHANGE', paths: ['src/x.js'] }] }
verifyReceipt(r); // true

const store = CasStore.open('/path/to/state');
const h1 = store.put({ queue: ['feat-a'] });
await store.cas('queue', null, h1); // { ok: true, previous: null, current: h1, gen: 1 }
await store.cas('queue', null, h1); // { ok: false, code: 'MISMATCH', actual: h1, ... }
```

### Planner

- Branch names resolve like Git's ref lookup (`name`, `refs/name`, `refs/tags/name`, `refs/heads/name`, `refs/remotes/name`), or as full or abbreviated commit ids. Revision expressions (`~`, `^`, `:`, `..`, `@{}`) are refused.
- Duplicate names are removed, and pairs are deduplicated by commit id, so aliases cost nothing.
- All pairs run in one `git merge-tree --write-tree --stdin -z --messages --name-only` call. The NUL-delimited output is parsed strictly. If the batch fails (for example, one pair has unrelated histories) or its output does not parse exactly, every pair is retried on its own. A pair that still cannot be merged gets `status: 'error'` and counts as a conflict.
- `parallel` lists branches that conflict with nothing (and not with `base`, when given). `conflictBuckets` holds the connected components of the conflict graph. `lanes` is a greedy colouring in input order, where each lane is pairwise conflict-free.

### Attestor

Refusal codes: `SHALLOW_CLONE`, `GRAFTS_PRESENT`, `APPROVED_NOT_FOUND`, `APPROVED_NOT_A_COMMIT`, `NO_CHANGES`, `NOT_A_DESCENDANT`, `TOO_MANY_COMMITS` (default limit 10,000), `FIRST_PARENT_MISMATCH`, `OUT_OF_SCOPE_CHANGE`.

Globs are anchored at the repository root:

- `*` and `?` do not cross `/`;
- `**` as a whole segment means any number of directories (`a/**/b`, `**/*.md`), or everything below when it is the last segment (`docs/**`);
- character classes, braces, negation and backslashes are refused.

Matching is an NFA simulation, so it is linear in path length times pattern length.

### casref

- `put(value)` canonicalizes the value and returns its SHA-256. Canonicalization sorts keys and refuses `undefined`, `NaN`, `Infinity`, `BigInt`, `Date`, `Map`, class instances, sparse arrays and cycles.
- `get(hash)` re-hashes the bytes and also requires canonical form. Any mismatch is `TAMPERED`.
- `cas(scope, expected, next)` checks that `next` exists and is intact, then takes `locks/<scope>.lock` with `O_EXCL`. Under the lock it compares the current hash with `expected` (or `null` for "no ref yet"), re-checks that it still owns the lock, and renames a staged ref file into place.
- A lock whose owner PID is dead on the same host is broken under a second `O_EXCL` breaker lock, and only if it still carries the nonce that was seen as stale.
- A store root or internal directory that is a symlink or junction is refused.

## CLI

```sh
mergetree-queue plan   --repo <dir> [--base <rev>] [--no-batch] <branch>...
mergetree-queue attest --repo <dir> --approved <commit-id> --candidate <rev> --allow <glob> [--allow <glob>...] [--max-commits N]
mergetree-queue cas-put --store <dir> [file|-]
mergetree-queue cas-get --store <dir> <hash>
mergetree-queue cas-cas --store <dir> --scope <name> --expected <hash|none> --new <hash>
```

Output is JSON. Exit codes: `0` ok, `2` refused (attestation refused or CAS mismatch), `1` error (JSON `error` object), `64` usage.

## Checks

```sh
npm test               # node:test suite with real temporary Git repositories
npm run mutation-test  # injects 25 realistic bugs, one per check; every one must fail the suite; writes mutation-results.json
```

CI runs both on Ubuntu and Windows with Node 22 and 24, which covers `objects/info/alternates` with POSIX and drive-letter paths.

See [FAILURE_MODES.md](FAILURE_MODES.md) for every failure mode, how it is handled, and its proof.

## License

MIT. See [LICENSE](LICENSE).
