import { ident, invalid, uint } from '../wire/binary.js';

export const maxMoment = 100_000_000;
export const maxMass = 4_000_000;
export const maxBlock = 96;
export const maxTapeBytes = 768 * 1024;
export const maxPerBlock = 120;
export const materials = ['amber', 'green', 'clear'] as const;
export type Material = typeof materials[number];

export function material(input: unknown): Material {
  if (typeof input !== 'string' || !materials.some(value => value === input)) {
    invalid('syntax', '未知筹码类别');
  }
  return input as Material;
}
export const lossReasons = ['unstable', 'missed', 'rejected'] as const;
export type Loss = typeof lossReasons[number];

export interface Intake {
  readonly kind: 'in';
  readonly id: string;
  readonly at: number;
  readonly raw: number;
}
export interface Split {
  readonly kind: 'out';
  readonly id: string;
  readonly parent: string;
  readonly at: number;
  readonly raw: number;
  readonly material: Material;
}
export interface Missing {
  readonly kind: 'missing';
  readonly id: string;
  readonly parent: string;
  readonly at: number;
  readonly material: Material;
  readonly reason: Loss;
}
export interface Check {
  readonly kind: 'check';
  readonly id: string;
  readonly at: number;
  readonly empty: number;
  readonly read: number;
  readonly reference: number;
}
export type Entry = Intake | Split | Missing | Check;
export type Channel = 'intake' | 'sorting' | 'calibration';
export const channels = ['intake', 'sorting', 'calibration'] as const;

export interface Segment {
  readonly id: string;
  readonly scale: string;
  readonly channel: Channel;
  readonly entries: readonly Entry[];
}
export interface Tape {
  readonly desk: string;
  readonly session: string;
  readonly serial: number;
  readonly segments: readonly Segment[];
}
export interface Header {
  readonly desk: string;
  readonly session: string;
  readonly serial: number;
}

export function channel(value: unknown): Channel {
  if (typeof value !== 'string' || !channels.some(item => item === value)) invalid('syntax', '无效的称重带通道');
  return value as Channel;
}

export function verifyHeader(h: Header): void {
  ident(h.desk, '录入台编号');
  ident(h.session, '班次号');
  uint(h.serial, 0xffff, '来件序号', 1);
}

function validateEntry(used: Channel, e: Entry): void {
  ident(e.id, '记录号');
  uint(e.at, maxMoment, '过秤时点');
  if (used === 'intake' && e.kind === 'in') {
    uint(e.raw, maxMass, '进场秤读数');
  } else if (used === 'sorting' && e.kind === 'out') {
    ident(e.parent, '进场筹码编号');
    uint(e.raw, maxMass, '分桶秤读数');
    material(e.material);
  } else if (used === 'sorting' && e.kind === 'missing') {
    ident(e.parent, '进场筹码编号');
    material(e.material);
    if (!lossReasons.includes(e.reason)) invalid('syntax', '缺测原因未知');
  } else if (used === 'calibration' && e.kind === 'check') {
    uint(e.empty, maxMass, '空秤读数');
    uint(e.read, maxMass, '加放参考物时的读数', e.empty + 1);
    uint(e.reference, maxMass, '参考物的记录量', 1);
  } else {
    invalid('syntax', '记录类型和称重带通道不一致');
  }
}
export function validateSegment(segment: Segment): void {
  ident(segment.id, '分段编号');
  ident(segment.scale, '秤台编号');
  channel(segment.channel);
  uint(segment.entries.length, maxPerBlock, '记录条数', 1);
  let past = -1;
  const ids = new Set<string>();
  for (const entry of segment.entries) {
    validateEntry(segment.channel, entry);
    if (entry.at < past) invalid('range', '该段记录时间逆行');
    if (ids.has(entry.id)) invalid('duplicate', '同一段含重复记录号');
    past = entry.at;
    ids.add(entry.id);
  }
}
