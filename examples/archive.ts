import assert from 'node:assert/strict';
import { Shift } from '../src/desk/intake.js';
import { encodeTape, inspectTape } from '../src/wire/tape.js';
import { digest } from '../src/wire/binary.js';
import { issue, open, unpackHandover } from '../src/receipt/handover.js';
import { extractBale, openBale, packBale, replayBale } from '../src/receipt/bale.js';
import { settle, type Order } from '../src/desk/booking.js';
import type { Segment, Tape } from '../src/records/sample.js';
import { session, tape } from './fixtures.js';

// 三份领取共享进场带 DOOR-1 与分桶带 BENCH-8，但各自的有效时限不同，
// 适用的校准也来自不同原件：BENCH-8、BENCH-2、BENCH-3。
const platformCheck: Segment = {
  id: 'CHECK-A', scale: 'PLATFORM', channel: 'calibration',
  entries: [{ kind: 'check', id: 'PLATFORM-1', at: 60, empty: 1000, read: 1100, reference: 100 }],
};
const openSegment: Segment = {
  id: 'OPEN', scale: 'PLATFORM', channel: 'intake',
  entries: [{ kind: 'in', id: 'LOT-17', at: 100, raw: 1120 }],
};
const buckets: Segment = {
  id: 'BUCKETS', scale: 'TABLE', channel: 'sorting',
  entries: [
    { kind: 'out', id: 'BUCKET-1', at: 115, parent: 'LOT-17', material: 'amber', raw: 120 },
    { kind: 'out', id: 'BUCKET-2', at: 120, parent: 'LOT-17', material: 'green', raw: 80 },
    { kind: 'out', id: 'BUCKET-3', at: 145, parent: 'LOT-17', material: 'clear', raw: 40 },
  ],
};
const tableEarly: Segment = {
  id: 'CHECK-B', scale: 'TABLE', channel: 'calibration',
  entries: [{ kind: 'check', id: 'TABLE-1', at: 90, empty: 0, read: 200, reference: 100 }],
};
const tableStrong: Segment = {
  id: 'CHECK-STRONG', scale: 'TABLE', channel: 'calibration',
  // 读数与 TABLE-1 不同但换算结果一致：净重相同，校准来源不同。
  entries: [{ kind: 'check', id: 'TABLE-2', at: 110, empty: 0, read: 400, reference: 200 }],
};
const tableLate: Segment = {
  id: 'CHECK-LATE', scale: 'TABLE', channel: 'calibration',
  entries: [{ kind: 'check', id: 'TABLE-3', at: 115, empty: 0, read: 200, reference: 100 }],
};

const door: Tape = tape('DOOR', 1, openSegment, platformCheck);
const benchBase: Tape = tape('BENCH', 8, buckets, tableEarly);
const benchStrong: Tape = tape('BENCH', 2, tableStrong);
const benchLate: Tape = tape('BENCH', 3, tableLate);

const doorBytes = encodeTape(door);
const baseBytes = encodeTape(benchBase);
const strongBytes = encodeTape(benchStrong);
const lateBytes = encodeTape(benchLate);

function handoverFor(order: Order, sources: Buffer[]): Buffer {
  const shift = new Shift(session);
  for (const raw of sources) shift.receive(raw);
  const booking = settle(shift, order);
  assert.equal(booking.disposition, 'deliver');
  return issue(shift, order);
}

const orderOne: Order = {
  session, lot: 'LOT-17', request: 'CLAIM-A', finish: 150, tolerance: 0, maximumAge: 100,
  minimum: { amber: 50, green: 40 },
};
const orderTwo: Order = { ...orderOne, request: 'CLAIM-B', maximumAge: 60, tolerance: 20 };
const orderThree: Order = { ...orderOne, request: 'CLAIM-C', maximumAge: 45 };

const handOne = handoverFor(orderOne, [doorBytes, baseBytes]);
const handTwo = handoverFor(orderTwo, [doorBytes, baseBytes, strongBytes]);
const handThree = handoverFor(orderThree, [doorBytes, baseBytes, lateBytes]);

// 合并前各笔领取的独立重算结果。
const before = [handOne, handTwo, handThree].map(open);
assert.deepEqual(before.map(h => h.booking.amounts), [
  { amber: 60, green: 40, clear: 20 },
  { amber: 60, green: 40, clear: 20 },
  { amber: 60, green: 40, clear: 20 },
]);
assert.deepEqual(before.map(h => h.booking.disposition), ['deliver', 'deliver', 'deliver']);
// 不同有效时限挑中不同校准。
assert.equal(before[0].booking.allocations[0].calibration.id, 'TABLE-1');
assert.equal(before[1].booking.allocations[0].calibration.id, 'TABLE-2');
assert.equal(before[2].booking.allocations[0].calibration.id, 'TABLE-3');

