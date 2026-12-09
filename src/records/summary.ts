import { maxMoment, type Channel, type Entry } from './sample.js';
import { uint } from '../wire/binary.js';
import type { RecordBlock, TapeView } from '../wire/tape.js';

export interface CoverageRequest {
  readonly from: number;
  readonly through: number;
  readonly channel?: Channel;
}
interface Range {
  readonly from: number;
  readonly through: number;
}
export interface EvidenceGroup {
  readonly scale: string;
  readonly channel: Channel;
  readonly readable: readonly Range[];
  readonly damaged: readonly Range[];
  readonly unknown: readonly Range[];
  readonly knownEvents: number;
  readonly maximumMissingCount: number;
  readonly rawBounds: { min: number; max: number } | null;
}
interface Group { scale: string; channel: Channel; blocks: RecordBlock[] }
type Groups = Map<string, Group>;

function merge(ranges: Range[]): Range[] {
  ranges.sort((a, b) => a.from - b.from || a.through - b.through);
  const joined: Range[] = [];
  for (const part of ranges) {
    const latest = joined.at(-1);
    if (latest && part.from <= latest.through + 1) {
      joined[joined.length - 1] = { from: latest.from, through: Math.max(latest.through, part.through) };
    } else {
      joined.push(part);
    }
  }
  return joined;
}
function between(filled: Range[], from: number, through: number): Range[] {
  const holes: Range[] = [];
  let cursor = from;
  for (const known of filled) {
    if (known.from > cursor) holes.push({ from: cursor, through: known.from - 1 });
    cursor = known.through + 1;
  }
  if (cursor <= through) holes.push({ from: cursor, through });
  return holes;
}
function gather(tape: TapeView, request: CoverageRequest): Groups {
  const out: Groups = new Map();
  for (const block of tape.blocks) {
    if (request.channel !== undefined && block.channel !== request.channel) continue;
    const key = block.scale + '/' + block.channel;
    const group = out.get(key) ?? { scale: block.scale, channel: block.channel, blocks: [] };
    group.blocks.push(block);
    out.set(key, group);
  }
  return out;
}

function weight(entry: Entry): number | undefined {
  switch (entry.kind) {
    case 'in':
    case 'out': return entry.raw;
    case 'check': return entry.read;
    default: return undefined;
  }
}
function groupEvidence(one: Group, window: Range): EvidenceGroup {
  const readable: Range[] = [];
  const damaged: Range[] = [];
  let knownEvents = 0;
  let maximumMissingCount = 0;
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const block of one.blocks) {
    const from = Math.max(window.from, block.starts);
    const through = Math.min(window.through, block.ends);
    if (from > through) continue;
    if (block.status === 'damaged') {
      maximumMissingCount += block.count;
      damaged.push({ from, through });
      continue;
    }
    readable.push({ from, through });
    for (const record of block.segment.entries) {
      if (record.at < from || record.at > through) continue;
      knownEvents += 1;
      const raw = weight(record);
      if (raw !== undefined) {
        minimum = Math.min(raw, minimum);
        maximum = Math.max(raw, maximum);
      }
    }
  }
  return { scale: one.scale, channel: one.channel, readable: merge(readable), damaged: merge(damaged),
    unknown: between(merge([...readable, ...damaged]), window.from, window.through),
    knownEvents, maximumMissingCount, rawBounds: maximum === -Infinity ? null : { min: minimum, max: maximum },
  };
}

export function coverage(tape: TapeView, query: CoverageRequest): EvidenceGroup[] {
  const from = uint(query.from, maxMoment, '开始时点');
  const through = uint(query.through, maxMoment, '结束时点', from);
  return [...gather(tape, query).values()]
    .sort((a, b) => (a.scale + a.channel).localeCompare(b.scale + b.channel, 'en'))
    .map(one => groupEvidence(one, { from, through }));
}
