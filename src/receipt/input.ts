import { maxBlock, maxMass, maxMoment, maxPerBlock, material, channel, lossReasons,
  type Entry, type Segment, type Tape } from '../records/sample.js';
import type { Checkpoint } from '../desk/audit.js';
import { ident, invalid, uint } from '../wire/binary.js';
import { checkOrder, type Order } from '../desk/booking.js';

export const inputLimit = 1_500_000;
const decoder = new TextDecoder('utf-8', { fatal: true });

export function decodeJson(data: Buffer): unknown {
  try {
    return JSON.parse(decoder.decode(data)) as unknown;
  } catch {
    invalid('syntax', '请输入 UTF-8 JSON 文件');
  }
}
function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('syntax', '这里需要 JSON 对象');
  const actual = value as Record<string, unknown>;
  for (const field of required) {
    if (!Object.hasOwn(actual, field)) invalid('syntax', `缺少 ${field}`);
  }
  for (const field of Object.keys(actual)) {
    if (!required.includes(field) && !optional.includes(field)) invalid('syntax', '包含未支持的字段');
  }
  return actual;
}
function array(value: unknown, max: number, label: string): unknown[] {
  if (!Array.isArray(value)) invalid('syntax', `${label}应包含一组记录`);
  uint(value.length, max, label, 1);
  return value;
}
const common = ['kind', 'at', 'id'];

function base(value: Record<string, unknown>): { at: number; id: string } {
  return { at: uint(value.at, maxMoment, '过秤时点'), id: ident(value.id, '记录号') };
}

function readEntry(value: unknown): Entry {
  const item = object(value, common, ['parent','raw','material','reason','empty','read','reference']);
  switch (item.kind) {
    case 'in':
      object(item, [...common, 'raw']);
      return { ...base(item), kind: 'in', raw: uint(item.raw, maxMass, '毛重') };
    case 'out':
      object(item, [...common, 'raw', 'parent', 'material']);
      return { ...base(item), kind: 'out', parent: ident(item.parent, '来源筹码组'), material: material(item.material),
        raw: uint(item.raw, maxMass, '毛重') };
    case 'check':
      object(item, [...common, 'empty', 'read', 'reference']);
      return { ...base(item), kind: 'check', empty: uint(item.empty, maxMass, '空秤值'),
        read: uint(item.read, maxMass, '秤读数'), reference: uint(item.reference, maxMass, '参考量', 1) };
    case 'missing': {
      object(item, [...common, 'parent', 'material', 'reason']);
      const reason = lossReasons.find(name => name === item.reason);
      if (!reason) invalid('syntax', '无效的缺测原因');
      return { ...base(item), kind: 'missing', parent: ident(item.parent, '来源筹码组'), material: material(item.material), reason };
    }
    default: invalid('syntax', '未知的记录类型');
  }
}

function readSegment(value: unknown): Segment {
  const raw = object(value, ['id', 'scale', 'channel', 'entries']);
  return { id: ident(raw.id, '段编号'), scale: ident(raw.scale, '秤编号'), channel: channel(raw.channel),
    entries: array(raw.entries, maxPerBlock, '分段条数').map(readEntry) };
}
export function parseTape(value: unknown): Tape {
  const raw = object(value, ['desk', 'session', 'serial', 'segments']);
  return { desk: ident(raw.desk, '录入台'), session: ident(raw.session, '班次号'),
    serial: uint(raw.serial, 65535, '来件序号', 1),
    segments: array(raw.segments, maxBlock, '分段数').map(readSegment) };
}
export function parseOrder(value: unknown): Order {
  const raw = object(value, ['session', 'lot', 'request', 'finish', 'tolerance', 'maximumAge', 'minimum']);
  const limits = object(raw.minimum, [], ['amber', 'green', 'clear']);
  const minimum: Record<string, number> = {};
  for (const [key, amount] of Object.entries(limits)) minimum[material(key)] = uint(amount, maxMass, '最低领取量');
  const order = {
    minimum, session: ident(raw.session, '班次号'), lot: ident(raw.lot, '进场筹码组'), request: ident(raw.request, '申领号'),
    finish: uint(raw.finish, maxMoment, '结算时点'), tolerance: uint(raw.tolerance, maxMass, '平衡允许误差'),
    maximumAge: uint(raw.maximumAge, maxMoment, '校准有效期'),
  };
  checkOrder(order);
  return order;
}
export function parseWindow(value: unknown): Checkpoint & { session: string } {
  const raw = object(value, ['session','from','through'], ['desk']);
  const from = uint(raw.from, maxMoment, '窗口开始');
  return { session: ident(raw.session, '班次号'), from, through: uint(raw.through, maxMoment, '窗口结束', from),
    ...(raw.desk === undefined ? {} : { desk: ident(raw.desk, '录入台') }) };
}

export function parseWave(value: unknown): import('../desk/dispatch.js').Wave {
  const row = object(value, ['id','session','at','carts','requests']);
  return {
    id: ident(row.id, '出车批号'), session: ident(row.session, '班次'), at: uint(row.at, maxMoment, '发车时点'),
    carts: array(row.carts, 12, '推车').map(raw => {
      const r = object(raw, ['name', 'limits']);
      const limits = object(r.limits, [], ['amber', 'green', 'clear']);
      return { name: ident(r.name, '展台推车'), limits: Object.fromEntries(
        Object.entries(limits).map(([key, value]) => [material(key), uint(value, 20 * maxMass, '容量')])) };
    }),
    requests: array(row.requests, 64, '领用请求').map(raw => {
      const r = object(raw, ['cart', 'order']);
      return { cart: ident(r.cart, '推车'), order: parseOrder(r.order) };
    }),
  };
}

export function parseTrial(value: unknown): import('../desk/recheck.js').CalibrationRequest & { session: string } {
  const row = object(value, ['session','lot','through','ages']);
  return { session: ident(row.session, '班次'), lot: ident(row.lot, '筹码组'),
    through: uint(row.through, maxMoment, '截止'), ages: array(row.ages, 12, '校准条件')
      .map(x => uint(x, maxMoment, '校准有效期', 1)),
  };
}

export function parseCensus(value: unknown): import('./census.js').Census {
  const raw = object(value, ['session','tapes']);
  return { session: ident(raw.session, '班次号'), tapes: array(raw.tapes, 48, '预计到件').map(value => {
    const entry = object(value, ['desk','serial','hash','required']);
    if (typeof entry.hash !== 'string' || typeof entry.required !== 'boolean') {
      invalid('syntax', '预计称重带需要摘要和明确的必收标识');
    }
    return { desk: ident(entry.desk, '录入台'), serial: uint(entry.serial, 65535, '来件序号', 1),
      hash: entry.hash, required: entry.required };
  }) };
}
