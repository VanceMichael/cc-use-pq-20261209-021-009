import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Shift } from '../src/desk/intake.js';
import { encodeTape } from '../src/wire/tape.js';
import { TapeIssue, digest } from '../src/wire/binary.js';
import { issue, open, unpackHandover } from '../src/receipt/handover.js';
import { extractBale, openBale, packBale, replayBale } from '../src/receipt/bale.js';
import { settle, type Order } from '../src/desk/booking.js';
import type { Segment, Tape } from '../src/records/sample.js';
import { session, tape } from '../examples/fixtures.js';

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
  entries: [{ kind: 'check', id: 'TABLE-2', at: 110, empty: 0, read: 400, reference: 200 }],
};
const tableLate: Segment = {
  id: 'CHECK-LATE', scale: 'TABLE', channel: 'calibration',
  entries: [{ kind: 'check', id: 'TABLE-3', at: 115, empty: 0, read: 200, reference: 100 }],
};

const doorBytes = encodeTape(tape('DOOR', 1, openSegment, platformCheck));
const baseBytes = encodeTape(tape('BENCH', 8, buckets, tableEarly));
const strongBytes = encodeTape(tape('BENCH', 2, tableStrong));
const lateBytes = encodeTape(tape('BENCH', 3, tableLate));

const orderOne: Order = {
  session, lot: 'LOT-17', request: 'CLAIM-A', finish: 150, tolerance: 0, maximumAge: 100,
  minimum: { amber: 50, green: 40 },
};
const orderTwo: Order = { ...orderOne, request: 'CLAIM-B', maximumAge: 60, tolerance: 20 };
const orderThree: Order = { ...orderOne, request: 'CLAIM-C', maximumAge: 45 };

function handoverFor(order: Order, sources: Buffer[]): Buffer {
  const shift = new Shift(session);
  for (const raw of sources) shift.receive(raw);
  const result = settle(shift, order);
  assert.equal(result.disposition, 'deliver');
  return issue(shift, order);
}

function threeHandovers(): Buffer[] {
  return [
    handoverFor(orderOne, [doorBytes, baseBytes]),
    handoverFor(orderTwo, [doorBytes, baseBytes, strongBytes]),
    handoverFor(orderThree, [doorBytes, baseBytes, lateBytes]),
  ];
}

test('档案按完整字节摘要去重，同号同值但字节不同的原件各自保留', () => {
  const archive = packBale(threeHandovers());
  const view = openBale(archive);
  assert.equal(view.blobs.length, 4);
  assert.deepEqual(view.entries.map(e => e.request), ['CLAIM-A', 'CLAIM-B', 'CLAIM-C']);
  assert.deepEqual(view.entries.map(e => e.references.length), [2, 3, 3]);
  // 进场带与分桶带被三笔共享，只存一份。
  const door = view.blobs.find(b => b.desk === 'DOOR')!;
  const shared = view.entries.filter(e => e.references.includes(door.checksum));
  assert.equal(shared.length, 3);
});

test('合并前后各笔领取的依据与重算结果逐字节、逐字段一致', () => {
  const handovers = threeHandovers();
  const before = handovers.map(open);
  const archive = packBale(handovers);
  for (const [i, handover] of handovers.entries()) {
    const rebuilt = extractBale(archive, before[i].booking.order.request);
    assert.ok(rebuilt.equals(handover));
    assert.equal(digest(rebuilt), before[i].fingerprint);
    const replay = replayBale(archive, before[i].booking.order.request);
    assert.deepEqual(replay.booking, before[i].booking);
    assert.deepEqual(replay.sources, before[i].sources);
    // 重组出的 HAND 仍可用原交接格式读取。
    assert.deepEqual(open(rebuilt).booking, before[i].booking);
  }
});

