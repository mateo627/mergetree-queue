// Test helpers: build fixture repositories with `git fast-import` (one
// process per repository, deterministic timestamps) and fingerprint
// directories byte for byte.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const fwd = (p) => p.replace(/\\/g, '/');

export function scratch(prefix = 'mtq-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

let emptyCfg = null;
export function testEnv(extra = {}) {
  if (!emptyCfg) {
    const d = scratch('mtq-cfg-');
    emptyCfg = { file: join(d, 'empty'), home: join(d, 'home') };
    writeFileSync(emptyCfg.file, '');
    mkdirSync(emptyCfg.home);
  }
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return {
    ...env,
    HOME: emptyCfg.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyCfg.file,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '1767225600 +0000',
    GIT_COMMITTER_DATE: '1767225600 +0000',
    ...extra,
  };
}

export function git(cwd, args, { input, ok = [0], env } = {}) {
  const r = spawnSync('git', args, { cwd, input, env: env ?? testEnv(), maxBuffer: 1 << 28, windowsHide: true });
  if (r.error) throw r.error;
  if (!ok.includes(r.status)) {
    throw new Error(`git ${args.join(' ')} exited ${r.status}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString().trim();
}

/**
 * Create a non-bare repository and import commits.
 * commits: [{ ref, mark, from?, merges?: [mark], files: { path: string|null }, message }]
 * resets:  [{ ref, from }]  extra refs pointing at existing marks
 * Returns { dir, oid(mark) }.
 */
export function buildRepo(commits, { resets = [], checkout = 'main', dir = scratch('mtq-repo-') } = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main', '--template=']);
  let ts = 1767225600;
  const chunks = [];
  const data = (s) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  for (const c of commits) {
    ts += 60;
    chunks.push(`commit ${c.ref}\nmark :${c.mark}\n`);
    chunks.push(`author Fixture <fixture@example.invalid> ${ts} +0000\ncommitter Fixture <fixture@example.invalid> ${ts} +0000\n`);
    chunks.push(data(c.message ?? `commit ${c.mark}`));
    if (c.from !== undefined) chunks.push(`from :${c.from}\n`);
    for (const m of c.merges ?? []) chunks.push(`merge :${m}\n`);
    for (const [path, content] of Object.entries(c.files ?? {})) {
      if (content === null) chunks.push(`D ${path}\n`);
      else chunks.push(`M 100644 inline ${path}\n${data(content)}`);
    }
    chunks.push('\n');
  }
  for (const r of resets) chunks.push(`reset ${r.ref}\nfrom :${r.from}\n\n`);
  const marksFile = join(dir, '.git', 'fixture-marks');
  git(dir, ['fast-import', '--quiet', `--export-marks=${marksFile}`], { input: chunks.join('') });
  const marks = new Map(
    readFileSync(marksFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [m, oid] = l.split(' ');
        return [Number(m.slice(1)), oid];
      }),
  );
  if (checkout) git(dir, ['checkout', '-q', '-f', checkout]);
  return { dir, oid: (mark) => marks.get(mark) };
}

/** SHA-256 over every file path and its bytes, plus every directory name. */
export function fingerprint(root) {
  const h = createHash('sha256');
  const walk = (dir, rel) => {
    const ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        h.update(`D ${r}\0`);
        walk(full, r);
      } else {
        const bytes = readFileSync(full);
        h.update(`F ${r} ${bytes.length}\0`);
        h.update(bytes);
      }
    }
  };
  walk(root, '');
  return h.digest('hex');
}

export function lines(n, override = {}) {
  return `${Array.from({ length: n }, (_, i) => override[i + 1] ?? `line ${i + 1}`).join('\n')}\n`;
}