const separateSize = handOne.length + handTwo.length + handThree.length;
const archive = packBale([handOne, handTwo, handThree]);
const view = openBale(archive);

// 四份独立原件（DOOR/1、BENCH/8、BENCH/2、BENCH/3），三份单据共享其中的进场带与分桶带。
assert.equal(view.blobs.length, 4);
assert.deepEqual(view.blobs.map(b => b.ok), [true, true, true, true]);
assert.equal(view.entries.length, 3);
assert.deepEqual(view.entries.map(e => e.state.status), ['complete', 'complete', 'complete']);
assert.deepEqual(view.entries.map(e => e.references.length), [2, 3, 3]);

// 真实大小必须小于分别保留三份原交接文件。
assert.ok(archive.length < separateSize,
  `档案 ${archive.length} 字节应小于三份交接文件合计 ${separateSize} 字节`);

// 归档后逐笔重组出的 HAND 与归档输入逐字节一致，且重算结果与合并前相同。
for (const [i, original] of [handOne, handTwo, handThree].entries()) {
  const rebuilt = extractBale(archive, view.entries[i].request);
  assert.ok(rebuilt.equals(original));
  const replay = replayBale(archive, view.entries[i].request);
  assert.deepEqual(replay.booking, before[i].booking);
  assert.equal(replay.fingerprint, digest(original));
}

// 损坏一份只被 CLAIM-C 引用的校准带：只标记 CLAIM-C 缺少引用，其余两笔仍可独立打开。
const damaged = Buffer.from(archive);
const lateBlob = view.blobs.find(b => b.serial === 3)!;
damaged[lateBlob.offset + lateBlob.length - 1] ^= 1;
const damagedView = openBale(damaged);
assert.equal(damagedView.blobs.find(b => b.checksum === lateBlob.checksum)?.ok, false);
const states = Object.fromEntries(damagedView.entries.map(e => [e.request, e.state]));
assert.equal(states['CLAIM-A']!.status, 'complete');
assert.equal(states['CLAIM-B']!.status, 'complete');
assert.equal(states['CLAIM-C']!.status, 'incomplete');
if (states['CLAIM-C']!.status === 'incomplete') {
  assert.deepEqual(states['CLAIM-C']!.missing, [lateBlob.checksum]);
}
assert.ok(extractBale(damaged, 'CLAIM-A').equals(handOne));
assert.ok(extractBale(damaged, 'CLAIM-B').equals(handTwo));
assert.throws(() => extractBale(damaged, 'CLAIM-C'), /缺少引用/);
assert.throws(() => replayBale(damaged, 'CLAIM-C'), /缺少引用/);
assert.doesNotThrow(() => replayBale(damaged, 'CLAIM-A'));

// 记录编号相同或数值相同不足以认作同一来源：同号不同字节的原件不会被去重。
// 仅改动校准记录编号，读数完全相同，因此净重结果不变，但整带摘要已经不同。
const altered = encodeTape({ ...benchBase, segments: [
  buckets, { ...tableEarly, entries: [{ ...tableEarly.entries[0], id: 'TABLE-1-RENAMED' }] },
] });
assert.notEqual(digest(altered), digest(baseBytes));
const handAlt = handoverFor({ ...orderOne, request: 'CLAIM-D' }, [doorBytes, altered]);
assert.deepEqual(open(handAlt).booking.amounts, open(handOne).booking.amounts);
const bigger = packBale([handOne, handAlt]);
// DOOR/1 完全相同仍共享；两个 BENCH/8 同号但字节不同，各自保留，共 3 份独立原件。
assert.equal(openBale(bigger).blobs.length, 3);
assert.deepEqual(openBale(bigger).blobs.filter(b => b.desk === 'BENCH').map(b => b.serial), [8, 8]);

const truncated = archive.subarray(0, archive.length - 3);
assert.throws(() => openBale(truncated), /截断/);

void inspectTape(baseBytes);
void unpackHandover(handOne);
console.log(JSON.stringify({
  handovers: 3,
  uniqueOriginals: view.blobs.length,
  separateBytes: separateSize,
  archiveBytes: archive.length,
  savedBytes: separateSize - archive.length,
  afterDamage: { openable: ['CLAIM-A', 'CLAIM-B'], missingReference: 'CLAIM-C' },
}));
