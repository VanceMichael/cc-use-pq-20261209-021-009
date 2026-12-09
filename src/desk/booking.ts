import { maxMass, maxMoment, materials, type Material } from '../records/sample.js';
import { ident, invalid, uint } from '../wire/binary.js';
import { ScaleBook, type CalibrationProof } from './calibration.js';
import type { Located, Origin, Shift } from './intake.js';

export interface Order {
  readonly session: string;
  readonly lot: string;
  readonly request: string;
  readonly finish: number;
  readonly tolerance: number;
  readonly maximumAge: number;
  readonly minimum: Readonly<Partial<Record<Material, number>>>;
}
export interface Weight {
  readonly id: string;
  readonly at: number;
  readonly net: number;
  readonly origin: Origin;
  readonly calibration: CalibrationProof;
}
export interface Allocation extends Weight {
  readonly material: Material;
}
export interface Hold {
  readonly category: 'missing' | 'damage' | 'duplicate' | 'calibration' | 'balance' | 'minimum' | 'early';
  readonly detail: string;
  readonly id?: string;
  readonly source?: Origin;
}
export interface Booking {
  readonly order: Order;
  readonly disposition: 'deliver' | 'hold';
  readonly blocking: number;
  readonly issues: readonly Hold[];
  readonly intake: Weight | null;
  readonly allocations: readonly Allocation[];
  readonly amounts: Readonly<Record<Material, number>>;
  readonly total: number;
  readonly delta: number | null;
}

export function checkOrder(order: Order): void {
  ident(order.session, '班次号');
  ident(order.lot, '进场筹码组');
  ident(order.request, '领用请求');
  uint(order.finish, maxMoment, '结算时点');
  uint(order.maximumAge, maxMoment, '校准有效期', 1);
  uint(order.tolerance, maxMass, '平衡允许误差');
  for (const [material, count] of Object.entries(order.minimum)) {
    if (!materials.some(item => item === material)) invalid('syntax', '最低领取量的类别无效');
    uint(count, maxMass, '最低领取量');
  }
}

function chronological(left: Located, right: Located): number {
  const leftTag = left.origin.tape + left.origin.block.id + left.entry.id;
  const rightTag = right.origin.tape + right.origin.block.id + right.entry.id;
  return left.entry.at - right.entry.at || (leftTag < rightTag ? -1 : leftTag > rightTag ? 1 : 0);
}
class BookingDesk {
  readonly issues: Hold[] = [];
  blocking = 0;
  private intake: Weight | null = null;
  private intakeTime: number | undefined;
  private readonly allocations: Allocation[] = [];
  private readonly amounts: Record<Material, number> = { amber: 0, green: 0, clear: 0 };
  private readonly register: ScaleBook;

  constructor(private readonly shift: Shift, private readonly order: Order) {
    this.register = new ScaleBook(shift);
  }
  hold(issue: Hold): void {
    this.blocking += 1;
    if (this.issues.length < 24) this.issues.push(issue);
  }
  verifyWeight(row: Located): Weight | null {
    const result = this.register.weigh(row, this.order.maximumAge);
    if (result.status !== 'ready') {
      this.hold({ category: 'calibration', id: row.entry.id, detail: result.reason, source: row.origin });
      return null;
    }
    return { id: row.entry.id, at: row.entry.at, net: result.net, origin: row.origin, calibration: result.proof };
  }
  open(): void {
    const { accessible, damage } = this.shift.survey('intake');
    const candidates = accessible.filter(({ entry }) => entry.id === this.order.lot && entry.at <= this.order.finish);
    const affected = damage.filter(item => item.block.starts <= this.order.finish);
    for (const item of affected) {
      this.hold({ category: 'damage', detail: '来件缺少可验证的进场记录，无法确认这笔领用', source: item });
    }
    if (candidates.length !== 1) {
      this.hold({ category: candidates.length ? 'duplicate' : 'missing',
        detail: candidates.length ? '找到多份同号进场记录' : '此时点还没有登记该组的进场记录' });
      return;
    }
    this.intakeTime = candidates[0].entry.at;
    this.intake = this.verifyWeight(candidates[0]);
  }
  collect(): void {
    const { accessible, damage } = this.shift.survey('sorting');
    const { finish, lot } = this.order;
    const relevant = damage.filter(item => item.block.starts <= finish
      && (this.intakeTime === undefined || item.block.ends >= this.intakeTime));
    for (const item of relevant) {
      this.hold({ category: 'damage', detail: '可能包含该组的分桶段尚无可证记录', source: item });
    }
    const dedup = new Set<string>();
    for (const located of accessible.sort(chronological)) {
      const { entry, origin } = located;
      if ((entry.kind !== 'out' && entry.kind !== 'missing') || entry.parent !== lot || entry.at > finish) continue;
      if (this.intakeTime !== undefined && entry.at < this.intakeTime) {
        this.hold({ category: 'early', id: entry.id, detail: '该组分桶时间早于进场', source: origin });
        continue;
      }
      if (dedup.has(entry.id)) {
        this.hold({ category: 'duplicate', id: entry.id, detail: '该组有冲突的重复分桶记录号', source: origin });
        continue;
      }
      dedup.add(entry.id);
      if (entry.kind === 'missing') {
        this.hold({ category: 'missing', id: entry.id, detail: `没有测得 ${entry.material} 分桶重量`, source: origin });
        continue;
      }
      const weight = this.verifyWeight(located);
      if (weight) {
        this.allocations.push({ ...weight, material: entry.material });
        this.amounts[entry.material] += weight.net;
      }
    }
    if (this.allocations.length === 0 && this.blocking === 0) {
      this.hold({ category: 'missing', detail: '此时点没有可核验的分桶记录' });
    }
  }
  finish(): Booking {
    const total = Object.values(this.amounts).reduce((a, b) => a + b, 0);
    const delta = this.intake ? this.intake.net - total : null;
    if (delta !== null && Math.abs(delta) > this.order.tolerance) {
      this.hold({ category: 'balance', detail: '进场净重和各分桶计量之差超出可领范围' });
    }
    for (const m of materials) {
      if (this.amounts[m] < (this.order.minimum[m] ?? 0)) {
        this.hold({ category: 'minimum', detail: `${m} 尚未核对到柜台要求的最小可领量` });
      }
    }
    return {
      order: this.order, disposition: this.blocking === 0 ? 'deliver' : 'hold', blocking: this.blocking,
      issues: this.issues, intake: this.intake, allocations: this.allocations, amounts: this.amounts, total, delta,
    };
  }
}
export function settle(shift: Shift, order: Order): Booking {
  checkOrder(order);
  if (shift.session !== order.session) invalid('conflict', '办理请求属于另一班次');
  const desk = new BookingDesk(shift, structuredClone(order));
  desk.open();
  desk.collect();
  return desk.finish();
}
