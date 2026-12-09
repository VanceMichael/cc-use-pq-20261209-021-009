import assert from 'node:assert/strict';
import { test } from 'node:test';
import { broken, examples, inputSegment, sources, tape, binsSegment, session } from '../examples/fixtures.js';
import { Input, Output, TapeIssue, digest, hash } from '../src/wire/binary.js';
import { channels, maxTapeBytes, type Segment } from '../src/records/sample.js';
import { describe, decodeSegment, encodeSegment } from '../src/wire/segment.js';
import { encodeTape, extract, inspectTape } from '../src/wire/tape.js';
import { coverage } from '../src/records/summary.js';

function issue(code: TapeIssue['code'], at?: number) {
  return (value: unknown) => value instanceof TapeIssue && value.code === code
    && (at === undefined || at === value.offset);
}
test('整数的跨界值获得唯一编码和准确读取', () => {
  const values = [0, 1, 127, 128, 255, 16383, 16384, 65535, 0xffff_ffff];
  const writer = new Output(128);
  for (const n of values) writer.count(n);
  const encoded = writer.end();
  const reader = new Input(encoded, 60);
  assert.deepEqual(values.map(() => reader.count(0xffff_ffff, '数字')), values);
  assert.equal(reader.offset, encoded.length + 60);
  reader.done();
  assert.throws(() => reader.byte(), issue('size', encoded.length + 60));
  assert.throws(() => writer.count(0x1_0000_0000), issue('range'));
  assert.throws(() => writer.count(-2), issue('range'));
});
test('不完整和不规范的整数不能绕过边界或字段顺序', () => {
  assert.throws(() => new Input(Buffer.from([128, 0]), 9).count(200, '标记'), issue('syntax', 9));
  assert.throws(() => new Input(Buffer.from([0x80]), 10).count(120, '字节'), issue('size', 11));
  const repeated = new Input(Buffer.alloc(7, 0x80), 1);
  assert.throws(() => repeated.count(0xffffffff, '数字'), issue('size', 1));
  assert.throws(() => new Input(Buffer.from([0x81, 1])).count(127, '字节'), issue('range', 0));
  assert.throws(() => new Input(Buffer.from([1, 0xd1])).word('来件'), issue('syntax', 1));
  assert.throws(() => new Output(1).fixed(10), issue('size'));
  assert.throws(() => new Input(Buffer.from([1])).done(), issue('size', 0));
});
test('冻结源可逐段重读且能够原样再写', () => {
  for (const item of sources) {
    const bytes = encodeTape(item);
    const read = inspectTape(bytes);
    assert.equal(read.header.session, session);
    assert.equal(read.header.desk, item.desk);
    assert.equal(read.header.serial, item.serial);
    assert.equal(read.hash, digest(bytes));
    for (const [i, block] of read.blocks.entries()) {
      assert.equal(block.status, 'usable');
      if (block.status === 'usable') {
        assert.deepEqual(block.segment, item.segments[i]);
        const { sample, block: ref } = extract(bytes, block.id);
        assert.equal(ref.offset, block.offset);
        assert.equal(ref.length, sample.length);
        assert.equal(digest(sample), block.hash);
        assert.deepEqual(decodeSegment(sample, ref, ref.offset), block.segment);
      }
    }
    assert.deepEqual(read.blocks.map(b => b.channel), item.segments.map(s => s.channel));
  }
});
test('没有读数和读到零各自保留格式，不能误读成同一份数值', () => {
  const segment: Segment = { id: 'DIFF', scale: 'TABLE', channel: 'sorting', entries: [
    { kind: 'out', at: 1, id: 'A', raw: 0, material: 'clear', parent: 'LOT' },
    { kind: 'missing', at: 1, id: 'B', reason: 'unstable', material: 'clear', parent: 'LOT' },
  ] };
  const data = encodeSegment(segment);
  const back = decodeSegment(data, describe(segment));
  assert.deepEqual(back.entries, segment.entries);
  const second = back.entries[1];
  assert.equal(second.kind, 'missing');
  assert.equal(Object.hasOwn(second, 'raw'), false);
  assert.notEqual(digest(encodeSegment({ ...segment, entries: [segment.entries[0]] })),
    digest(encodeSegment({ ...segment, entries: [segment.entries[1]] })));
});
test('编号、时间、通道和校准读数共同决定可写记录', () => {
  const out = binsSegment.entries[0];
  assert.throws(() => encodeSegment({ ...binsSegment, entries: [out, out] }), issue('duplicate'));
  assert.throws(() => encodeSegment({ ...binsSegment, entries: [{ ...out, at: 99 }, { ...out, id: 'X', at: 92 }] }), issue('range'));
  assert.throws(() => encodeSegment({ ...binsSegment, channel: 'intake' }), issue('syntax'));
  assert.throws(() => encodeTape(tape('BENCH', 1, binsSegment, binsSegment)), issue('duplicate'));
  const check = { id: 'CAL', scale: 'TABLE', channel: 'calibration' as const, entries: [
    { kind: 'check' as const, at: 1, id: 'A', empty: 3, read: 2, reference: 9 },
  ] };
  assert.throws(() => encodeSegment(check), issue('range'));
  assert.throws(() => encodeTape({ ...sources[0], serial: 0 }), issue('range'));
});
test('目录破损、截短和额外字节不产生虚假的好段', () => {
  const [a] = examples();
  const early = Buffer.from(a);
  early[41] ^= 1;
  assert.throws(() => inspectTape(early), issue('digest', 41));
  const magic = Buffer.from(a);
  magic[0] = 7;
  assert.throws(() => inspectTape(magic), issue('syntax', 0));
  const version = Buffer.from(a);
  version[4] = 5;
  assert.throws(() => inspectTape(version), issue('syntax', 4));
  for (const size of [0, 4, 9, 40, 41, a.length - 1]) {
    assert.throws(() => inspectTape(a.subarray(0, size)), issue('size'));
  }
  assert.throws(() => inspectTape(Buffer.concat([a, Buffer.from([0])])), issue('size'));
  assert.throws(() => inspectTape(Buffer.alloc(maxTapeBytes + 1)), issue('size'));
});
test('受损分段独立诊断，其余位置仍按最初目录可查', () => {
  const [a, b] = examples();
  const damaged = broken(b, 'BUCKETS');
  const found = inspectTape(damaged);
  assert.deepEqual(found.blocks.map(x => x.status), ['damaged','usable']);
  assert.throws(() => extract(damaged, 'BUCKETS'), issue('unavailable'));
  const untouched = extract(b, 'CHECK-B');
  const actual = extract(damaged, 'CHECK-B');
  assert.deepEqual(actual, untouched);
  assert.notEqual(found.hash, inspectTape(b).hash);
  assert.equal(inspectTape(a).blocks.every(x => x.status === 'usable'), true);
});
test('字节校验通过仍重新检查正文时点和类型', () => {
  const raw = encodeTape(tape('DEMO', 6, inputSegment));
  const first = inspectTape(raw).blocks[0];
  raw[first.offset] ^= 1;
  const directory = raw.subarray(41, first.offset);
  hash(raw.subarray(first.offset)).copy(directory, directory.length - 32);
  hash(directory).copy(raw, 9);
  const found = inspectTape(raw).blocks[0];
  assert.equal(found.status, 'damaged');
  if (found.status === 'damaged') assert.equal(found.code, 'conflict');
  assert.equal(found.id, 'OPEN');
});
test('覆盖查询分别返回可读、坏段和完全不知情的范围', () => {
  const [, b] = examples();
  const q = { from: 100, through: 160, channel: 'sorting' as const };
  const before = coverage(inspectTape(b), q)[0];
  const after = coverage(inspectTape(broken(b, 'BUCKETS')), q)[0];
  assert.equal(before.knownEvents, 3);
  assert.deepEqual(before.rawBounds, { min: 40, max: 120 });
  assert.deepEqual(before.readable, [{ from: 115, through: 145 }]);
  assert.deepEqual(before.unknown, [{ from: 100, through: 114 }, { from: 146, through: 160 }]);
  assert.deepEqual(after.unknown, before.unknown);
  assert.deepEqual(after.damaged, before.readable);
  assert.equal(after.maximumMissingCount, 3);
  assert.equal(after.knownEvents, 0);
  assert.equal(after.rawBounds, null);
});
test('固定种子生成的有效称重带往返字节规范，截短时物料不会输出', () => {
  let seed = 13;
  const next = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed; };
  for (let round = 1; round <= 20; round += 1) {
    let at = next() % 1000;
    const entries = Array.from({ length: next() % 25 + 12 }, (_, i) => {
      at += next() % 9999;
      return { kind: 'in' as const, at, id: 'LOT-' + i, raw: next() % 120000 };
    });
    const file = tape('CLASS', round, { ...inputSegment, entries });
    const buf = encodeTape(file);
    const view = inspectTape(buf);
    assert.equal(view.blocks[0].status, 'usable');
    if (view.blocks[0].status === 'usable') {
      assert.deepEqual(encodeTape({ ...view.header, segments: [view.blocks[0].segment] }), buf);
    }
    const end = next() % buf.length;
    assert.throws(() => inspectTape(buf.subarray(0, end)), issue('size'));
  }
  assert.deepEqual(channels, ['intake','sorting','calibration']);
});

test('格式仅认可唯一整数表示，段末时点必须复算一致', () => {
  const original = encodeSegment(binsSegment);
  const info = describe(binsSegment);
  assert.throws(() => decodeSegment(original, { ...info, count: info.count + 1 }, 200), issue('conflict', 200));
  assert.throws(() => decodeSegment(original, { ...info, ends: info.ends + 1 }, 300), issue('conflict', 300));
  const where = new Input(original);
  where.count(1000,'开始');
  where.count(1000,'段长');
  where.count(1000,'时间差');
  where.word('第一条记录');
  const extra = Buffer.from(original);
  extra[where.offset] = 127;
  assert.throws(() => decodeSegment(extra,info),issue('syntax',where.offset));
  assert.throws(() => decodeSegment(Buffer.concat([original,Buffer.from([9])]), info),issue('size'));
  assert.deepEqual(decodeSegment(original,info).entries.map(e=>e.at),[115,120,145]);
});
