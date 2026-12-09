import { createHash } from 'node:crypto';

export type IssueCode = 'syntax' | 'size' | 'digest' | 'range' | 'duplicate' | 'unavailable' | 'ineligible' | 'conflict';
export class TapeIssue extends Error {
  constructor(readonly code: IssueCode, message: string, readonly offset?: number) {
    super(message);
    this.name = 'TapeIssue';
  }
}
export function invalid(code: IssueCode, message: string, offset?: number): never {
  throw new TapeIssue(code, message, offset);
}
export function uint(value: unknown, max: number, label: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid('range', `${label}需要在 ${min} 到 ${max} 内`);
  }
  return value;
}
export function ident(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Z0-9][A-Z0-9-]{0,19}$/.test(value)) {
    invalid('syntax', `无效的${label}`);
  }
  return value;
}
export function hash(bytes: Uint8Array): Buffer {
  return createHash('sha256').update(bytes).digest();
}
export function digest(bytes: Uint8Array): string {
  return hash(bytes).toString('hex');
}
export function hashString(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-f0-9]{64}$/.test(input)) {
    invalid('syntax', '称重带原件摘要不完整');
  }
  return input;
}

export class Input {
  private head = 0;
  constructor(private readonly bytes: Buffer, private readonly origin = 0) {}
  get offset(): number {
    return this.origin + this.head;
  }
  get remaining(): number {
    return this.bytes.length - this.head;
  }
  block(n: number): Buffer {
    if (n < 0 || !Number.isSafeInteger(n) || n > this.remaining) {
      invalid('size', '来件在要求的范围内已无完整字节', this.offset);
    }
    const start = this.head;
    this.head += n;
    return this.bytes.subarray(start, this.head);
  }
  byte(): number {
    return this.block(1)[0];
  }
  fixed(): number {
    return this.block(4).readUInt32LE();
  }
  count(max: number, label: string): number {
    let power = 1;
    let value = 0;
    const start = this.offset;
    for (let i = 0; i < 5; i += 1) {
      const b = this.byte();
      const part = b & 127;
      value += part * power;
      if (value > max) invalid('range', `${label}超出上限`, start);
      if ((b & 128) === 0) {
        if (i > 0 && part === 0) invalid('syntax', '非规范长度的整数', start);
        return value;
      }
      power *= 128;
    }
    invalid('size', '整数编码超过五字节', start);
  }
  word(label: string): string {
    const size = this.count(20, label);
    const at = this.offset;
    const raw = this.block(size);
    if (raw.some(byte => byte > 127)) invalid('syntax', `${label}不是 ASCII`, at);
    return ident(raw.toString('ascii'), label);
  }
  magic(expected: string): void {
    const at = this.offset;
    if (!this.block(expected.length).equals(Buffer.from(expected))) {
      invalid('syntax', `识别标记需要是 ${expected}`, at);
    }
  }
  done(): void {
    if (this.remaining) invalid('size', '登记内容结束后仍有额外字节', this.offset);
  }
}
export class Output {
  private readonly blocks: Buffer[] = [];
  private used = 0;
  constructor(private readonly cap: number) {}
  append(bytes: Buffer): this {
    if (bytes.length > this.cap - this.used) invalid('size', '打包超出字节预算');
    this.blocks.push(bytes);
    this.used += bytes.length;
    return this;
  }
  byte(value: number): this {
    return this.append(Buffer.from([uint(value, 255, '字节')]));
  }
  fixed(value: number): this {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32LE(uint(value, 0xffffffff, '长度'));
    return this.append(bytes);
  }
  count(value: number): this {
    let n = uint(value, 0xffffffff, '整数');
    const bytes: number[] = [];
    while (n >= 128) {
      bytes.push((n % 128) | 128);
      n = Math.floor(n / 128);
    }
    bytes.push(n);
    return this.append(Buffer.from(bytes));
  }
  word(value: string, label = '名称'): this {
    const raw = Buffer.from(ident(value, label), 'ascii');
    return this.count(raw.length).append(raw);
  }
  end(): Buffer {
    return Buffer.concat(this.blocks, this.used);
  }
}
