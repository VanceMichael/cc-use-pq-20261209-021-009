import { maxMass, type Check } from '../records/sample.js';
import { uint } from '../wire/binary.js';
import type { Located, Origin, Shift } from './intake.js';

export interface CalibrationProof {
  readonly id: string;
  readonly empty: number;
  readonly observed: number;
  readonly expected: number;
  readonly at: number;
  readonly source: Origin;
}
export type Calibrated = { readonly status: 'ready'; readonly net: number; readonly proof: CalibrationProof }
  | { readonly status: 'missing' | 'stale' | 'ambiguous' | 'damaged' | 'invalid'; readonly reason: string };

export class ScaleBook {
  private readonly checks = new Map<string, { check: Check; origin: Origin }[]>();
  private readonly broken: Origin[];

  constructor(shift: Shift) {
    const { accessible, damage } = shift.survey('calibration');
    this.broken = damage;
    for (const row of accessible) {
      if (row.entry.kind !== 'check') continue;
      const scale = row.origin.block.scale;
      const list = this.checks.get(scale) ?? [];
      list.push({ check: row.entry, origin: row.origin });
      this.checks.set(scale, list);
    }
  }

  weigh(row: Located, maximumAge: number): Calibrated {
    uint(maximumAge, 100_000_000, '校准有效期', 1);
    const { at } = row.entry;
    if (row.entry.kind !== 'in' && row.entry.kind !== 'out') {
      return { status: 'invalid', reason: '这条记录没有实测毛重' };
    }
    const scale = row.origin.block.scale;
    const prior = (this.checks.get(scale) ?? []).filter(x => x.check.at <= at);
    const period = prior.reduce((latest, current) => Math.max(latest, current.check.at), -1);
    if (this.broken.some(x => x.block.scale === scale && x.block.starts <= at
        && x.block.ends >= Math.max(period, at - maximumAge))) {
      return { status: 'damaged', reason: '最新适用校准窗口包含未核实的记录' };
    }
    const candidate = prior.filter(record => record.check.at === period).sort((a, b) => {
      const left = a.origin.tape + a.origin.block.id + a.check.id;
      const right = b.origin.tape + b.origin.block.id + b.check.id;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    if (!candidate.length) return { status: 'missing', reason: '称量时未登记此前的有效校准' };
    if (at - period > maximumAge) return { status: 'stale', reason: '称量时上次校准已过期' };
    const first = candidate[0];
    const { empty, read, reference } = first.check;
    if (candidate.some(x => x.check.empty !== empty || x.check.read !== read || x.check.reference !== reference)) {
      return { status: 'ambiguous', reason: '同一秤台同一时点登记了不同校准' };
    }
    if (row.entry.raw < empty) return { status: 'invalid', reason: '实测读数低于空秤记录' };
    const denominator = read - empty;
    const numerator = (row.entry.raw - empty) * reference;
    const rounded = Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
    if (rounded > maxMass) return { status: 'invalid', reason: '换算后净重超出教学秤台范围' };
    return { status: 'ready', net: rounded, proof: {
      id: first.check.id, empty, observed: read, expected: reference, at: first.check.at, source: first.origin,
    } };
  }
}
