import { Input, Output, digest, hash, ident, invalid, uint } from '../wire/binary.js';
import { maxTapeBytes } from '../records/sample.js';
import { Shift } from '../desk/intake.js';
import { inspectTape } from '../wire/tape.js';
import { settle, type Booking, type Order } from '../desk/booking.js';
import {
  bookingProof, composeHandover, readDeclaration, unpackHandover, type PackedTape,
} from './handover.js';

const prefix = 'BALE';
const version = 1;
const declarationLimit = 2048;
const directoryLimit = 96 * 1024;
export const baleLimit = 10 * 1024 * 1024;
const maxHandovers = 24;
const maxBlobs = 96;
const maxBlobSpan = maxTapeBytes * maxBlobs;

export interface BaleBlob {
  readonly checksum: string;
  readonly length: number;
  readonly offset: number;
  readonly desk: string;
  readonly serial: number;
  readonly session: string;
  readonly ok: boolean;
}
export type BaleEntryStatus =
  | { readonly status: 'complete' }
  | { readonly status: 'incomplete'; readonly missing: readonly string[] };
export interface BaleEntry {
  readonly request: string;
  readonly fingerprint: string;
  readonly references: readonly string[];
  readonly state: BaleEntryStatus;
}
export interface BaleView {
  readonly hash: string;
  readonly blobs: readonly BaleBlob[];
  readonly entries: readonly BaleEntry[];
}
export interface BaleReplay {
  readonly request: string;
  readonly fingerprint: string;
  readonly order: Order;
  readonly booking: Booking;
  readonly sources: readonly string[];
}

function sortByHex(values: readonly string[]): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface StoredEntry {
  readonly request: string;
  readonly fingerprint: Buffer;
  readonly evidence: Buffer;
  readonly declaration: Buffer;
  readonly refs: string[];
}

/**
 * 把多份独立交接文件并入一个二进制档案。
 * 称重带原件按完整字节摘要去重：编号相同或数值相同但字节不同的材料不会被并作一份。
 * 每笔领取的订单声明和结算证据登记在受摘要保护的目录里，重组不依赖档案之外的状态。
 */
export function packBale(handovers: readonly Buffer[]): Buffer {
  uint(handovers.length, maxHandovers, '归档领取数', 1);
  const blobs = new Map<string, { payload: Buffer; desk: string; serial: number; session: string }>();
  const stored: StoredEntry[] = [];
  const requests = new Set<string>();
  const fingerprints = new Set<string>();
  for (const raw of handovers) {
    const unpacked = unpackHandover(raw);
    const request = ident(unpacked.order.request, '申领编号');
    const fingerprint = hash(raw);
    if (fingerprints.has(fingerprint.toString('hex'))) {
      invalid('duplicate', '档案中不能重复收纳同一份交接文件');
    }
    fingerprints.add(fingerprint.toString('hex'));
    if (requests.has(request)) invalid('duplicate', '档案中不能包含同一申领编号的两份单据');
    requests.add(request);
    const refs: string[] = [];
    for (const tape of unpacked.tapes) {
      const checksum = tape.checksum.toString('hex');
      const scan = inspectTape(tape.payload);
      if (scan.hash !== checksum) invalid('digest', '交接文件中的原件摘要与其字节不符');
      const prior = blobs.get(checksum);
      if (prior) {
        if (!prior.payload.equals(tape.payload)) invalid('conflict', '相同摘要对应了不同原件字节');
        if (prior.desk !== scan.header.desk || prior.serial !== scan.header.serial
            || prior.session !== scan.header.session) {
          invalid('conflict', '同一原件摘要被登记到不同的录入台、来件序号或班次');
        }
      } else {
        if (blobs.size === maxBlobs) invalid('size', '档案容纳的独立原件超出上限');
        blobs.set(checksum, {
          payload: tape.payload,
          desk: scan.header.desk, serial: scan.header.serial, session: scan.header.session,
        });
      }
      refs.push(checksum);
    }
    stored.push({
      request, fingerprint, evidence: unpacked.evidence,
      declaration: unpacked.declaration, refs,
    });
  }
  const orderedBlobs = sortByHex([...blobs.keys()]);
  const orderedEntries = [...stored].sort((a, b) => (a.request < b.request ? -1 : a.request > b.request ? 1 : 0));
  const directory = new Output(directoryLimit).count(orderedBlobs.length).count(orderedEntries.length);
  const bodies: Buffer[] = [];
  let cursor = 0;
  for (const checksum of orderedBlobs) {
    const item = blobs.get(checksum)!;
    directory.append(Buffer.from(checksum, 'hex')).count(cursor).count(item.payload.length)
      .word(item.desk).count(item.serial).word(item.session);
    bodies.push(item.payload);
    cursor += item.payload.length;
  }
  for (const entry of orderedEntries) {
    directory.word(entry.request).append(entry.fingerprint).append(entry.evidence)
      .count(entry.declaration.length).append(entry.declaration).count(entry.refs.length);
    // 引用顺序保留 HAND 内部的原件排列，重组才能逐字节复原；blob 区本身仍按摘要去重。
    for (const ref of entry.refs) directory.append(Buffer.from(ref, 'hex'));
  }
  const catalog = directory.end();
  const packet = new Output(baleLimit).append(Buffer.from(prefix)).byte(version)
    .fixed(catalog.length).append(hash(catalog)).append(catalog);
  for (const body of bodies) packet.append(body);
  return packet.end();
}

