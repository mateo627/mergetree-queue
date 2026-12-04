# Failure modes

Each row is a way this tool could give a wrong or unsafe answer, how it is handled, and the check that proves it. `npm run mutation-test` injects the bug named in the last column into a copy of the sources and requires `npm test` to fail.

## Isolation (planner and attestor)

| Failure mode | Handling | Proof (test / mutant) |
| --- | --- | --- |
| Git writes merge results into the source repository. | Git only ever runs with `GIT_DIR` set to a throwaway bare store; the source is reached through `objects/info/alternates`, which Git never writes to. | "plans 15 branches / 105 pairs with zero bytes written" fingerprints every byte of the source. Mutants "git writes objects into the source object directory", "git runs against the source repository itself". |
| Inherited `GIT_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_INDEX_FILE` or `GIT_CONFIG_PARAMETERS` redirect Git. | The child environment is built from an allowlist (`PATH`, temp and Windows system variables only). | "inherited GIT_* environment cannot redirect writes into the source". Mutant "git inherits the caller environment". |
| A hostile repository runs code: a `.gitattributes` merge driver, `core.hooksPath`, `core.fsmonitor`. | The source's config, hooks and attributes are never read. The store sets `core.hooksPath` to an empty directory, `core.attributesFile` to an empty file, `core.fsmonitor=false`, and `HEAD` to an unborn ref, and disables system and global config. | "merge drivers, hooks and fsmonitor configured in the source never run", with a positive control showing that ordinary Git does fire the same canary. |
| An empty `core.hooksPath=` would resolve hooks to the filesystem root. | Found while building this: `git -c core.hooksPath= rev-parse --git-path hooks/post-merge` prints `/post-merge`. The store uses an empty directory it owns instead. | Documented; the hostile test covers the hook path. |
| Replace refs (`refs/replace/`) change what commits look like. | `--no-replace-objects` and `GIT_NO_REPLACE_OBJECTS=1` on every call. | Defence in depth; no separate test. |
| Revision expressions (`main~3`, `a..b`, `-x`) are passed to Git as options or ranges. | Names must be plain ref names or object ids; `--end-of-options` is used. | "names resolve like git ... revision expressions are refused". Mutant "revision expressions accepted". |
| Reftable ref storage is misread. | Detected and refused (`REFTABLE_UNSUPPORTED`). | Not covered by a test (needs a reftable repository). |

## Merge matrix

| Failure mode | Handling | Proof |
| --- | --- | --- |
| Unparseable `merge-tree` output read as "clean". | Strict NUL-field parser: status must be `0` or `1`, tree ids must be hex, a clean merge may not list conflicted files, the field count must match exactly, and the output must end with NUL. Anything else throws. | "refuses malformed output". Mutants "parser accepts an unknown merge status", "parser ignores trailing fields". |
| Status meaning confused (in `--stdin` mode, `1` means clean). | Follows the documented values; per-pair mode uses the exit code instead. | 105-pair test. Mutant "merge status bit inverted". |
| One unmergeable pair (unrelated histories) aborts the whole batch. | Falls back to merging each pair on its own. | "a pair that cannot be merged is an error". Mutant "no per-pair fallback". |
| A pair that cannot be merged is treated as safe. | `status: 'error'`, counted as a conflict edge, so the branch is serialized. | Same test. Mutants "unmergeable pair reported as clean", "errors left out of the conflict graph". |
| Duplicate names or aliases waste merges or skew counts. | Names are deduplicated; pairs are keyed by sorted commit ids, and identical commits are clean without a merge. | "pairs are deduplicated by commit id". |
| Pairwise-clean branches still conflict when three land together. | Not detected: lanes are pairwise conflict-free only. Land a lane one branch at a time, or re-plan after each landing. | Known limit. |

## Landing attestor

