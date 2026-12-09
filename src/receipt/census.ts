import { inspectTape } from '../wire/tape.js';
import { hashString, ident, invalid, TapeIssue, uint } from '../wire/binary.js';
import { type Header, maxTapeBytes } from '../records/sample.js';
import { tapeKey } from '../desk/intake.js';

export interface ExpectedTape {
  readonly desk: string;
  readonly serial: number;
  readonly hash: string;
  readonly required: boolean;
}
export interface Census {
  readonly session: string;
  readonly tapes: readonly ExpectedTape[];
}
export interface Received {
  readonly name: string;
  readonly bytes: Buffer;
}
interface Checked {
  readonly name: string;
  readonly hash: string;
  readonly header: Header;
  readonly bad: readonly string[];
}
interface Noted {
  readonly name: string;
  readonly detail: string;
}
export interface CensusRow {
  readonly desk: string;
  readonly serial: number;
  readonly expected: string;
  readonly required: boolean;
  readonly state: 'missing' | 'complete' | 'mismatch' | 'conflict' | 'damaged';
  readonly samples: readonly string[];
  readonly badBlocks: readonly string[];
}
export interface Tally {
  readonly session: string;
  readonly pass: boolean;
  readonly rows: readonly CensusRow[];
  readonly unreadable: readonly Noted[];
  readonly unrelated: readonly Noted[];
  readonly bytes: number;
}

function expected(r: Census): Map<string, ExpectedTape> {
  ident(r.session, '班次号');
  uint(r.tapes.length, 48, '应到称重带', 1);
  const entries = new Map<string, ExpectedTape>();
  for (const t of r.tapes) {
    const key = tapeKey(t);
    hashString(t.hash);
    if (typeof t.required !== 'boolean') invalid('syntax', '必收项应明确登记是或否');
    if (entries.has(key)) invalid('duplicate', '预计到件中有编号重复');
    entries.set(key, t);
  }
  return entries;
}

function state(target: ExpectedTape, entries: readonly Checked[]): CensusRow['state'] {
  if (!entries.length) return 'missing';
  if (new Set(entries.map(row => row.hash)).size > 1) return 'conflict';
  if (entries[0].bad.length) return 'damaged';
  return entries[0].hash === target.hash ? 'complete' : 'mismatch';
}

function row(t: ExpectedTape, values: readonly Checked[]): CensusRow {
  return {
    desk: t.desk, serial: t.serial, expected: t.hash, required: t.required,
    state: state(t, values),
    samples: values.map(x => x.name),
    badBlocks: [...new Set(values.flatMap(x => x.bad))].sort(),
  };
}

export function auditArrival(plan: Census, mail: readonly Received[]): Tally {
  const roster = expected(plan);
  uint(mail.length, 64, '收到的来件数量');
  const names = new Set<string>();
  const arrived = new Map<string, Checked[]>();
  const unreadable: Noted[] = [];
  const unrelated: Noted[] = [];
  let bytes = 0;
  for (const { name, bytes: raw } of mail) {
    ident(name, '送件标识');
    if (names.has(name)) invalid('duplicate', '送件标识有重复');
    names.add(name);
    bytes += raw.length;
    if (bytes > 10 * maxTapeBytes) invalid('size', '核对带的总字节量超过柜台限额');
    let scanned;
    try {
      scanned = inspectTape(raw);
    } catch (error) {
      if (!(error instanceof TapeIssue)) throw error;
      unreadable.push({ name, detail: error.message });
      continue;
    }
    const key = tapeKey(scanned.header);
    if (scanned.header.session !== plan.session || !roster.has(key)) {
      unrelated.push({ name, detail: '此来件不属于本班次期望清单' });
      continue;
    }
    const bucket = arrived.get(key) ?? [];
    bucket.push({ name, hash: scanned.hash, header: scanned.header,
      bad: scanned.blocks.filter(b => b.status === 'damaged').map(b => b.id) });
    arrived.set(key, bucket);
  }
  const rows = [...roster.entries()].map(([key, t]) => row(t, arrived.get(key) ?? []));
  const pass = !unreadable.length && rows.every(r => r.state === 'complete' || (r.state === 'missing' && !r.required));
  return { session: plan.session, pass, rows, unreadable, unrelated, bytes };
}