interface CatalogBlob {
  readonly checksum: string;
  readonly offset: number;
  readonly length: number;
  readonly desk: string;
  readonly serial: number;
  readonly session: string;
}
interface CatalogEntry {
  readonly request: string;
  readonly fingerprint: string;
  readonly evidence: Buffer;
  readonly declaration: Buffer;
  readonly refs: string[];
}
interface Catalog {
  readonly blobs: readonly CatalogBlob[];
  readonly entries: readonly CatalogEntry[];
  readonly payloadOffset: number;
  readonly payloadLength: number;
}

function readCatalog(raw: Buffer): Catalog {
  const reader = new Input(raw);
  reader.magic(prefix);
  if (reader.byte() !== version) invalid('syntax', '当前无法读取该版档案', 4);
  const catalogSize = uint(reader.fixed(), directoryLimit, '档案目录大小', 1);
  const want = reader.block(32);
  const catalogStart = reader.offset;
  const catalogBytes = reader.block(catalogSize);
  if (!hash(catalogBytes).equals(want)) invalid('digest', '档案目录损坏，无法确认原件位置', catalogStart);
  const payloadOffset = reader.offset;
  const catalog = new Input(catalogBytes, catalogStart);
  const blobCount = uint(catalog.count(maxBlobs, '原件数'), maxBlobs, '原件数', 1);
  const entryCount = uint(catalog.count(maxHandovers, '领取数'), maxHandovers, '领取数', 1);
  const blobs: CatalogBlob[] = [];
  const knownChecksums = new Set<string>();
  let expectedCursor = 0;
  for (let i = 0; i < blobCount; i += 1) {
    const checksum = catalog.block(32).toString('hex');
    const relative = catalog.count(maxBlobSpan, '原件位置');
    const length = uint(catalog.count(maxTapeBytes, '原件长度'), maxTapeBytes, '原件长度', 1);
    const desk = catalog.word('录入台编号');
    const serial = catalog.count(65535, '来件序号');
    const session = catalog.word('班次号');
    if (knownChecksums.has(checksum)) invalid('duplicate', '档案目录重复登记了同一原件');
    knownChecksums.add(checksum);
    if (relative !== expectedCursor) invalid('conflict', '档案原件位置不连续或被改写', payloadOffset + relative);
    expectedCursor += length;
    blobs.push({ checksum, offset: payloadOffset + relative, length, desk, serial, session });
  }
  const entries: CatalogEntry[] = [];
  const requests = new Set<string>();
  for (let i = 0; i < entryCount; i += 1) {
    const request = catalog.word('申领编号');
    if (requests.has(request)) invalid('duplicate', '档案目录重复登记了同一申领');
    requests.add(request);
    const fingerprint = catalog.block(32).toString('hex');
    const evidence = Buffer.from(catalog.block(32));
    const declaration = Buffer.from(catalog.block(catalog.count(declarationLimit, '领用单字节数')));
    const refCount = uint(catalog.count(24, '引用数'), 24, '引用数', 1);
    const refs: string[] = [];
    for (let j = 0; j < refCount; j += 1) {
      const ref = catalog.block(32).toString('hex');
      if (!knownChecksums.has(ref)) invalid('conflict', '领取引用了档案中不存在的原件');
      refs.push(ref);
    }
    entries.push({ request, fingerprint, evidence, declaration, refs });
  }
  catalog.done();
  return { blobs, entries, payloadOffset, payloadLength: expectedCursor };
}

