import { hashString, ident, invalid, uint } from '../wire/binary.js';
import { materials, maxMass, maxMoment, material, type Material } from '../records/sample.js';
import { settle, type Booking, type Order } from './booking.js';
import type { Shift } from './intake.js';

export interface Cart {
  readonly name: string;
  readonly limits: Readonly<Partial<Record<Material, number>>>;
}
export interface Wave {
  readonly id: string;
  readonly session: string;
  readonly at: number;
  readonly carts: readonly Cart[];
  readonly requests: readonly { cart: string; order: Order }[];
}
export interface Load {
  readonly cart: string;
  readonly booking: Booking;
  readonly state: 'loaded' | 'not-ready' | 'already-loaded' | 'capacity';
  readonly citedRequest?: string;
  readonly overshoot?: readonly { material: Material; required: number; available: number }[];
}
export interface WaveReport {
  readonly wave: string;
  readonly assigned: readonly Load[];
  readonly left: readonly { cart: string; capacity: Readonly<Record<Material, number>> }[];
  readonly tapes: readonly string[];
}

function budget(cart: Cart): Record<Material, number> {
  ident(cart.name, '展台推车编号');
  if (!Object.keys(cart.limits).length) invalid('syntax', '推车至少填写一种筹码的额度');
  const capacities = { amber: 0, green: 0, clear: 0 };
  for (const [key, value] of Object.entries(cart.limits)) {
    capacities[material(key)] = uint(value, 20 * maxMass, '容量');
  }
  return capacities;
}
function verifyHeader(shift: Shift, wave: Wave): void {
  ident(wave.id, '发车批号');
  if (ident(wave.session, '班次') !== shift.session) invalid('conflict', '发车批与柜台班次不一致');
  uint(wave.at, maxMoment, '装车时间');
  uint(wave.carts.length, 12, '推车数量', 1);
  uint(wave.requests.length, 64, '申请数量', 1);
}
function matchRequests(wave: Wave, cars: Map<string, Record<Material, number>>): void {
  const ids = new Set<string>();
  for (const { cart, order } of wave.requests) {
    if (!cars.has(ident(cart, '展台推车编号'))) invalid('unavailable', '申请指向未登记的推车');
    if (order.session !== wave.session || order.finish > wave.at) invalid('conflict', '申请所属班次或结算时点不允许装车');
    const id = ident(order.request, '领用请求');
    if (ids.has(id)) invalid('duplicate', '发车批不能包含重复申请号');
    ids.add(id);
  }
}

function overshoot(available: Record<Material, number>, result: Booking): NonNullable<Load['overshoot']> {
  return materials.flatMap(material => result.amounts[material] > available[material] ? [{
    material, required: result.amounts[material], available: available[material],
  }] : []);
}

export function loadWave(shift: Shift, wave: Wave, expectedTapes?: readonly string[]): WaveReport {
  verifyHeader(shift, wave);
  const cars = new Map<string, Record<Material, number>>();
  for (const cart of wave.carts) {
    if (cars.has(cart.name)) invalid('duplicate', '发车批有重名推车');
    cars.set(cart.name, budget(cart));
  }
  matchRequests(wave, cars);
  const tapes = shift.originals().map(record => record.hash);
  if (expectedTapes !== undefined) {
    const expected = expectedTapes.map(hashString).sort();
    const actual = [...tapes].sort();
    if (expected.length !== actual.length || expected.some((value, i) => value !== actual[i])) {
      invalid('conflict', '重办发车批所用称重带与当时不一致');
    }
  }
  const loaded = new Map<string, string>();
  const assigned: Load[] = [];
  for (const { cart, order } of wave.requests) {
    const booking = settle(shift, order);
    const happened = loaded.get(order.lot);
    const capacity = cars.get(cart)!;
    if (happened !== undefined) {
      assigned.push({ state: 'already-loaded', booking, cart, citedRequest: happened });
    } else if (booking.disposition !== 'deliver') {
      assigned.push({ state: 'not-ready', booking, cart });
    } else {
      const over = overshoot(capacity, booking);
      if (over.length) {
        assigned.push({ state: 'capacity', booking, cart, overshoot: over });
        continue;
      }
      for (const material of materials) capacity[material] -= booking.amounts[material];
      loaded.set(order.lot, order.request);
      assigned.push({ state: 'loaded', booking, cart });
    }
  }
  return { wave: wave.id, assigned, tapes,
    left: [...cars.entries()].map(([cart, capacity]) => ({ cart, capacity })),
  };
}
