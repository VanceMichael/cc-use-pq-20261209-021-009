import assert from 'node:assert/strict';
import { broken, configured, examples, order } from './fixtures.js';
import { settle } from '../src/desk/booking.js';
import { compareAt } from '../src/desk/audit.js';
import { inspectTape } from '../src/wire/tape.js';
import { issue, open } from '../src/receipt/handover.js';

const [door, bench] = examples();
const damaged = broken(bench,'BUCKETS');
const inspection = inspectTape(damaged);
assert.deepEqual(inspection.blocks.map(x=>x.status),['damaged','usable']);
const blocked = settle(configured(door,damaged),order);
assert.equal(blocked.disposition,'hold');
assert.equal(blocked.intake?.net,120);
assert.throws(()=>issue(configured(door,damaged),order),/尚未通过/);
const good = configured(door,bench);
const change = compareAt(good,{...order,finish:117},150);
assert.equal(change.before.disposition,'hold');
assert.equal(change.after.disposition,'deliver');
const delivered = open(issue(good,order));
assert.deepEqual(delivered.booking,change.after);
assert.deepEqual(delivered.booking.amounts,{amber:60,green:40,clear:20});
console.log(JSON.stringify({ held:blocked.blocking, accepted:delivered.booking.disposition,
  balances:delivered.booking.amounts, originalSources:delivered.sources.length }));
