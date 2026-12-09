import { Input, Output, TapeIssue, digest, hash, invalid, uint } from './binary.js';
import { channels, maxBlock, maxMoment, maxPerBlock, maxTapeBytes, verifyHeader, type Header, type Segment, type Tape } from '../records/sample.js';
import { decodeSegment, describe, encodeSegment, segmentBytes, type SegmentInfo } from './segment.js';

const prefix = 'SORT';
const version = 1;
const directoryLimit = 10_240;
export type Location = SegmentInfo & {
  readonly offset: number;
  readonly length: number;
  readonly hash: string;
};
export type RecordBlock = Location & (
  { readonly status: 'usable'; readonly segment: Segment } |
  { readonly status: 'damaged'; readonly code: TapeIssue['code']; readonly reason: string }
);
export interface TapeView {
  readonly header: Header;
  readonly hash: string;
  readonly blocks: readonly RecordBlock[];
}

export function encodeTape(tape: Tape): Buffer {
  verifyHeader(tape);
  const out = new Output(directoryLimit).word(tape.desk).word(tape.session)
    .count(tape.serial).count(uint(tape.segments.length, maxBlock, '分段数', 1));
  const seen = new Set<string>();
  const bodies: Buffer[] = [];
  for (const segment of tape.segments) {
    const payload = encodeSegment(segment);
    const info = describe(segment);
    if (seen.has(info.id)) invalid('duplicate', '目录登记了两次同一分段');
    seen.add(info.id);
    out.word(info.id).word(info.scale).byte(channels.indexOf(info.channel)).count(info.count)
      .count(info.starts).count(info.ends).count(payload.length).append(hash(payload));
    bodies.push(payload);
  }
  const directory = out.end();
  const packet = new Output(maxTapeBytes).append(Buffer.from(prefix)).byte(version)
    .fixed(directory.length).append(hash(directory)).append(directory);
  for (const body of bodies) packet.append(body);
  return packet.end();
}

function entries(input: Input): { header: Header; layout: Omit<Location, 'offset'>[] } {
  input.magic(prefix);
  if (input.byte() !== version) invalid('syntax', '当前无法读取该版称重带', 4);
  const n = uint(input.fixed(), directoryLimit, '目录大小', 1);
  const want = input.block(32);
  const start = input.offset;
  const bytes = input.block(n);
  if (!hash(bytes).equals(want)) invalid('digest', '目录损坏，无法确认后续位置', start);
  const directory = new Input(bytes, start);
  const header = {
    desk: directory.word('录入台编号'),
    session: directory.word('班次号'),
    serial: directory.count(65535, '来件序号'),
  };
  verifyHeader(header);
  const size = uint(directory.count(maxBlock, '分段数'), maxBlock, '分段数', 1);
  const layout: Omit<Location, 'offset'>[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < size; i += 1) {
    const id = directory.word('分段编号');
    const scale = directory.word('秤台编号');
    const channel = channels[directory.byte()];
    if (!channel) invalid('syntax', '目录通道无效', directory.offset - 1);
    const count = uint(directory.count(maxPerBlock, '条数'), maxPerBlock, '条数', 1);
    const starts = directory.count(maxMoment, '段开始');
    const ends = uint(directory.count(maxMoment, '段结束'), maxMoment, '段结束', starts);
    const length = uint(directory.count(segmentBytes, '段长度'), segmentBytes, '段长度', 1);
    if (seen.has(id)) invalid('duplicate', '目录登记了两次同一分段');
    seen.add(id);
    layout.push({ id, scale, channel, count, starts, ends, length, hash: directory.block(32).toString('hex') });
  }
  directory.done();
  return { header, layout };
}

export function inspectTape(raw: Buffer): TapeView {
  if (raw.length > maxTapeBytes) invalid('size', '称重带超出接收上限');
  const reader = new Input(raw);
  const { header, layout } = entries(reader);
  const declared = layout.reduce((size, location) => size + location.length, 0);
  if (declared !== reader.remaining) invalid('size', '实际来件和目录登记长度不符', reader.offset);
  const blocks = layout.map((entry): RecordBlock => {
    const full = { ...entry, offset: reader.offset };
    const body = reader.block(entry.length);
    if (digest(body) !== entry.hash) {
      return { ...full, status: 'damaged', code: 'digest', reason: '称重段的字节摘要不同' };
    }
    try {
      return { ...full, status: 'usable', segment: decodeSegment(body, full, full.offset) };
    } catch (error) {
      if (!(error instanceof TapeIssue)) throw error;
      return { ...full, status: 'damaged', code: error.code, reason: error.message };
    }
  });
  return { header, blocks, hash: digest(raw) };
}

export function extract(raw: Buffer, id: string): { block: Location; sample: Buffer } {
  const scanned = inspectTape(raw);
  const actual = scanned.blocks.find(block => block.id === id);
  if (!actual || actual.status !== 'usable') invalid('unavailable', '没有找到可核对的称重段');
  const { offset, length, channel, scale, starts, ends, count, hash: fingerprint } = actual;
  return { sample: Buffer.from(raw.subarray(offset, offset + length)),
    block: { id, offset, length, channel, scale, starts, ends, count, hash: fingerprint } };
}
