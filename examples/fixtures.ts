import type { Segment, Tape } from '../src/records/sample.js';
import type { Order } from '../src/desk/booking.js';
import { Shift } from '../src/desk/intake.js';
import { encodeTape, inspectTape } from '../src/wire/tape.js';

export const session = 'DEMO-17';
export const order: Order = {
  session, lot: 'LOT-17', request: 'CLAIM-1', finish: 150, tolerance: 0, maximumAge: 100,
  minimum: { amber: 50, green: 40 },
};
export const inputSegment: Segment = {
  id: 'OPEN', scale: 'PLATFORM', channel: 'intake',
  entries: [{ kind: 'in', id: 'LOT-17', at: 100, raw: 1120 }],
};
export const calibrationSegment: Segment = {
  id: 'CHECK-A', scale: 'PLATFORM', channel: 'calibration',
  entries: [{ kind: 'check', id: 'PLATFORM-1', at: 60, empty: 1000, read: 1100, reference: 100 }],
};
export const binsSegment: Segment = {
  id: 'BUCKETS', scale: 'TABLE', channel: 'sorting',
  entries: [
    { kind: 'out', id: 'BUCKET-1', at: 115, parent: 'LOT-17', material: 'amber', raw: 120 },
    { kind: 'out', id: 'BUCKET-2', at: 120, parent: 'LOT-17', material: 'green', raw: 80 },
    { kind: 'out', id: 'BUCKET-3', at: 145, parent: 'LOT-17', material: 'clear', raw: 40 },
  ],
};
export const tableSegment: Segment = {
  id: 'CHECK-B', scale: 'TABLE', channel: 'calibration',
  entries: [{ kind: 'check', id: 'TABLE-1', at: 90, empty: 0, read: 200, reference: 100 }],
};
export function tape(desk: string, serial: number, ...segments: Segment[]): Tape {
  return { desk, serial, session, segments };
}
export const sources: Tape[] = [
  tape('DOOR', 1, inputSegment, calibrationSegment), tape('BENCH', 8, binsSegment, tableSegment),
];
export function examples() {
  return sources.map(encodeTape);
}
export function configured(...inputs: Buffer[]): Shift {
  const shift = new Shift(session);
  for (const raw of inputs) shift.receive(raw);
  return shift;
}
export function broken(bytes: Buffer, segment: string): Buffer {
  const selected = inspectTape(bytes).blocks.find(x => x.id === segment);
  if (!selected) throw new Error('missing fixture segment');
  const output = Buffer.from(bytes);
  output[selected.offset + selected.length - 1] ^= 1;
  return output;
}