test('不同有效时限保留各自适用的校准来源，不被合并改写', () => {
  const archive = packBale(threeHandovers());
  const ids = ['CLAIM-A', 'CLAIM-B', 'CLAIM-C'].map(request =>
    replayBale(archive, request).booking.allocations[0].calibration.id);
  assert.deepEqual(ids, ['TABLE-1', 'TABLE-2', 'TABLE-3']);
  const intakeCal = replayBale(archive, 'CLAIM-A').booking.intake?.calibration.id;
  assert.equal(intakeCal, 'PLATFORM-1');
});

test('档案真实大小小于分别保留三份原交接文件', () => {
  const handovers = threeHandovers();
  const separate = handovers.reduce((size, item) => size + item.length, 0);
  const archive = packBale(handovers);
  assert.ok(archive.length < separate);
  // 共享的两份原件在档案中只占一份空间。
  const view = openBale(archive);
  const stored = view.blobs.reduce((size, blob) => size + blob.length, 0);
  const duplicated = handovers.reduce((size, item) =>
    size + unpackHandover(item).tapes.reduce((sum, tape) => sum + tape.payload.length, 0), 0);
  assert.ok(stored < duplicated);
});

test('单个原件损坏只令引用它的领取缺少引用，其他领取仍可独立核验', () => {
  const handovers = threeHandovers();
  const archive = packBale(handovers);
  const view = openBale(archive);
  const lateBlob = view.blobs.find(b => b.serial === 3)!;
  const damaged = Buffer.from(archive);
  damaged[lateBlob.offset + lateBlob.length - 1] ^= 1;
  const scan = openBale(damaged);
  assert.equal(scan.blobs.find(b => b.checksum === lateBlob.checksum)?.ok, false);
  const byRequest = Object.fromEntries(scan.entries.map(e => [e.request, e.state]));
  assert.deepEqual(byRequest['CLAIM-A'], { status: 'complete' });
  assert.deepEqual(byRequest['CLAIM-B'], { status: 'complete' });
  assert.equal(byRequest['CLAIM-C']!.status, 'incomplete');
  if (byRequest['CLAIM-C']!.status === 'incomplete') {
    assert.deepEqual(byRequest['CLAIM-C']!.missing, [lateBlob.checksum]);
  }
  // 未受影响的领取照常打开并重算。
  assert.ok(extractBale(damaged, 'CLAIM-A').equals(handovers[0]));
  assert.doesNotThrow(() => replayBale(damaged, 'CLAIM-B'));
  // 受损领取明确报错，不输出猜测的交接文件。
  assert.throws(() => extractBale(damaged, 'CLAIM-C'), (error: unknown) =>
    error instanceof TapeIssue && error.code === 'unavailable' && /缺少引用/.test(error.message));
  assert.throws(() => replayBale(damaged, 'CLAIM-C'), /缺少引用/);
});

test('共享原件损坏会同时标记所有引用它的领取', () => {
  const archive = packBale(threeHandovers());
  const view = openBale(archive);
  const shared = view.blobs.find(b => b.desk === 'DOOR')!;
  const damaged = Buffer.from(archive);
  damaged[shared.offset] ^= 1;
  const scan = openBale(damaged);
  for (const entry of scan.entries) {
    assert.equal(entry.state.status, 'incomplete');
    if (entry.state.status === 'incomplete') assert.ok(entry.state.missing.includes(shared.checksum));
  }
});

test('目录损坏或整份截断时拒绝整档读取，不产生虚假的完整领取', () => {
  const archive = packBale(threeHandovers());
  const corruptedDirectory = Buffer.from(archive);
  corruptedDirectory[41] ^= 1; // 落在目录区
  assert.throws(() => openBale(corruptedDirectory), (error: unknown) =>
    error instanceof TapeIssue && error.code === 'digest');
  assert.throws(() => openBale(archive.subarray(0, archive.length - 5)), /截断/);
  const wrongMagic = Buffer.from(archive);
  wrongMagic[0] = 7;
  assert.throws(() => openBale(wrongMagic), /BALE/);
});

