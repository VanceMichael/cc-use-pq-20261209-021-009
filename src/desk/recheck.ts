import { ident, invalid, uint } from '../wire/binary.js';
import { maxMoment, type Material } from '../records/sample.js';
import { ScaleBook, type Calibrated } from './calibration.js';
import type { Located, Origin, Shift } from './intake.js';

export interface CalibrationRequest {
  readonly lot: string;
  readonly through: number;
  readonly ages: readonly number[];
}
interface Comparison {
  readonly id: string;
  readonly time: number;
  readonly scale: string;
  readonly source: Origin;
  readonly result: readonly { maximumAge: number; value: Calibrated }[];
}
export interface Trial {
  readonly lot: string;
  readonly eligible: readonly Comparison[];
  readonly missing: readonly { id: string; material: Material; source: Origin }[];
  readonly damaged: readonly Origin[];
}
function belongs(item: Located, lot: string, through: number): boolean {
  const { entry } = item;
  if (entry.at > through) return false;
  if (entry.kind === 'in') return entry.id === lot;
  if (entry.kind === 'out' || entry.kind === 'missing') return entry.parent === lot;
  return false;
}

export function compareCalibration(shift: Shift, request: CalibrationRequest): Trial {
  const lot = ident(request.lot, '进场筹码组');
  const through = uint(request.through, maxMoment, '结束时点');
  uint(request.ages.length, 12, '需要比较的阈值数量', 1);
  const ages = request.ages.map(age => uint(age, maxMoment, '所选校准有效时长', 1));
  if (new Set(ages).size !== ages.length) invalid('duplicate', '比较条件有重复的最大校准有效时长');
  const { accessible, damage } = shift.survey();
  const ordered = accessible.filter(item => belongs(item, lot, through))
    .sort((a, b) => a.entry.at - b.entry.at || a.entry.id.localeCompare(b.entry.id, 'en'));
  const register = new ScaleBook(shift);
  const eligible: Comparison[] = [];
  const missing: { id: string; material: Material; source: Origin }[] = [];
  for (const row of ordered) {
    const { entry, origin } = row;
    if (entry.kind === 'missing') {
      missing.push({ id: entry.id, material: entry.material, source: origin });
    } else {
      eligible.push({ id: entry.id, time: entry.at, scale: origin.block.scale, source: origin,
        result: ages.map(maximumAge => ({ maximumAge, value: register.weigh(row, maximumAge) })),
      });
    }
  }
  return { lot, eligible, missing, damaged: damage.filter(x => x.block.starts <= through) };
}
