// Mutation proof: every refusal and isolation check fails closed under test.
//
// For each mutant, src/ and tests/ are copied to a throwaway directory, one
// realistic bug is injected (each anchor must match exactly once), and the
// suite runs against the mutated copy. The mutant must be killed (the suite
// must fail). The unmutated copy must pass first.
//
// Writes mutation-results.json as a repeatable artifact.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, availableParallelism } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MUTANTS = [
  // isolated-store.mjs
  ['isolated-store', 'git writes objects into the source object directory', [['      GIT_DIR: this.dir,\n', '      GIT_DIR: this.dir,\n      GIT_OBJECT_DIRECTORY: this.source.objectsDir,\n']]],
  ['isolated-store', 'git inherits the caller environment', [['const env = {};\n    for (const k of ENV_ALLOW)', 'const env = { ...process.env };\n    for (const k of ENV_ALLOW)']]],
  ['isolated-store', 'git runs against the source repository itself', [['      GIT_DIR: this.dir,\n', '      GIT_DIR: this.source.gitDir,\n']]],
  ['isolated-store', 'revision expressions accepted', [['const REV_NAME_RE = /^(?!-)(?!.*\\.\\.)(?!.*[\\s~^:?*[\\\\\\0])(?!.*@\\{)[^\\0]{1,1024}$/;', 'const REV_NAME_RE = /^[^\\0]{1,1024}$/;']]],
  // merge-matrix.mjs
  ['merge-matrix', 'parser accepts an unknown merge status', [["if (status !== '0' && status !== '1') throw new MergeTreeParseError", "if (false) throw new MergeTreeParseError"]]],
  ['merge-matrix', 'parser ignores trailing fields', [['if (i !== fields.length) throw new MergeTreeParseError', 'if (false) throw new MergeTreeParseError']]],
  ['merge-matrix', 'merge status bit inverted', [["const clean = status === '1';", "const clean = status === '0';"]]],
  ['merge-matrix', 'unmergeable pair reported as clean', [["status: 'error',", "status: 'clean',"]]],
  ['merge-matrix', 'no per-pair fallback when the batch fails', [["if (mode !== 'batch') {", 'if (false) {']]],
  ['merge-matrix', 'errors left out of the conflict graph', [["if (p.status !== 'clean') {\n        adj", "if (p.status === 'conflict') {\n        adj"]]],
  // landing-attestor.mjs
  ['landing-attestor', 'shallow clones accepted', [['if (loc.shallow) return refuse(', 'if (false) return refuse(']]],
  ['landing-attestor', 'grafts accepted', [['if (loc.grafts) return refuse(', 'if (false) return refuse(']]],
  ['landing-attestor', 'first parent not checked', [['if (oldest.parents[0] !== approvedCommit) {', 'if (false) {']]],
  ['landing-attestor', 'out-of-scope paths not collected', [['if (ch.matchedGlob === null) outside.push(ch.path);', '']]],
  ['landing-attestor', 'seal not checked against the receipt', [["return typeof seal === 'string' && sha256Hex(canonicalJson(receipt)) === seal;", "return typeof seal === 'string' && seal.length === 64;"]]],
  // glob.mjs
  ['glob', '"**/" may end without a slash', [['else if (t === DIRS_ENTRY) {', 'else if (t === DIRS_ENTRY || t === DIRS_LOOP) {']]],
  ['glob', '* matches across directories', [["case STAR:\n          if (c !== '/') next[j] = 1;", 'case STAR:\n          next[j] = 1;']]],
  // canonical-json.mjs
  ['canonical-json', 'object keys not sorted', [['const keys = Object.keys(value).sort();', 'const keys = Object.keys(value);']]],
  // casref.mjs
  ['casref', 'blob hash not verified on read', [["if (sha256Hex(bytes) !== hash) throw new CasError('TAMPERED'", "if (false) throw new CasError('TAMPERED'"]]],
  ['casref', 'lock file not created exclusively', [["const fd = openSync(path, 'wx');", "const fd = openSync(path, 'w');"]]],
  ['casref', 'expected hash not compared', [["if (actual !== expected) return { ok: false, code: 'MISMATCH'", "if (false) return { ok: false, code: 'MISMATCH'"]]],
  ['casref', 'symlinked store accepted', [["if (st.isSymbolicLink()) throw new CasError('SYMLINK_REFUSED'", "if (false) throw new CasError('SYMLINK_REFUSED'"]]],
  ['casref', 'stale locks never recovered', [['      this.#maybeBreakStale(lockPath);\n', '']]],
  ['casref', 'live lock owners treated as stale', [["return err.code === 'EPERM';\n  }\n}", "return err.code === 'EPERM';\n  }\n  return false;\n}"], ['    process.kill(pid, 0);\n    return true;', '    process.kill(pid, 0);\n    return false;']]],
  // cli.mjs
  ['cli', 'attest exits 0 when refused', [["print(r);\n    return r.ok ? 0 : 2;\n  }\n  if (cmd === 'cas-put')", "print(r);\n    return 0;\n  }\n  if (cmd === 'cas-put')"]]],
];

function prepare(mutant) {
  const dir = mkdtempSync(join(tmpdir(), 'mtq-mut-'));
  cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(ROOT, 'tests'), join(dir, 'tests'), { recursive: true });
  if (mutant) {
    const [file, name, edits] = mutant;
    const path = join(dir, 'src', `${file}.mjs`);
    let src = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    for (const [find, repl] of edits) {
      const count = src.split(find).length - 1;
      if (count !== 1) throw new Error(`anchor for "${name}" matched ${count} times: ${find}`);
      src = src.replace(find, () => repl);
    }
    writeFileSync(path, src);
  }
  return dir;
}

function runSuite(dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', join('tests', 'mergetree.test.mjs')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 300_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const failing = [...out.matchAll(/^\s*(?:not ok \d+ - |✖ )(.+?)(?: \([\d.]+m?s\))?$/gm)]
        .map((m) => m[1])
        .filter((name) => !/^failing tests:?$/i.test(name));
      resolve({ code, failing: [...new Set(failing)].slice(0, 3) });
    });
  });
}

async function main() {
  // Validate every anchor before spending time on test runs.
  for (const m of MUTANTS) rmSync(prepare(m), { recursive: true, force: true });

  const base = prepare(null);
  const baseline = await runSuite(base);
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  if (baseline.code !== 0) {
    console.error(`mutation-test: unmutated suite fails (${baseline.failing.join('; ')}); fix the suite first`);
    process.exit(1);
  }
  console.log('baseline: unmutated suite passes');

  const results = new Array(MUTANTS.length);
  let next = 0;
  const width = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < MUTANTS.length) {
        const idx = next++;
        const m = MUTANTS[idx];
        const dir = prepare(m);
        try {
          const r = await runSuite(dir);
          results[idx] = { file: `src/${m[0]}.mjs`, mutant: m[1], killed: r.code !== 0, killedBy: r.failing };
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
        const r = results[idx];
        console.log(`${r.killed ? 'killed  ' : 'SURVIVED'} [${r.file}] ${r.mutant}${r.killed ? `  <- ${r.killedBy[0] ?? 'suite exit code'}` : ''}`);
      }
    }),
  );

  const survivors = results.filter((r) => !r.killed).length;
  writeFileSync(
    join(ROOT, 'mutation-results.json'),
    `${JSON.stringify({ node: process.version, total: results.length, killed: results.length - survivors, survivors, results }, null, 2)}\n`,
  );
  console.log(`mutation-test: ${results.length - survivors}/${results.length} mutants killed`);
  process.exitCode = survivors === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