test('重复申领编号或重复交接文件被拒绝，空入参也明确报错', () => {
  const handovers = threeHandovers();
  assert.throws(() => packBale([]), /归档领取数/);
  assert.throws(() => packBale([handovers[0], handovers[0]]), /重复收纳同一份交接文件/);
  // 同申领编号但内容不同（结算时点不同）的另一份单据。
  const duplicate = handoverFor({ ...orderOne, finish: 148 }, [doorBytes, baseBytes]);
  assert.notEqual(digest(duplicate), digest(handovers[0]));
  assert.throws(() => packBale([handovers[0], duplicate]), /同一申领编号/);
});

test('不是档案的字节不会被当作 BALE 读取', () => {
  assert.throws(() => openBale(doorBytes), /BALE/);
  assert.throws(() => openBale(Buffer.from([1, 2, 3])), (error: unknown) => error instanceof TapeIssue);
  assert.throws(() => openBale(Buffer.alloc(8, 7)), /BALE/);
  assert.throws(() => replayBale(packBale(threeHandovers()), 'NO-SUCH'), /没有这笔领取/);
});

test('同号原件的两个不同版本不会因编号相同而并档', () => {
  const alteredTape: Tape = { ...tape('BENCH', 8, buckets, tableEarly), segments: [
    buckets, { ...tableEarly, entries: [{ ...tableEarly.entries[0], id: 'TABLE-1-RENAMED' }] },
  ] };
  const altered = encodeTape(alteredTape);
  assert.notEqual(digest(altered), digest(baseBytes));
  const first = handoverFor(orderOne, [doorBytes, baseBytes]);
  const second = handoverFor({ ...orderOne, request: 'CLAIM-D' }, [doorBytes, altered]);
  const view = openBale(packBale([first, second]));
  assert.equal(view.blobs.length, 3);
  assert.equal(view.blobs.filter(b => b.desk === 'BENCH').length, 2);
  // 两个版本净重结论仍一致。
  assert.deepEqual(replayBale(packBale([first, second]), 'CLAIM-D').booking.amounts,
    open(first).booking.amounts);
});

test('归档命令行可打包、查看、拆出并异地重放', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'sortdesk-bale-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 8000 });
  const handovers = threeHandovers();
  const paths = ['a.hand', 'b.hand', 'c.hand'].map(name => join(dir, name));
  for (const [i, path] of paths.entries()) await writeFile(path, handovers[i]);
  const archivePath = join(dir, 'bundle.bale');
  const packed = invoke('pack', archivePath, ...paths);
  assert.equal(packed.status, 0, packed.stderr);
  const summary = JSON.parse(packed.stdout);
  assert.equal(summary.handovers, 3);
  assert.equal(summary.originals, 4);
  const inspection = invoke('archive', archivePath);
  assert.equal(inspection.status, 0, inspection.stderr);
  assert.equal(JSON.parse(inspection.stdout).entries.length, 3);
  const extractedPath = join(dir, 'recovered.hand');
  const unpacked = invoke('unpack', archivePath, 'CLAIM-B', extractedPath);
  assert.equal(unpacked.status, 0, unpacked.stderr);
  assert.ok((await readFile(extractedPath)).equals(handovers[1]));
  const replayed = invoke('replay-bale', archivePath, 'CLAIM-C');
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).booking.disposition, 'deliver');
  // 拆出的文件仍是原交接格式，可走 replay。
  const legacy = invoke('replay', extractedPath);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).booking.order.request, 'CLAIM-B');
});

test('损坏原件在命令行上给出明确的缺少引用错误而非崩溃', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'sortdesk-bale-bad-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 8000 });
  const archive = packBale(threeHandovers());
  const view = openBale(archive);
  const blob = view.blobs.find(b => b.serial === 3)!;
  const damaged = Buffer.from(archive);
  damaged[blob.offset + blob.length - 1] ^= 1;
  const path = join(dir, 'damaged.bale');
  await writeFile(path, damaged);
  const result = invoke('replay-bale', path, 'CLAIM-C');
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).code, 'unavailable');
  const stillGood = invoke('replay-bale', path, 'CLAIM-A');
  assert.equal(stillGood.status, 0, stillGood.stderr);
});
