/**
 * Zero-dependency Protobuf wire-format reader and writer.
 * Uses BigInt for tags and 64-bit integers to avoid 32-bit JS bitwise truncation.
 */

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

const TWO_64 = 1n << 64n;
const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);
const MAX_UINT64 = TWO_64 - 1n;
const MAX_FIELD_NUMBER = 0x1fffffff; // 536,870,911 per Protobuf spec

function encodeVarintBigInt(value: bigint): Buffer {
  if (value < MIN_INT64 || value > MAX_UINT64) {
    throw new RangeError(`Protobuf varint out of 64-bit range: ${value.toString()}`);
  }
  let n = value < 0n ? TWO_64 + value : value;
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

export class ProtoWriter {
  private readonly chunks: Buffer[] = [];

  private tag(fieldNumber: number, wireType: number): void {
    if (!Number.isInteger(fieldNumber) || fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) {
      throw new RangeError(`Invalid protobuf field number: ${fieldNumber}`);
    }
    this.chunks.push(encodeVarintBigInt((BigInt(fieldNumber) << 3n) | BigInt(wireType)));
  }

  varint(fieldNumber: number, value: number | bigint | string | undefined): this {
    if (value === undefined) return this;
    const n = typeof value === 'bigint'
      ? value
      : typeof value === 'string'
        ? (value.trim() ? BigInt(value.trim()) : 0n)
        : BigInt(Math.trunc(value));
    if (n === 0n) return this;
    this.tag(fieldNumber, WIRE_VARINT);
    this.chunks.push(encodeVarintBigInt(n));
    return this;
  }

  /** Always emits the varint field even when value is 0 (required for proto2 explicit/enum fields and 0-based indices). */
  rawVarint(fieldNumber: number, value: number | bigint): this {
    const n = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
    this.tag(fieldNumber, WIRE_VARINT);
    this.chunks.push(encodeVarintBigInt(n));
    return this;
  }

  bool(fieldNumber: number, value: boolean | undefined): this {
    if (!value) return this;
    this.tag(fieldNumber, WIRE_VARINT);
    this.chunks.push(Buffer.from([1]));
    return this;
  }

  string(fieldNumber: number, value: string | undefined): this {
    if (!value) return this;
    const buf = Buffer.from(value, 'utf8');
    this.tag(fieldNumber, WIRE_BYTES);
    this.chunks.push(encodeVarintBigInt(BigInt(buf.length)), buf);
    return this;
  }

  bytes(fieldNumber: number, value: Uint8Array | undefined): this {
    if (!value || value.length === 0) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.tag(fieldNumber, WIRE_BYTES);
    this.chunks.push(encodeVarintBigInt(BigInt(buf.length)), buf);
    return this;
  }

  /** Always emits the length-delimited field even when empty (required for proto2 `bytes property = 3`). */
  rawBytes(fieldNumber: number, value: Uint8Array): this {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.tag(fieldNumber, WIRE_BYTES);
    this.chunks.push(encodeVarintBigInt(BigInt(buf.length)), buf);
    return this;
  }

  message(fieldNumber: number, build: (w: ProtoWriter) => void): this {
    const inner = new ProtoWriter();
    build(inner);
    const buf = inner.finish();
    this.tag(fieldNumber, WIRE_BYTES);
    this.chunks.push(encodeVarintBigInt(BigInt(buf.length)), buf);
    return this;
  }

  packedVarints(fieldNumber: number, values: ReadonlyArray<number | bigint | string>): this {
    if (!values.length) return this;
    const parts: Buffer[] = [];
    for (const v of values) {
      const n = typeof v === 'bigint' ? v : typeof v === 'string' ? BigInt(v) : BigInt(Math.trunc(v));
      parts.push(encodeVarintBigInt(n));
    }
    const packed = Buffer.concat(parts);
    this.tag(fieldNumber, WIRE_BYTES);
    this.chunks.push(encodeVarintBigInt(BigInt(packed.length)), packed);
    return this;
  }

  finish(): Buffer {
    return this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
  }
}

export class ProtoReader {
  private offset = 0;

  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.buf.length;
  }

  readTag(): { field: number; wire: number } | undefined {
    if (this.offset >= this.buf.length) return undefined;
    const raw = this.readVarintBigInt();
    const fieldBig = raw >> 3n;
    if (fieldBig < 1n || fieldBig > BigInt(MAX_FIELD_NUMBER)) {
      throw new Error(`Invalid protobuf tag field number: ${fieldBig.toString()}`);
    }
    return { field: Number(fieldBig), wire: Number(raw & 7n) };
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    let count = 0;
    while (this.offset < this.buf.length) {
      const byte = this.buf[this.offset++]!;
      count += 1;
      if (count === 10) {
        if ((byte & 0x80) !== 0 || byte > 0x01) {
          throw new Error('Protobuf 64-bit varint overflow');
        }
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new Error('Unexpected EOF while reading protobuf varint');
  }

  readSignedInt64String(): string {
    const raw = this.readVarintBigInt();
    const signed = raw > MAX_INT64 ? raw - TWO_64 : raw;
    return signed.toString();
  }

  readUint64String(): string {
    return this.readVarintBigInt().toString();
  }

  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarintBigInt()));
  }

  readUint32(): number {
    return Number(BigInt.asUintN(32, this.readVarintBigInt()));
  }

  readBool(): boolean {
    return this.readVarintBigInt() !== 0n;
  }

  readBytes(): Buffer {
    const lengthBig = this.readVarintBigInt();
    if (lengthBig < 0n || lengthBig > BigInt(this.buf.length - this.offset)) {
      throw new Error('Protobuf length-delimited field exceeds buffer bounds');
    }
    const length = Number(lengthBig);
    const slice = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return Buffer.from(slice);
  }

  readString(): string {
    return this.readBytes().toString('utf8');
  }

  readPackedInt32s(): number[] {
    const slice = this.readBytes();
    const inner = new ProtoReader(slice);
    const out: number[] = [];
    while (!inner.done) out.push(inner.readInt32());
    return out;
  }

  readPackedInt64Strings(): string[] {
    const slice = this.readBytes();
    const inner = new ProtoReader(slice);
    const out: string[] = [];
    while (!inner.done) out.push(inner.readSignedInt64String());
    return out;
  }

  skip(wire: number): void {
    if (wire === WIRE_VARINT) {
      this.readVarintBigInt();
    } else if (wire === WIRE_FIXED64) {
      this.offset += 8;
    } else if (wire === WIRE_BYTES) {
      const lengthBig = this.readVarintBigInt();
      if (lengthBig < 0n || lengthBig > BigInt(this.buf.length - this.offset)) {
        throw new Error('Protobuf skip exceeds buffer bounds');
      }
      this.offset += Number(lengthBig);
    } else if (wire === WIRE_FIXED32) {
      this.offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wire}`);
    }
    if (this.offset > this.buf.length) {
      throw new Error('Protobuf skip exceeds buffer bounds');
    }
  }
}