| Failure mode | Handling | Proof |
| --- | --- | --- |
| A shallow clone hides history. | `SHALLOW_CLONE` when the repository's `shallow` file is non-empty. | "shallow clones are refused" (real `git clone --depth 1`). Mutant "shallow clones accepted". |
| Grafts rewrite parentage. | `GRAFTS_PRESENT` when `info/grafts` exists. | "grafts are refused". Mutant "grafts accepted". |
| The candidate does not build on the approved commit (parents swapped, rebased, unrelated). | The approved commit must be the first parent of the oldest new commit on the candidate's first-parent chain. | "wrong first parent is refused". Mutant "first parent not checked". |
| A small edit outside the approved scope slips in. | Every path in `diff-tree -r --no-renames` between the two trees must match an allowed glob. Renames count as a delete plus an add, so both paths are checked. | "a one-byte edit outside the allowed globs is refused". Mutant "out-of-scope paths not collected". |
| A glob matches more than intended (`a/**/b` matching `a/xb`, `*` crossing `/`). | NFA matcher; `**/` must end at a `/`. A bug of exactly this kind was caught by the glob tests during development. | "matching rules". Mutants '"**/" may end without a slash', "* matches across directories". |
| A glob causes catastrophic backtracking. | No regular expressions are built from patterns; matching costs at most path length times pattern length. | "hostile patterns stay fast". |
| A receipt is edited after sealing. | Seal = SHA-256 of canonical JSON; `verifyReceipt` recomputes it. | Forged-receipt check. Mutants "seal not checked against the receipt", "object keys not sorted". |
| Work grows with repository size. | `rev-list --first-parent <candidate> ^<approved>` and `diff-tree` touch only new commits and changed subtrees; `TOO_MANY_COMMITS` caps the walk. | "candidates that are not descendants ...". |
| Net-diff blind spot. | The attestor checks the net change between the two trees, not each intermediate commit. A file changed and then reverted inside the range does not appear. This is deliberate: it attests what lands. | Known limit. |

## casref

| Failure mode | Handling | Proof |
| --- | --- | --- |
| A blob is corrupted or tampered with (even by one byte). | Every read re-hashes and requires canonical form; `put` of an existing hash verifies the stored copy too. | "a one-byte corruption is detected". Mutant "blob hash not verified on read". |
| Two writers both succeed from the same expected value (lost update). | `O_EXCL` lock per scope; compare under the lock; ownership re-checked before the atomic rename. | 6 processes x 25 increments must end at exactly 150, with contention observed. Mutants "lock file not created exclusively", "expected hash not compared". |
| A crashed writer leaves a lock forever. | Same host and dead PID: broken under an `O_EXCL` breaker lock, only if the nonce is unchanged. A lock that cannot be read and is older than 5 s is also treated as stale. | "a lock left by a dead process is recovered". Mutant "stale locks never recovered". |
| A live writer's lock is broken. | Only dead PIDs on the same host count as stale. | Same test (live owner gives `LOCK_TIMEOUT`). Mutant "live lock owners treated as stale". |
| The store root (or `objects/`, `refs/`, `locks/`, `tmp/`, an object file or a ref file) is a symlink or junction redirecting writes. | `lstat` check; refused with `SYMLINK_REFUSED`. | "a symlinked or junctioned store root is refused" (junction on Windows, symlink on POSIX). Mutant "symlinked store accepted". |
| Path traversal through a hash or scope name. | Hashes must be 64 lowercase hex characters; scopes must match `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. | "compare-and-swap semantics". |
| Windows refuses a rename while another process reads the file. | `EPERM`, `EBUSY` and `EACCES` are retried briefly on renames and reads. | Exercised by the race test on Windows. |
| Lossy JSON (`undefined` dropped, `NaN` turned into `null`, `Date` turned into a string). | Refused by the canonicalizer. | "canonical JSON ...". |

## Known limits

- PID liveness can be fooled by PID reuse: a stale lock whose PID now belongs to another process waits for `LOCK_TIMEOUT` instead of being broken. Locks from another host are never broken automatically.
- If a breaker lock's owner dies at the wrong moment and two processes break the same stale lock, a third process's fresh lock can in theory be removed. The ownership re-check before commit closes most of that window, but not all of it. The window needs a crash plus three-way contention within microseconds.
- The ownership re-check itself has no dedicated test, because a lock cannot be stolen deterministically from outside.
- Content addressing means CAS compares states, not histories: setting a ref back to an earlier value is indistinguishable from never changing it (the ABA case). Callers that need history should include a sequence number in the value.
- Only SHA-1 and SHA-256 object formats with loose or packed refs are supported.