/** 通读档案：目录可核实后逐件诊断原件损坏，并标明哪些领取因此缺少引用。 */
export function openBale(raw: Buffer): BaleView {
  if (raw.length > baleLimit) invalid('size', '档案超出读取上限');
  const catalog = readCatalog(raw);
  if (raw.length !== catalog.payloadOffset + catalog.payloadLength) {
    invalid('size', '档案被截断或夹带额外字节', catalog.payloadOffset);
  }
  const blobByChecksum = new Map<string, BaleBlob>();
  for (const item of catalog.blobs) {
    const body = raw.subarray(item.offset, item.offset + item.length);
    const ok = hash(body).toString('hex') === item.checksum;
    blobByChecksum.set(item.checksum, {
      checksum: item.checksum, length: item.length, offset: item.offset,
      desk: item.desk, serial: item.serial, session: item.session, ok,
    });
  }
  const entries: BaleEntry[] = catalog.entries.map(entry => {
    const missing = [...new Set(entry.refs.filter(ref => !blobByChecksum.get(ref)?.ok))].sort();
    return {
      // references 保留目录（即原 HAND 内部）的原件顺序，重组时才能逐字节复原。
      request: entry.request, fingerprint: entry.fingerprint, references: [...entry.refs],
      state: missing.length ? { status: 'incomplete', missing } : { status: 'complete' },
    };
  });
  return {
    hash: digest(raw),
    blobs: catalog.blobs.map(item => blobByChecksum.get(item.checksum)!),
    entries,
  };
}

function locate(view: BaleView, request: string): BaleEntry {
  const entry = view.entries.find(item => item.request === ident(request, '申领编号'));
  if (!entry) invalid('unavailable', '档案中没有这笔领取');
  return entry;
}

function blobPayload(raw: Buffer, view: BaleView, checksum: string, request: string): Buffer {
  const blob = view.blobs.find(item => item.checksum === checksum);
  if (!blob) invalid('conflict', `领取 ${request} 引用了档案中不存在的原件`);
  if (!blob.ok) invalid('unavailable', `领取 ${request} 缺少引用 ${checksum}，该原件已损坏`);
  return Buffer.from(raw.subarray(blob.offset, blob.offset + blob.length));
}

interface Prepared {
  readonly order: Order;
  readonly packed: PackedTape[];
  readonly shift: Shift;
}

function prepare(raw: Buffer, view: BaleView, entry: BaleEntry, catalog: Catalog): Prepared {
  if (entry.state.status === 'incomplete') {
    invalid('unavailable', `领取 ${entry.request} 缺少引用：${entry.state.missing.join(', ')}`);
  }
  const detail = catalog.entries.find(item => item.request === entry.request)!;
  const order = readDeclaration(detail.declaration);
  const packed: PackedTape[] = entry.references.map(checksum => ({
    checksum: Buffer.from(checksum, 'hex'),
    payload: blobPayload(raw, view, checksum, entry.request),
  }));
  const sessions = new Set(view.blobs
    .filter(blob => entry.references.includes(blob.checksum)).map(blob => blob.session));
  if (sessions.size !== 1) invalid('conflict', `领取 ${entry.request} 的原件跨越了多个班次`);
  const shift = new Shift([...sessions][0]);
  for (const tape of packed) shift.receive(tape.payload);
  return { order, packed, shift };
}

/** 从档案中重组某一笔领取当初的 HAND 字节，并核对与归档指纹逐字节一致。 */
export function extractBale(raw: Buffer, request: string): Buffer {
  const catalog = readCatalog(raw);
  const view = openBale(raw);
  const entry = locate(view, request);
  const { order, packed, shift } = prepare(raw, view, entry, catalog);
  const detail = catalog.entries.find(item => item.request === entry.request)!;
  const rebuilt = composeHandover(order, detail.evidence, packed);
  if (digest(rebuilt) !== entry.fingerprint) {
    invalid('conflict', `领取 ${request} 重组结果与归档时的交接文件不一致`);
  }
  const booking = settle(shift, order);
  if (!bookingProof(booking).equals(detail.evidence)) {
    invalid('conflict', `领取 ${request} 的净重和实际重算不一致`);
  }
  return rebuilt;
}

/** 独立重放档案中的某一笔领取：重算分桶、重量与适用校准，核对归档证据。 */
export function replayBale(raw: Buffer, request: string): BaleReplay {
  const catalog = readCatalog(raw);
  const view = openBale(raw);
  const entry = locate(view, request);
  const { order, shift } = prepare(raw, view, entry, catalog);
  const detail = catalog.entries.find(item => item.request === entry.request)!;
  const booking = settle(shift, order);
  if (!bookingProof(booking).equals(detail.evidence)) {
    invalid('conflict', `领取 ${request} 的净重和实际重算不一致`);
  }
  const sources = shift.originals().map(item => item.hash);
  return { request: entry.request, fingerprint: entry.fingerprint, order, booking, sources };
}
