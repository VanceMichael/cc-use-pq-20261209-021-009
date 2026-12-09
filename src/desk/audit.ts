import { ident, invalid, uint } from '../wire/binary.js';
import { maxMoment, materials, type Material } from '../records/sample.js';
import { checkOrder, settle, type Booking, type Order } from './booking.js';
import type { Origin, Shift } from './intake.js';

export interface Checkpoint {
  readonly from: number;
  readonly through: number;
  readonly desk?: string;
}
export interface WindowEvidence {
  readonly moments: Checkpoint;
  readonly intakeIds: readonly string[];
  readonly sortingIds: readonly string[];
  readonly scales: readonly string[];
  readonly unresolved: readonly Origin[];
  readonly rawTotals: Readonly<Record<Material, number>>;
  readonly explicitMissing: Readonly<Record<Material, number>>;
}
export function windowEvidence(shift: Shift, window: Checkpoint): WindowEvidence {
  const from = uint(window.from, maxMoment, '窗口开始');
  const through = uint(window.through, maxMoment, '窗口结束', from);
  const desk = window.desk === undefined ? undefined : ident(window.desk, '录入台编号');
  const { accessible, damage } = shift.survey();
  const intakeIds = new Set<string>();
  const sortingIds = new Set<string>();
  const scales = new Set<string>();
  const rawTotals = { amber: 0, green: 0, clear: 0 };
  const explicitMissing = { amber: 0, green: 0, clear: 0 };
  for (const { entry, origin } of accessible) {
    if (entry.at < from || entry.at > through || (desk !== undefined && origin.desk !== desk)) continue;
    scales.add(origin.block.scale);
    switch (entry.kind) {
      case 'in': intakeIds.add(entry.id); break;
      case 'out':
        sortingIds.add(entry.id);
        rawTotals[entry.material] += entry.raw;
        break;
      case 'missing':
        sortingIds.add(entry.id);
        explicitMissing[entry.material] += 1;
        break;
    }
  }
  const unresolved = damage.filter(item => item.block.ends >= from && item.block.starts <= through
    && (desk === undefined || item.desk === desk));
  return {
    moments: { from, through, ...(desk === undefined ? {} : { desk }) }, unresolved,
    intakeIds: [...intakeIds].sort(), sortingIds: [...sortingIds].sort(), scales: [...scales].sort(), rawTotals, explicitMissing,
  };
}
export interface Progress {
  readonly before: Booking;
  readonly after: Booking;
  readonly resolved: readonly string[];
  readonly intervening: WindowEvidence | null;
  readonly changes: readonly { material: Material; before: number; after: number }[];
}

export function compareAt(shift: Shift, initial: Order, end: number): Progress {
  checkOrder(initial);
  const later = uint(end, maxMoment, '新的结算时点', initial.finish);
  const before = settle(shift, initial);
  const after = settle(shift, { ...initial, finish: later });
  const still = new Set(after.issues.map(x => x.category + ':' + (x.id ?? x.detail)));
  const resolved = before.issues.flatMap(x => {
    const code = x.category + ':' + (x.id ?? x.detail);
    return still.has(code) ? [] : [code];
  });
  return { before, after, resolved,
    intervening: later === initial.finish ? null : windowEvidence(shift, { from: initial.finish + 1, through: later }),
    changes: materials.filter(m => before.amounts[m] !== after.amounts[m])
      .map(material => ({ material, before: before.amounts[material], after: after.amounts[material] })),
  };
}

export function bulkOrders(shift: Shift, rows: readonly Order[]): Booking[] {
  uint(rows.length, 64, '核对的领用单数', 1);
  const visited = new Set<string>();
  for (const row of rows) {
    if (visited.has(row.request)) invalid('duplicate', '此次查询包含重复领用请求编号');
    visited.add(row.request);
  }
  return rows.map(row => settle(shift, row));
}
