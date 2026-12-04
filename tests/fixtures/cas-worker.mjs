// Race worker: performs N read-increment-CAS cycles on one scope.
// usage: node cas-worker.mjs <storeRoot> <scope> <n>
import { CasStore } from '../../src/casref.mjs';

const [root, scope, n] = process.argv.slice(2);
const store = CasStore.open(root, { lockTimeoutMs: 120_000 });
let done = 0;
let mismatches = 0;
while (done < Number(n)) {
  const cur = store.readRef(scope);
  const value = cur ? store.get(cur.hash) : { count: 0 };
  const next = store.put({ count: value.count + 1, writer: process.pid });
  const r = await store.cas(scope, cur ? cur.hash : null, next);
  if (r.ok) done++;
  else mismatches++;
}
process.stdout.write(JSON.stringify({ pid: process.pid, done, mismatches }));
