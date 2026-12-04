#!/usr/bin/env node
// mergetree-queue CLI. Every command prints one JSON document to stdout.
//
// Exit codes: 0 ok, 2 refused (attestation refused, CAS mismatch),
// 1 error (JSON {"error":{...}} on stdout), 64 usage error.

import { readFileSync } from 'node:fs';
import { planMergeMatrix } from './merge-matrix.mjs';
import { attestLanding } from './landing-attestor.mjs';
import { CasStore } from './casref.mjs';

const USAGE = `usage:
  mergetree-queue plan   --repo <dir> [--base <rev>] [--no-batch] <branch> <branch> ...
  mergetree-queue attest --repo <dir> --approved <commit-id> --candidate <rev> --allow <glob> [--allow <glob> ...] [--max-commits N]
  mergetree-queue cas-put --store <dir> [file|-]
  mergetree-queue cas-get --store <dir> <hash>
  mergetree-queue cas-cas --store <dir> --scope <name> --expected <hash|none> --new <hash>
`;

function usage(msg) {
  if (msg) process.stderr.write(`mergetree-queue: ${msg}\n`);
  process.stderr.write(USAGE);
  process.exit(64);
}

function parseArgs(argv, spec) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const kind = spec[name];
      if (!kind) usage(`unknown option ${a}`);
      if (kind === 'flag') opts[name] = true;
      else {
        if (i + 1 >= argv.length) usage(`${a} needs a value`);
        const v = argv[++i];
        if (kind === 'list') (opts[name] ??= []).push(v);
        else opts[name] = v;
      }
    } else positional.push(a);
  }
  return { opts, positional };
}

const print = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') usage();
  if (cmd === 'plan') {
    const { opts, positional } = parseArgs(rest, { repo: 'value', base: 'value', 'no-batch': 'flag' });
    if (!opts.repo || positional.length === 0) usage('plan needs --repo and at least one branch');
    print(planMergeMatrix({ repo: opts.repo, base: opts.base ?? null, branches: positional, batch: !opts['no-batch'] }));
    return 0;
  }
  if (cmd === 'attest') {
    const { opts, positional } = parseArgs(rest, { repo: 'value', approved: 'value', candidate: 'value', allow: 'list', 'max-commits': 'value' });
    if (!opts.repo || !opts.approved || !opts.candidate || !opts.allow || positional.length) usage('attest needs --repo, --approved, --candidate and --allow');
    const maxCommits = opts['max-commits'] === undefined ? undefined : Number(opts['max-commits']);
    const r = attestLanding({ repo: opts.repo, approved: opts.approved, candidate: opts.candidate, allow: opts.allow, maxCommits });
    print(r);
    return r.ok ? 0 : 2;
  }
  if (cmd === 'cas-put') {
    const { opts, positional } = parseArgs(rest, { store: 'value' });
    if (!opts.store || positional.length > 1) usage('cas-put needs --store and at most one input file');
    const src = positional[0] === undefined || positional[0] === '-' ? 0 : positional[0];
    let value;
    try {
      value = JSON.parse(readFileSync(src, 'utf8'));
    } catch (err) {
      print({ error: { code: 'INVALID_JSON_INPUT', message: err.message } });
      return 1;
    }
    print({ hash: CasStore.open(opts.store).put(value) });
    return 0;
  }
  if (cmd === 'cas-get') {
    const { opts, positional } = parseArgs(rest, { store: 'value' });
    if (!opts.store || positional.length !== 1) usage('cas-get needs --store and one hash');
    print({ hash: positional[0], value: CasStore.open(opts.store).get(positional[0]) });
    return 0;
  }
  if (cmd === 'cas-cas') {
    const { opts, positional } = parseArgs(rest, { store: 'value', scope: 'value', expected: 'value', new: 'value' });
    if (!opts.store || !opts.scope || !opts.expected || !opts.new || positional.length) usage('cas-cas needs --store, --scope, --expected and --new');
    const r = await CasStore.open(opts.store).cas(opts.scope, opts.expected === 'none' ? null : opts.expected, opts.new);
    print(r);
    return r.ok ? 0 : 2;
  }
  usage(`unknown command ${cmd}`);
  return 64;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (err && typeof err.code === 'string' && /^[A-Z_]+$/.test(err.code)) {
      print({ error: { code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) } });
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  },
);
