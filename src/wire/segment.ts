import { Input, Output, invalid } from './binary.js';
import {
  lossReasons, materials, maxMass, maxMoment, maxPerBlock, validateSegment,
  type Channel, type Entry, type Segment,
} from '../records/sample.js';

export const segmentBytes = 16_384;
export interface SegmentInfo {
  readonly id: string;
  readonly scale: string;
  readonly channel: Channel;
  readonly count: number;
  readonly starts: number;
  readonly ends: number;
}

export function describe(segment: Segment): SegmentInfo {
  return {
    id: segment.id, scale: segment.scale, channel: segment.channel,
    count: segment.entries.length, starts: segment.entries[0].at, ends: segment.entries.at(-1)!.at,
  };
}

export function encodeSegment(segment: Segment): Buffer {
  validateSegment(segment);
  const info = describe(segment);
  const out = new Output(segmentBytes).count(info.starts).count(info.count);
  let last = info.starts;
  for (const entry of segment.entries) {
    out.count(entry.at - last).word(entry.id, '记录号');
    last = entry.at;
    switch (entry.kind) {
      case 'in':
        out.count(entry.raw);
        break;
      case 'check':
        out.count(entry.empty).count(entry.read).count(entry.reference);
        break;
      case 'out':
        out.byte(materials.indexOf(entry.material)).word(entry.parent).count(entry.raw);
        break;
      case 'missing':
        out.byte(0x80 | materials.indexOf(entry.material)).word(entry.parent).byte(lossReasons.indexOf(entry.reason));
        break;
    }
  }
  return out.end();
}

function sorting(input: Input, at: number, id: string): Entry {
  const flags = input.byte();
  if ((flags & 0x7c) !== 0 || (flags & 3) >= materials.length) {
    invalid('syntax', '分桶记录的类别位无效', input.offset - 1);
  }
  const material = materials[flags & 3];
  const parent = input.word('来源编号');
  if (flags & 0x80) {
    const reason = lossReasons[input.byte()];
    if (!reason) invalid('syntax', '缺测原因编码无效', input.offset - 1);
    return { at, id, parent, material, reason, kind: 'missing' };
  }
  return { at, id, parent, material, kind: 'out', raw: input.count(maxMass, '分桶秤读数') };
}

export function decodeSegment(source: Buffer, info: SegmentInfo, offset = 0): Segment {
  if (source.length > segmentBytes) invalid('size', '称重段超出范围', offset);
  const input = new Input(source, offset);
  let previous = input.count(maxMoment, '分段开始时点');
  const n = input.count(maxPerBlock, '条数');
  if (n !== info.count || previous !== info.starts || n === 0) {
    invalid('conflict', '分段正文与目录记录数量或开始时点不符', offset);
  }
  const entries: Entry[] = [];
  for (let i = 0; i < n; i += 1) {
    const increment = input.count(maxMoment - previous, '时点差');
    const at = previous + increment;
    previous = at;
    const id = input.word('记录号');
    switch (info.channel) {
      case 'intake':
        entries.push({ kind: 'in', at, id, raw: input.count(maxMass, '进场秤读数') });
        break;
      case 'sorting': entries.push(sorting(input, at, id)); break;
      case 'calibration':
        entries.push({
          kind: 'check', id, at, empty: input.count(maxMass, '空秤读数'),
          read: input.count(maxMass, '载荷读数'), reference: input.count(maxMass, '参考物的记录量'),
        });
        break;
    }
  }
  input.done();
  if (previous !== info.ends) invalid('conflict', '分段的结束时点与目录不符', offset);
  const s = { ...info, entries };
  const actual = { id: s.id, scale: s.scale, channel: s.channel, entries: s.entries };
  validateSegment(actual);
  return actual;
}
