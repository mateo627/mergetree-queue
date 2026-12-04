// Canary for the hostile-repository test. Any merge driver, hook or
// fsmonitor command that runs this script leaves a line in the canary file.
// usage: node canary.mjs <canaryFile> <label> [...]
import { appendFileSync } from 'node:fs';

const [file, label] = process.argv.slice(2);
appendFileSync(file, `${label}\n`);
process.exit(label === 'merge-driver' ? 1 : 0);
