import { constants } from 'node:fs';
import { open as fileOpen, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { auditArrival } from './receipt/census.js';
import { loadWave } from './desk/dispatch.js';
import { compareCalibration } from './desk/recheck.js';
import { coverage } from './records/summary.js';
import { TapeIssue, ident, invalid, uint } from './wire/binary.js';
import { inspectTape, encodeTape, extract } from './wire/tape.js';
import { maxTapeBytes, maxMoment } from './records/sample.js';
import { Shift } from './desk/intake.js';
import { compareAt, windowEvidence } from './desk/audit.js';
import { settle } from './desk/booking.js';
import { decodeJson, inputLimit, parseOrder, parseTape, parseWindow, parseWave, parseTrial, parseCensus } from './receipt/input.js';
import { handoverLimit, issue, open } from './receipt/handover.js';
import { baleLimit, extractBale, openBale, packBale, replayBale } from './receipt/bale.js';

const usage = `离线筹码称重带工作台
  encode <称重 JSON> <来件文件>
  inspect <来件文件>
  extract <来件文件> <编号> <分段文件>
  audit <窗口 JSON> <来件> [更多来件...]
  coverage <窗口 JSON> <一份来件>
  calibrations <复核 JSON> <来件> [更多来件...]
  census <留档清单 JSON> <来件> [更多来件...]
  wave <装车 JSON> <来件> [更多来件...]
  settle <请求 JSON> <来件> [更多来件...]
  compare <请求 JSON> <新时点> <来件> [更多来件...]
  issue <请求 JSON> <领用文件> <来件> [更多来件...]
  replay <领用文件>
  pack <档案文件> <领用文件> [更多领用文件...]
  archive <档案文件>
  unpack <档案文件> <申领编号> <领用文件>
  replay-bale <档案文件> <申领编号>`;

async function load(path: string, limit: number): Promise<Buffer> {
  if (!path) invalid('syntax', '需要提供输入路径');
  const f = await fileOpen(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await f.stat();
    if (!before.isFile() || before.size > limit) invalid('size', '输入需要是限定大小的本地普通文件');
    const bytes = Buffer.alloc(before.size);
    let done = 0;
    while (done < bytes.length) {
      const part = await f.read(bytes, done, bytes.length - done, done);
      if (!part.bytesRead) invalid('size', '读到不完整的现场资料');
      done += part.bytesRead;
    }
    const after = await f.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      invalid('conflict', '输入在读取时被改写');
    }
    return bytes;
  } finally {
    await f.close();
  }
}

