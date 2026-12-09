import { ident, invalid, uint } from '../wire/binary.js';
import { inspectTape, type Location, type TapeView } from '../wire/tape.js';
import type { Channel, Entry } from '../records/sample.js';

export interface TapeId {
  readonly desk: string;
  readonly serial: number;
}
export interface Origin {
  readonly desk: string;
  readonly serial: number;
  readonly tape: string;
  readonly block: Location;
}
export interface Located {
  readonly entry: Entry;
  readonly origin: Origin;
}
interface Retained {
  readonly bytes: Buffer;
  readonly scan: TapeView;
}

const maxSources = 24;
const maxStored = 8 * 1024 * 1024;

export function tapeKey(value: TapeId): string {
  return `${ident(value.desk, '录入台')}/${uint(value.serial, 65535, '来件序号', 1)}`;
}

export class Shift {
  private readonly received = new Map<string, Retained>();
  private size = 0;
  readonly session: string;

  constructor(session: string) {
    this.session = ident(session, '班次号');
  }

  receive(raw: Buffer): { hash: string; repeated: boolean; usable: number; damaged: number } {
    const scan = inspectTape(raw);
    if (scan.header.session !== this.session) invalid('conflict', '来件属于另一个班次');
    const key = tapeKey(scan.header);
    const prior = this.received.get(key);
    if (prior && prior.scan.hash !== scan.hash) {
      invalid('duplicate', '同一班次的同号称重带已有不同内容');
    }
    if (!prior) {
      if (this.received.size === maxSources || this.size + raw.length > maxStored) {
        invalid('size', '班次所留原件超过柜台的空间上限');
      }
      this.received.set(key, { bytes: Buffer.from(raw), scan });
      this.size += raw.length;
    }
    const usable = scan.blocks.filter(row => row.status === 'usable').length;
    return { hash: scan.hash, repeated: !!prior, usable, damaged: scan.blocks.length - usable };
  }

  survey(channel?: Channel): { accessible: Located[]; damage: Origin[] } {
    const accessible: Located[] = [];
    const damage: Origin[] = [];
    for (const { scan } of this.received.values()) {
      for (const block of scan.blocks) {
        if (channel !== undefined && channel !== block.channel) continue;
        const { id, channel: kind, scale, offset, length, count, starts, ends, hash } = block;
        const origin = {
          desk: scan.header.desk, serial: scan.header.serial, tape: scan.hash,
          block: { id, channel: kind, scale, offset, length, count, starts, ends, hash },
        };
        if (block.status === 'damaged') {
          damage.push(origin);
        } else {
          for (const entry of block.segment.entries) accessible.push({ origin, entry });
        }
      }
    }
    return structuredClone({ accessible, damage });
  }

  originals(): { id: string; hash: string; bytes: Buffer }[] {
    return [...this.received.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([id, entry]) => ({ id, hash: entry.scan.hash, bytes: Buffer.from(entry.bytes) }));
  }
}
