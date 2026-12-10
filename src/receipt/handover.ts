import { Input, Output, digest, hash, invalid, uint } from '../wire/binary.js';
import { maxMass, maxMoment, maxTapeBytes, materials } from '../records/sample.js';
import { checkOrder, settle, type Booking, type Order } from '../desk/booking.js';
import { Shift } from '../desk/intake.js';

const declarationLimit = 2048;
export const handoverLimit = 9 * 1024 * 1024;

export function writeDeclaration(order: Order): Buffer {
  checkOrder(order);
  const result = new Output(declarationLimit).word(order.session).word(order.lot).word(order.request)
    .count(order.finish).count(order.tolerance).count(order.maximumAge);
  let flags = 0;
  for (const [i, key] of materials.entries()) {
    if (Object.hasOwn(order.minimum, key)) flags |= 1 << i;
  }
  result.byte(flags);
  for (const [i, key] of materials.entries()) {
    if (flags & (1 << i)) result.count(order.minimum[key]!);
  }
  return result.end();
}

export function readDeclaration(raw: Buffer): Order {
  const input = new Input(raw);
  const session = input.word('班次号');
  const lot = input.word('进场筹码组');
  const request = input.word('申领编号');
  const finish = input.count(maxMoment, '结算时点');
  const tolerance = input.count(maxMass, '允许误差');
  const maximumAge = input.count(maxMoment, '校准有效期');
  const flags = input.byte();
  if (flags >> materials.length) invalid('syntax', '领取量包含未登记的类别');
  const minimum: Record<string, number> = {};
  for (const [i, name] of materials.entries()) {
    if (flags & (1 << i)) minimum[name] = input.count(maxMass, '最低领取量');
  }
  input.done();
  const order = { session, lot, request, finish, tolerance, maximumAge, minimum };
  checkOrder(order);
  return order;
}

export function bookingProof(b: Booking): Buffer {
  if (b.disposition !== 'deliver' || !b.intake) invalid('ineligible', '领用尚未通过称重核对');
  const output = new Output(256 * 1024);
  output.count(b.intake.net).append(Buffer.from(b.intake.origin.tape, 'hex'))
    .append(Buffer.from(b.intake.calibration.source.tape, 'hex')).word(b.intake.calibration.id)
    .count(b.allocations.length);
  for (const item of b.allocations) {
    output.word(item.id).count(item.net).count(item.at).byte(materials.indexOf(item.material))
      .append(Buffer.from(item.origin.tape, 'hex')).word(item.origin.block.id)
      .count(item.origin.block.offset).append(Buffer.from(item.calibration.source.tape, 'hex'))
      .word(item.calibration.id);
  }
  return hash(output.end());
}

export interface PackedTape {
  readonly checksum: Buffer;
  readonly payload: Buffer;
}

/** 按 HAND v1 的固定布局组装交接文件正文及完整字节，归档时据此原样重组。 */
export function composeHandover(order: Order, evidence: Buffer, tapes: readonly PackedTape[]): Buffer {
  const declaration = writeDeclaration(order);
  const body = new Output(handoverLimit - 37);
  body.count(declaration.length).append(declaration).append(evidence).count(tapes.length);
  for (const tape of tapes) {
    body.append(tape.checksum).count(tape.payload.length).append(tape.payload);
  }
  const bytes = body.end();
  return new Output(handoverLimit).append(Buffer.from('HAND')).byte(1).append(hash(bytes)).append(bytes).end();
}

export interface Handover {
  readonly fingerprint: string;
  readonly orderHash: string;
  readonly sources: readonly string[];
  readonly booking: Booking;
}
export function issue(shift: Shift, order: Order): Buffer {
  const booking = settle(shift, order);
  const evidence = bookingProof(booking);
  const sources = shift.originals();
  return composeHandover(order, evidence, sources.map(original => ({
    checksum: Buffer.from(original.hash, 'hex'), payload: original.bytes,
  })));
}

export interface UnpackedHandover {
  readonly order: Order;
  readonly declaration: Buffer;
  readonly evidence: Buffer;
  readonly tapes: readonly PackedTape[];
}

/** 只拆解一份 HAND 字节，不做重算；归档打包和原样重组都复用这里的解析。 */
export function unpackHandover(raw: Buffer): UnpackedHandover {
  if (raw.length > handoverLimit) invalid('size', '领用件超过读取上限');
  const reader = new Input(raw);
  reader.magic('HAND');
  if (reader.byte() !== 1) invalid('syntax', '当前版本不能读取领用件');
  const expected = reader.block(32);
  const start = reader.offset;
  const body = reader.block(reader.remaining);
  if (!hash(body).equals(expected)) invalid('digest', '领用件摘要不一致', start);
  const input = new Input(body, start);
  const declaration = input.block(input.count(declarationLimit, '领用单字节数'));
  const order = readDeclaration(declaration);
  const evidence = input.block(32);
  const count = uint(input.count(24, '原件数'), 24, '原件数', 1);
  const tapes: PackedTape[] = [];
  for (let i = 0; i < count; i += 1) {
    const checksum = input.block(32);
    const payload = input.block(input.count(maxTapeBytes, '来源称重带长度'));
    if (!hash(payload).equals(checksum)) invalid('digest', '领用件包含已改变的原件');
    tapes.push({ checksum: Buffer.from(checksum), payload: Buffer.from(payload) });
  }
  input.done();
  return { order, declaration: Buffer.from(declaration), evidence: Buffer.from(evidence), tapes };
}

export function open(raw: Buffer): Handover {
  const { order, evidence, tapes } = unpackHandover(raw);
  const shift = new Shift(order.session);
  const sources: string[] = [];
  for (const tape of tapes) {
    const saved = shift.receive(tape.payload);
    if (saved.repeated) invalid('duplicate', '领用件不该保存重复原件');
    sources.push(saved.hash);
  }
  const booking = settle(shift, order);
  if (!bookingProof(booking).equals(evidence)) invalid('conflict', '领用件记录的净重和实际重算不一致');
  return { fingerprint: digest(raw), orderHash: digest(writeDeclaration(order)), sources, booking };
}