async function save(path: string, bytes: Buffer): Promise<void> {
  const dir = await mkdtemp(join(dirname(path), '.sortdesk-'));
  const content = join(dir, 'payload');
  try {
    await writeFile(content, bytes, { flag: 'wx', mode: 0o600, flush: true });
    await rename(content, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function jsonFile(path: string): Promise<unknown> {
  return decodeJson(await load(path, inputLimit));
}

async function shift(session: string, args: string[]): Promise<Shift> {
  uint(args.length, 24, '来件数', 1);
  const result = new Shift(session);
  for (const path of args) result.receive(await load(path, maxTapeBytes));
  return result;
}

function exact(args: string[], length: number): void {
  if (args.length !== length) invalid('syntax', '参数数量有误，使用 --help 查看');
}

async function run([name, ...args]: string[]): Promise<unknown> {
  switch (name) {
    case 'encode': {
      exact(args, 2);
      const bytes = encodeTape(parseTape(await jsonFile(args[0])));
      await save(args[1], bytes);
      const tape = inspectTape(bytes);
      return { header: tape.header, segments: tape.blocks.length, hash: tape.hash };
    }
    case 'inspect':
      exact(args, 1);
      return inspectTape(await load(args[0], maxTapeBytes));
    case 'extract': {
      exact(args, 3);
      const range = extract(await load(args[0], maxTapeBytes), ident(args[1], '段编号'));
      await save(args[2], range.sample);
      return range.block;
    }
    case 'audit': {
      const [path, ...sources] = args;
      const { session, ...window } = parseWindow(await jsonFile(path));
      return windowEvidence(await shift(session, sources), window);
    }
    case 'coverage': {
      exact(args, 2);
      const request = parseWindow(await jsonFile(args[0]));
      const scan = inspectTape(await load(args[1], maxTapeBytes));
      if (request.session !== scan.header.session || (request.desk && request.desk !== scan.header.desk)) {
        invalid('conflict', '这份称重带的班次或录入台不同');
      }
      return coverage(scan, request);
    }
    case 'calibrations': {
      const [path, ...sources] = args;
      const request = parseTrial(await jsonFile(path));
      return compareCalibration(await shift(request.session, sources), request);
    }
    case 'census': {
      const [path, ...sources] = args;
      uint(sources.length, 64, '来件数量');
      const mail = [];
      let size = 0;
      for (const [i, file] of sources.entries()) {
        const bytes = await load(file, maxTapeBytes);
        size += bytes.length;
        if (size > 10 * maxTapeBytes) invalid('size', '送达称重带的总字节量超过柜台限额');
        mail.push({ name: 'MAIL-' + (i + 1), bytes });
      }
      return auditArrival(parseCensus(await jsonFile(path)), mail);
    }
    case 'wave': {
      const [path, ...sources] = args;
      const request = parseWave(await jsonFile(path));
      return loadWave(await shift(request.session, sources), request);
    }
    case 'settle': {
      const [path, ...sources] = args;
      const request = parseOrder(await jsonFile(path));
      return settle(await shift(request.session, sources), request);
    }
    case 'compare': {
      const [path, later, ...sources] = args;
      if (!/^\d{1,9}$/.test(later ?? '')) invalid('syntax', '需要填写新的结算时点');
      const request = parseOrder(await jsonFile(path));
      const source = await shift(request.session, sources);
      return compareAt(source, request, uint(Number(later), maxMoment, '新结算时点'));
    }
    case 'issue': {
      if (args.length < 3) invalid('syntax', '需要领用请求、输出文件和称重带');
      const [path, destination, ...sources] = args;
      const request = parseOrder(await jsonFile(path));
      const bytes = issue(await shift(request.session, sources), request);
      const data = open(bytes);
      await save(destination, bytes);
      return data;
    }
    case 'replay':
      exact(args, 1);
      return open(await load(args[0], handoverLimit));
    case 'pack': {
      if (args.length < 2) invalid('syntax', '需要档案输出路径和至少一份领用文件');
      const [destination, ...handoverFiles] = args;
      uint(handoverFiles.length, 24, '归档领用数', 1);
      const handovers = [];
      for (const file of handoverFiles) handovers.push(await load(file, handoverLimit));
      const bytes = packBale(handovers);
      const view = openBale(bytes);
      await save(destination, bytes);
      return { hash: view.hash, originals: view.blobs.length, handovers: view.entries.length, bytes: bytes.length };
    }
    case 'archive':
      exact(args, 1);
      return openBale(await load(args[0], baleLimit));
    case 'unpack': {
      exact(args, 3);
      const bytes = extractBale(await load(args[0], baleLimit), ident(args[1], '申领编号'));
      await save(args[2], bytes);
      return open(bytes);
    }
    case 'replay-bale':
      exact(args, 2);
      return replayBale(await load(args[0], baleLimit), ident(args[1], '申领编号'));
    default:
      invalid('syntax', '未找到命令，使用 --help 查看');
  }
}

const command = process.argv.slice(2);
if (!command.length || command[0] === '--help') {
  console.log(usage);
} else {
  try {
    console.log(JSON.stringify(await run(command), null, 2));
  } catch (error) {
    const code = error instanceof TapeIssue ? error.code : 'io';
    const message = error instanceof Error ? error.message : String(error);
    const offset = error instanceof TapeIssue ? error.offset : null;
    console.error(JSON.stringify({ code, message, offset }));
    process.exitCode = 1;
  }
}
