import crypto from 'node:crypto';
import zlib from 'node:zlib';

/**
 * Dependency-free Apache Parquet (Format v2) writer & reader implemented in pure TypeScript.
 * Uses Node.js built-in ZSTD (fallback to GZIP or UNCOMPRESSED when requested) so zero
 * external npm dependencies or lockfile changes are required.
 *
 * Implements:
 * - PAR1 header & footer magic bytes
 * - Standard Apache Thrift Compact Protocol for FileMetaData, SchemaElement, RowGroup,
 *   ColumnChunk, ColumnMetaData, PageHeader, and DataPageHeader
 * - PLAIN encoding for BYTE_ARRAY/UTF8, INT64, DOUBLE, BOOLEAN
 * - RLE/bit-packed hybrid encoding for OPTIONAL definition levels (max_definition_level = 1)
 * - LogicalType.STRING (field 10) alongside converted_type = UTF8 for modern reader compatibility
 * - Exact 64-bit INT64 precision via BigInt (returns Number when inside JS safe integer range)
 * - Clean empty-table metadata (0 row groups when numRows === 0)
 * - Full round-trip decode & structural integrity verification
 *
 * NOTE: Current implementation buffers the single row group in memory; multi-row-group
 * streaming for very large tables is not yet implemented. External reader verification
 * (DuckDB / PyArrow / Polars) must be run in an environment with those tools installed.
 */

export const PARQUET_MAGIC = Buffer.from('PAR1', 'ascii');

export type ParquetCodecName = 'UNCOMPRESSED' | 'GZIP' | 'ZSTD';

export type ParquetColumnPhysicalType = 'BOOLEAN' | 'INT64' | 'DOUBLE' | 'BYTE_ARRAY';

export type ParquetColumnLogicalType = 'UTF8' | 'INT64' | 'DOUBLE' | 'BOOLEAN';

export interface ParquetColumnSchema {
  name: string;
  type: ParquetColumnLogicalType;
  nullable: boolean;
}

export interface ParquetTableMetadata {
  version: number;
  numRows: number;
  codec: ParquetCodecName;
  schema: ParquetColumnSchema[];
  keyValueMetadata: Record<string, string>;
  createdBy: string;
}

export type ParquetScalar = string | number | bigint | boolean | null | undefined;
export type ParquetRow = Record<string, ParquetScalar>;

export interface DecodedParquetTable {
  metadata: ParquetTableMetadata;
  rows: Record<string, string | number | bigint | boolean | null>[];
  sha256: string;
  sizeBytes: number;
}

// Parquet Thrift enum constants (from apache/parquet-format parquet.thrift)
const THRIFT_PHYSICAL_TYPE: Record<ParquetColumnPhysicalType, number> = {
  BOOLEAN: 0,
  INT64: 2,
  DOUBLE: 5,
  BYTE_ARRAY: 6,
};

const THRIFT_PHYSICAL_TYPE_REV: Record<number, ParquetColumnPhysicalType> = {
  0: 'BOOLEAN',
  2: 'INT64',
  5: 'DOUBLE',
  6: 'BYTE_ARRAY',
};

const THRIFT_CONVERTED_UTF8 = 0;
const THRIFT_REP_REQUIRED = 0;
const THRIFT_REP_OPTIONAL = 1;
const THRIFT_ENCODING_PLAIN = 0;
const THRIFT_ENCODING_RLE = 3;
const THRIFT_PAGE_TYPE_DATA_PAGE = 0;

const THRIFT_CODEC: Record<ParquetCodecName, number> = {
  UNCOMPRESSED: 0,
  GZIP: 2,
  ZSTD: 6,
};

const THRIFT_CODEC_REV: Record<number, ParquetCodecName> = {
  0: 'UNCOMPRESSED',
  2: 'GZIP',
  6: 'ZSTD',
};

// Thrift Compact Protocol field types
const T_STOP = 0;
const T_BOOL_TRUE = 1;
const T_BOOL_FALSE = 2;
const T_I32 = 5;
const T_I64 = 6;
const T_BINARY = 8;
const T_LIST = 9;
const T_STRUCT = 12;

export function hasNativeZstd(): boolean {
  const z = zlib as unknown as {
    zstdCompressSync?: (input: Uint8Array) => Buffer;
    zstdDecompressSync?: (input: Uint8Array) => Buffer;
  };
  return typeof z.zstdCompressSync === 'function' && typeof z.zstdDecompressSync === 'function';
}

export function resolveDefaultParquetCodec(): ParquetCodecName {
  return hasNativeZstd() ? 'ZSTD' : 'GZIP';
}

function compressBlock(raw: Buffer, codec: ParquetCodecName): Buffer {
  if (codec === 'UNCOMPRESSED') return raw;
  if (codec === 'GZIP') return zlib.gzipSync(raw);
  const z = zlib as unknown as { zstdCompressSync?: (input: Uint8Array) => Buffer };
  if (typeof z.zstdCompressSync !== 'function') {
    throw new Error('ZSTD compression is not available in this Node.js runtime.');
  }
  return Buffer.from(z.zstdCompressSync(raw));
}

function decompressBlock(compressed: Buffer, codec: ParquetCodecName): Buffer {
  if (codec === 'UNCOMPRESSED') return compressed;
  if (codec === 'GZIP') return zlib.gunzipSync(compressed);
  const z = zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer };
  if (typeof z.zstdDecompressSync !== 'function') {
    throw new Error('ZSTD decompression is not available in this Node.js runtime.');
  }
  return Buffer.from(z.zstdDecompressSync(compressed));
}

// ---------- Thrift Compact Protocol Writer ----------

class ThriftCompactWriter {
  private chunks: Buffer[] = [];
  private lastFieldIdStack: number[] = [];
  private lastFieldId = 0;

  private pushByte(b: number): void {
    this.chunks.push(Buffer.from([b & 0xff]));
  }

  private pushBytes(buf: Buffer): void {
    if (buf.length > 0) this.chunks.push(buf);
  }

  writeVarint(value: number | bigint): void {
    let v = typeof value === 'bigint' ? value : BigInt(value);
    if (v < 0n) {
      throw new Error('Unsigned varint cannot be negative.');
    }
    const out: number[] = [];
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    this.pushBytes(Buffer.from(out));
  }

  private toZigZag(value: number | bigint): bigint {
    const v = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
    return (v << 1n) ^ (v >> 63n);
  }

  writeStructBegin(): void {
    this.lastFieldIdStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  writeStructEnd(): void {
    this.pushByte(T_STOP);
    this.lastFieldId = this.lastFieldIdStack.pop() ?? 0;
  }

  private writeFieldHeader(fieldId: number, type: number): void {
    const delta = fieldId - this.lastFieldId;
    if (delta > 0 && delta <= 15) {
      this.pushByte((delta << 4) | (type & 0x0f));
    } else {
      this.pushByte(type & 0x0f);
      this.writeVarint(this.toZigZag(fieldId));
    }
    this.lastFieldId = fieldId;
  }

  writeBoolField(fieldId: number, value: boolean): void {
    this.writeFieldHeader(fieldId, value ? T_BOOL_TRUE : T_BOOL_FALSE);
  }

  writeI32Field(fieldId: number, value: number): void {
    this.writeFieldHeader(fieldId, T_I32);
    this.writeVarint(this.toZigZag(value));
  }

  writeI64Field(fieldId: number, value: number | bigint): void {
    this.writeFieldHeader(fieldId, T_I64);
    this.writeVarint(this.toZigZag(typeof value === 'bigint' ? value : Math.trunc(value)));
  }

  writeStringField(fieldId: number, value: string): void {
    const buf = Buffer.from(value, 'utf8');
    this.writeFieldHeader(fieldId, T_BINARY);
    this.writeVarint(buf.length);
    this.pushBytes(buf);
  }

  writeStructFieldBegin(fieldId: number): void {
    this.writeFieldHeader(fieldId, T_STRUCT);
    this.writeStructBegin();
  }

  writeListFieldBegin(fieldId: number, elemType: number, size: number): void {
    this.writeFieldHeader(fieldId, T_LIST);
    if (size < 15) {
      this.pushByte((size << 4) | (elemType & 0x0f));
    } else {
      this.pushByte(0xf0 | (elemType & 0x0f));
      this.writeVarint(size);
    }
  }

  writeI32Elem(value: number): void {
    this.writeVarint(this.toZigZag(value));
  }

  writeStringElem(value: string): void {
    const buf = Buffer.from(value, 'utf8');
    this.writeVarint(buf.length);
    this.pushBytes(buf);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

// ---------- Thrift Compact Protocol Reader ----------

class ThriftCompactReader {
  private pos = 0;
  private lastFieldIdStack: number[] = [];
  private lastFieldId = 0;

  constructor(private readonly buf: Buffer, startOffset = 0) {
    this.pos = startOffset;
  }

  getOffset(): number {
    return this.pos;
  }

  private readByte(): number {
    if (this.pos >= this.buf.length) {
      throw new Error('Unexpected EOF while reading Thrift Compact struct.');
    }
    return this.buf[this.pos++]!;
  }

  readVarint(): bigint {
    let shift = 0n;
    let result = 0n;
    while (true) {
      const b = BigInt(this.readByte());
      result |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) return result;
      shift += 7n;
      if (shift > 70n) throw new Error('Varint overflow in Thrift Compact stream.');
    }
  }

  private fromZigZag(zz: bigint): bigint {
    return (zz >> 1n) ^ -(zz & 1n);
  }

  readStructBegin(): void {
    this.lastFieldIdStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  readStructEnd(): void {
    this.lastFieldId = this.lastFieldIdStack.pop() ?? 0;
  }

  readFieldBegin(): { type: number; fieldId: number } {
    const b = this.readByte();
    if (b === T_STOP) {
      return { type: T_STOP, fieldId: 0 };
    }
    const type = b & 0x0f;
    const modifier = (b >> 4) & 0x0f;
    let fieldId: number;
    if (modifier === 0) {
      fieldId = Number(this.fromZigZag(this.readVarint()));
    } else {
      fieldId = this.lastFieldId + modifier;
    }
    this.lastFieldId = fieldId;
    return { type, fieldId };
  }

  readI32(): number {
    return Number(this.fromZigZag(this.readVarint()));
  }

  readI64(): bigint {
    return this.fromZigZag(this.readVarint());
  }

  readString(): string {
    const len = Number(this.readVarint());
    if (len < 0 || this.pos + len > this.buf.length) {
      throw new Error('Invalid string length in Thrift Compact stream.');
    }
    const out = this.buf.subarray(this.pos, this.pos + len).toString('utf8');
    this.pos += len;
    return out;
  }

  readListBegin(): { elemType: number; size: number } {
    const sizeAndType = this.readByte();
    const elemType = sizeAndType & 0x0f;
    let size = (sizeAndType >> 4) & 0x0f;
    if (size === 15) {
      size = Number(this.readVarint());
    }
    return { elemType, size };
  }

  skip(type: number): void {
    switch (type) {
      case T_BOOL_TRUE:
      case T_BOOL_FALSE:
        return;
      case 3: // T_BYTE
        this.readByte();
        return;
      case 4: // T_I16
      case T_I32:
      case T_I64:
        this.readVarint();
        return;
      case 7: // T_DOUBLE
        this.pos += 8;
        return;
      case T_BINARY: {
        const len = Number(this.readVarint());
        this.pos += len;
        return;
      }
      case T_LIST:
      case 10: { // T_SET
        const { elemType, size } = this.readListBegin();
        for (let i = 0; i < size; i++) this.skip(elemType);
        return;
      }
      case 11: { // T_MAP
        const size = Number(this.readVarint());
        if (size === 0) return;
        const kv = this.readByte();
        const kType = (kv >> 4) & 0x0f;
        const vType = kv & 0x0f;
        for (let i = 0; i < size; i++) {
          this.skip(kType);
          this.skip(vType);
        }
        return;
      }
      case T_STRUCT: {
        this.readStructBegin();
        while (true) {
          const f = this.readFieldBegin();
          if (f.type === T_STOP) break;
          this.skip(f.type);
        }
        this.readStructEnd();
        return;
      }
      default:
        throw new Error(`Unsupported Thrift Compact type ${type} during skip.`);
    }
  }
}

// ---------- RLE / Bit-Packed Hybrid Definition Levels (bitWidth = 1) ----------

function encodeDefinitionLevels(levels: number[]): Buffer {
  // Single bit-packed or RLE run (bitWidth = 1). Prefix with 4-byte little-endian byte length.
  if (levels.length === 0) {
    const empty = Buffer.alloc(4);
    empty.writeUInt32LE(0, 0);
    return empty;
  }
  const encodedParts: number[] = [];
  let i = 0;
  while (i < levels.length) {
    let runLen = 1;
    const val = levels[i] ? 1 : 0;
    while (i + runLen < levels.length && (levels[i + runLen] ? 1 : 0) === val) {
      runLen += 1;
    }
    // RLE header: (runLen << 1) | 0 encoded as unsigned varint, followed by 1 byte value
    let header = BigInt(runLen) << 1n;
    while (header >= 0x80n) {
      encodedParts.push(Number((header & 0x7fn) | 0x80n));
      header >>= 7n;
    }
    encodedParts.push(Number(header));
    encodedParts.push(val);
    i += runLen;
  }
  const payload = Buffer.from(encodedParts);
  const out = Buffer.alloc(4 + payload.length);
  out.writeUInt32LE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

function decodeDefinitionLevels(buf: Buffer, offset: number, count: number): { levels: number[]; nextOffset: number } {
  const byteLen = buf.readUInt32LE(offset);
  let pos = offset + 4;
  const end = pos + byteLen;
  if (end > buf.length) {
    throw new Error('Corrupt Parquet definition level length.');
  }
  const levels: number[] = [];
  while (levels.length < count && pos < end) {
    let shift = 0n;
    let header = 0n;
    while (true) {
      const b = BigInt(buf[pos++]!);
      header |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) break;
      shift += 7n;
    }
    if ((header & 1n) === 0n) {
      const runLen = Number(header >> 1n);
      const val = buf[pos++]! & 1;
      for (let k = 0; k < runLen && levels.length < count; k++) {
        levels.push(val);
      }
    } else {
      const numGroups = Number(header >> 1n);
      const totalPacked = numGroups * 8;
      for (let g = 0; g < numGroups; g++) {
        const byte = buf[pos++]!;
        for (let bit = 0; bit < 8 && levels.length < count; bit++) {
          levels.push((byte >> bit) & 1);
        }
      }
      if (totalPacked === 0) break;
    }
  }
  return { levels, nextOffset: end };
}

function logicalToPhysical(logical: ParquetColumnLogicalType): ParquetColumnPhysicalType {
  switch (logical) {
    case 'UTF8':
      return 'BYTE_ARRAY';
    case 'INT64':
      return 'INT64';
    case 'DOUBLE':
      return 'DOUBLE';
    case 'BOOLEAN':
      return 'BOOLEAN';
  }
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const JS_MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const JS_MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toExactInt64(val: string | number | bigint | boolean): bigint {
  let bi: bigint;
  if (typeof val === 'bigint') {
    bi = val;
  } else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid INT64 string value: "${val}"`);
    }
    bi = BigInt(trimmed);
  } else if (typeof val === 'number') {
    if (!Number.isFinite(val) || !Number.isInteger(val)) {
      throw new Error(`Invalid non-integer INT64 number value: ${val}`);
    }
    bi = BigInt(val);
  } else {
    bi = val ? 1n : 0n;
  }
  if (bi < INT64_MIN || bi > INT64_MAX) {
    throw new Error(`INT64 value out of signed 64-bit range: ${bi.toString()}`);
  }
  return bi;
}

function encodePlainValues(
  type: ParquetColumnLogicalType,
  values: Array<string | number | bigint | boolean>
): Buffer {
  if (values.length === 0) return Buffer.alloc(0);
  if (type === 'UTF8') {
    const parts: Buffer[] = [];
    for (const v of values) {
      const strBuf = Buffer.from(String(v), 'utf8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32LE(strBuf.length, 0);
      parts.push(lenBuf, strBuf);
    }
    return Buffer.concat(parts);
  }
  if (type === 'INT64') {
    const buf = Buffer.alloc(values.length * 8);
    for (let i = 0; i < values.length; i++) {
      buf.writeBigInt64LE(toExactInt64(values[i]!), i * 8);
    }
    return buf;
  }
  if (type === 'DOUBLE') {
    const buf = Buffer.alloc(values.length * 8);
    for (let i = 0; i < values.length; i++) {
      buf.writeDoubleLE(Number(values[i]), i * 8);
    }
    return buf;
  }
  // BOOLEAN: bit-packed LSB first
  const byteCount = Math.ceil(values.length / 8);
  const buf = Buffer.alloc(byteCount);
  for (let i = 0; i < values.length; i++) {
    if (values[i]) {
      buf[i >> 3]! |= 1 << (i & 7);
    }
  }
  return buf;
}

function decodePlainValues(
  type: ParquetColumnPhysicalType,
  buf: Buffer,
  offset: number,
  nonNullCount: number
): Array<string | number | bigint | boolean> {
  const out: Array<string | number | bigint | boolean> = [];
  let pos = offset;
  if (type === 'BYTE_ARRAY') {
    for (let i = 0; i < nonNullCount; i++) {
      if (pos + 4 > buf.length) throw new Error('Corrupt Parquet BYTE_ARRAY length.');
      const len = buf.readUInt32LE(pos);
      pos += 4;
      if (pos + len > buf.length) throw new Error('Corrupt Parquet BYTE_ARRAY payload.');
      out.push(buf.subarray(pos, pos + len).toString('utf8'));
      pos += len;
    }
    return out;
  }
  if (type === 'INT64') {
    for (let i = 0; i < nonNullCount; i++) {
      if (pos + 8 > buf.length) throw new Error('Corrupt Parquet INT64 value.');
      const bi = buf.readBigInt64LE(pos);
      // Preserve exact precision beyond JS safe integer range as BigInt
      out.push(bi >= JS_MIN_SAFE && bi <= JS_MAX_SAFE ? Number(bi) : bi);
      pos += 8;
    }
    return out;
  }
  if (type === 'DOUBLE') {
    for (let i = 0; i < nonNullCount; i++) {
      if (pos + 8 > buf.length) throw new Error('Corrupt Parquet DOUBLE value.');
      out.push(buf.readDoubleLE(pos));
      pos += 8;
    }
    return out;
  }
  // BOOLEAN
  for (let i = 0; i < nonNullCount; i++) {
    const byteIdx = pos + (i >> 3);
    if (byteIdx >= buf.length) throw new Error('Corrupt Parquet BOOLEAN value.');
    out.push(Boolean((buf[byteIdx]! >> (i & 7)) & 1));
  }
  return out;
}

function writePageHeader(params: {
  uncompressedPageSize: number;
  compressedPageSize: number;
  numValues: number;
}): Buffer {
  const w = new ThriftCompactWriter();
  w.writeStructBegin();
  w.writeI32Field(1, THRIFT_PAGE_TYPE_DATA_PAGE); // type
  w.writeI32Field(2, params.uncompressedPageSize); // uncompressed_page_size
  w.writeI32Field(3, params.compressedPageSize); // compressed_page_size
  w.writeStructFieldBegin(5); // data_page_header
  w.writeI32Field(1, params.numValues); // num_values
  w.writeI32Field(2, THRIFT_ENCODING_PLAIN); // encoding
  w.writeI32Field(3, THRIFT_ENCODING_RLE); // definition_level_encoding
  w.writeI32Field(4, THRIFT_ENCODING_RLE); // repetition_level_encoding
  w.writeStructEnd();
  w.writeStructEnd();
  return w.toBuffer();
}

function readPageHeader(buf: Buffer, offset: number): {
  type: number;
  uncompressedPageSize: number;
  compressedPageSize: number;
  numValues: number;
  nextOffset: number;
} {
  const r = new ThriftCompactReader(buf, offset);
  let type = 0;
  let uncompressedPageSize = 0;
  let compressedPageSize = 0;
  let numValues = 0;
  r.readStructBegin();
  while (true) {
    const f = r.readFieldBegin();
    if (f.type === T_STOP) break;
    if (f.fieldId === 1) type = r.readI32();
    else if (f.fieldId === 2) uncompressedPageSize = r.readI32();
    else if (f.fieldId === 3) compressedPageSize = r.readI32();
    else if (f.fieldId === 5 && f.type === T_STRUCT) {
      r.readStructBegin();
      while (true) {
        const df = r.readFieldBegin();
        if (df.type === T_STOP) break;
        if (df.fieldId === 1) numValues = r.readI32();
        else r.skip(df.type);
      }
      r.readStructEnd();
    } else {
      r.skip(f.type);
    }
  }
  r.readStructEnd();
  return {
    type,
    uncompressedPageSize,
    compressedPageSize,
    numValues,
    nextOffset: r.getOffset(),
  };
}

export function writeParquetTable(params: {
  schema: ParquetColumnSchema[];
  rows: ParquetRow[];
  codec?: ParquetCodecName;
  keyValueMetadata?: Record<string, string>;
  createdBy?: string;
}): {
  bytes: Buffer;
  sha256: string;
  sizeBytes: number;
  numRows: number;
  codec: ParquetCodecName;
} {
  if (!params.schema.length) {
    throw new Error('Parquet schema must define at least one column.');
  }
  const seenNames = new Set<string>();
  for (const col of params.schema) {
    if (!col.name || !col.name.trim() || seenNames.has(col.name)) {
      throw new Error(`Invalid or duplicate Parquet column name: "${col.name}"`);
    }
    seenNames.add(col.name);
  }
  const codec: ParquetCodecName = params.codec ?? resolveDefaultParquetCodec();
  const createdBy = params.createdBy ?? 'Veylo CRM ParquetWriter/2.1';
  const numRows = params.rows.length;

  const bodyParts: Buffer[] = [PARQUET_MAGIC];
  let currentOffset = PARQUET_MAGIC.length;

  interface WrittenColumnMeta {
    col: ParquetColumnSchema;
    physicalType: ParquetColumnPhysicalType;
    fileOffset: number;
    dataPageOffset: number;
    totalUncompressedSize: number;
    totalCompressedSize: number;
    numValues: number;
  }

  const writtenCols: WrittenColumnMeta[] = [];
  let rowGroupTotalBytes = 0;

  if (numRows > 0) {
    for (const col of params.schema) {
      const physicalType = logicalToPhysical(col.type);
      const defLevels: number[] = [];
      const nonNullValues: Array<string | number | bigint | boolean> = [];

      for (const row of params.rows) {
        const raw = row[col.name];
        if (raw === null || raw === undefined) {
          if (!col.nullable) {
            throw new Error(`Non-nullable Parquet column "${col.name}" received null/undefined.`);
          }
          defLevels.push(0);
        } else {
          defLevels.push(1);
          nonNullValues.push(raw);
        }
      }

      const defBuf = col.nullable ? encodeDefinitionLevels(defLevels) : Buffer.alloc(0);
      const valBuf = encodePlainValues(col.type, nonNullValues);
      const uncompressedPage = Buffer.concat([defBuf, valBuf]);
      const compressedPage = compressBlock(uncompressedPage, codec);
      const headerBuf = writePageHeader({
        uncompressedPageSize: uncompressedPage.length,
        compressedPageSize: compressedPage.length,
        numValues: numRows,
      });

      const dataPageOffset = currentOffset;
      bodyParts.push(headerBuf, compressedPage);
      const chunkDiskSize = headerBuf.length + compressedPage.length;
      const chunkUncompressedSize = headerBuf.length + uncompressedPage.length;
      currentOffset += chunkDiskSize;
      rowGroupTotalBytes += chunkDiskSize;

      writtenCols.push({
        col,
        physicalType,
        fileOffset: dataPageOffset,
        dataPageOffset,
        totalUncompressedSize: chunkUncompressedSize,
        totalCompressedSize: chunkDiskSize,
        numValues: numRows,
      });
    }
  }

  // Write Thrift FileMetaData
  const fw = new ThriftCompactWriter();
  fw.writeStructBegin();
  fw.writeI32Field(1, 2); // version = 2

  // field 2: schema list (root + leaf elements)
  fw.writeListFieldBegin(2, T_STRUCT, 1 + params.schema.length);
  // root element
  fw.writeStructBegin();
  fw.writeStringField(4, 'veylo_schema');
  fw.writeI32Field(5, params.schema.length);
  fw.writeStructEnd();
  // column elements
  for (const col of params.schema) {
    fw.writeStructBegin();
    fw.writeI32Field(1, THRIFT_PHYSICAL_TYPE[logicalToPhysical(col.type)]);
    fw.writeI32Field(3, col.nullable ? THRIFT_REP_OPTIONAL : THRIFT_REP_REQUIRED);
    fw.writeStringField(4, col.name);
    if (col.type === 'UTF8') {
      fw.writeI32Field(6, THRIFT_CONVERTED_UTF8);
      // Modern Parquet LogicalType union: field 10 -> LogicalType.STRING (field 1: empty StringType struct)
      fw.writeStructFieldBegin(10);
      fw.writeStructFieldBegin(1);
      fw.writeStructEnd();
      fw.writeStructEnd();
    }
    fw.writeStructEnd();
  }

  // field 3: num_rows
  fw.writeI64Field(3, numRows);

  // field 4: row_groups (0 row groups when empty for maximum external reader compatibility)
  if (numRows === 0) {
    fw.writeListFieldBegin(4, T_STRUCT, 0);
  } else {
    fw.writeListFieldBegin(4, T_STRUCT, 1);
    fw.writeStructBegin();
    fw.writeListFieldBegin(1, T_STRUCT, writtenCols.length);
    for (const wc of writtenCols) {
      fw.writeStructBegin();
      fw.writeI64Field(2, wc.fileOffset);
      fw.writeStructFieldBegin(3); // meta_data: ColumnMetaData
      fw.writeI32Field(1, THRIFT_PHYSICAL_TYPE[wc.physicalType]);
      fw.writeListFieldBegin(2, T_I32, 2);
      fw.writeI32Elem(THRIFT_ENCODING_PLAIN);
      fw.writeI32Elem(THRIFT_ENCODING_RLE);
      fw.writeListFieldBegin(3, T_BINARY, 1);
      fw.writeStringElem(wc.col.name);
      fw.writeI32Field(4, THRIFT_CODEC[codec]);
      fw.writeI64Field(5, wc.numValues);
      fw.writeI64Field(6, wc.totalUncompressedSize);
      fw.writeI64Field(7, wc.totalCompressedSize);
      fw.writeI64Field(9, wc.dataPageOffset);
      fw.writeStructEnd(); // ColumnMetaData
      fw.writeStructEnd(); // ColumnChunk
    }
    fw.writeI64Field(2, rowGroupTotalBytes); // total_byte_size
    fw.writeI64Field(3, numRows); // num_rows
    fw.writeStructEnd(); // RowGroup
  }

  // field 5: key_value_metadata
  const kvEntries = Object.entries(params.keyValueMetadata || {});
  if (kvEntries.length > 0) {
    fw.writeListFieldBegin(5, T_STRUCT, kvEntries.length);
    for (const [k, v] of kvEntries) {
      fw.writeStructBegin();
      fw.writeStringField(1, String(k));
      fw.writeStringField(2, String(v));
      fw.writeStructEnd();
    }
  }

  // field 6: created_by
  fw.writeStringField(6, createdBy);
  fw.writeStructEnd(); // FileMetaData

  const footerBuf = fw.toBuffer();
  const footerLenBuf = Buffer.alloc(4);
  footerLenBuf.writeUInt32LE(footerBuf.length, 0);

  const bytes = Buffer.concat([...bodyParts, footerBuf, footerLenBuf, PARQUET_MAGIC]);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    sha256,
    sizeBytes: bytes.byteLength,
    numRows,
    codec,
  };
}

export function isParquetBuffer(raw: Uint8Array | Buffer): boolean {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 12) return false;
  return (
    buf.subarray(0, 4).equals(PARQUET_MAGIC) &&
    buf.subarray(buf.length - 4).equals(PARQUET_MAGIC)
  );
}

export function readParquetTable(raw: Uint8Array | Buffer): DecodedParquetTable {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (!isParquetBuffer(buf)) {
    throw new Error('Invalid Parquet file: missing PAR1 magic header/footer bytes.');
  }
  const footerLen = buf.readUInt32LE(buf.length - 8);
  const footerStart = buf.length - 8 - footerLen;
  if (footerLen <= 0 || footerStart < 4) {
    throw new Error('Invalid Parquet file: corrupted footer length.');
  }

  const r = new ThriftCompactReader(buf, footerStart);
  let version = 1;
  let numRows = 0;
  let createdBy = '';
  const schema: ParquetColumnSchema[] = [];
  const keyValueMetadata: Record<string, string> = {};

  interface ParsedChunk {
    physicalType: ParquetColumnPhysicalType;
    name: string;
    codec: ParquetCodecName;
    numValues: number;
    dataPageOffset: number;
  }
  const rowGroups: ParsedChunk[][] = [];

  r.readStructBegin();
  while (true) {
    const f = r.readFieldBegin();
    if (f.type === T_STOP) break;
    if (f.fieldId === 1) {
      version = r.readI32();
    } else if (f.fieldId === 2 && f.type === T_LIST) {
      const { size } = r.readListBegin();
      for (let i = 0; i < size; i++) {
        let physType = -1;
        let rep = THRIFT_REP_OPTIONAL;
        let name = '';
        let converted = -1;
        r.readStructBegin();
        while (true) {
          const sf = r.readFieldBegin();
          if (sf.type === T_STOP) break;
          if (sf.fieldId === 1) physType = r.readI32();
          else if (sf.fieldId === 3) rep = r.readI32();
          else if (sf.fieldId === 4) name = r.readString();
          else if (sf.fieldId === 6) converted = r.readI32();
          else r.skip(sf.type);
        }
        r.readStructEnd();
        if (i > 0 && name) {
          const mappedPhys = THRIFT_PHYSICAL_TYPE_REV[physType];
          const logical: ParquetColumnLogicalType =
            mappedPhys === 'INT64'
              ? 'INT64'
              : mappedPhys === 'DOUBLE'
                ? 'DOUBLE'
                : mappedPhys === 'BOOLEAN'
                  ? 'BOOLEAN'
                  : converted === THRIFT_CONVERTED_UTF8
                    ? 'UTF8'
                    : 'UTF8';
          schema.push({
            name,
            type: logical,
            nullable: rep !== THRIFT_REP_REQUIRED,
          });
        }
      }
    } else if (f.fieldId === 3) {
      numRows = Number(r.readI64());
    } else if (f.fieldId === 4 && f.type === T_LIST) {
      const { size: rgCount } = r.readListBegin();
      for (let g = 0; g < rgCount; g++) {
        const chunks: ParsedChunk[] = [];
        r.readStructBegin();
        while (true) {
          const rgf = r.readFieldBegin();
          if (rgf.type === T_STOP) break;
          if (rgf.fieldId === 1 && rgf.type === T_LIST) {
            const { size: colCount } = r.readListBegin();
            for (let c = 0; c < colCount; c++) {
              let physType = 6;
              let colName = '';
              let codecCode = 0;
              let colNumValues = 0;
              let dataPageOffset = 0;
              r.readStructBegin();
              while (true) {
                const ccf = r.readFieldBegin();
                if (ccf.type === T_STOP) break;
                if (ccf.fieldId === 3 && ccf.type === T_STRUCT) {
                  r.readStructBegin();
                  while (true) {
                    const mdf = r.readFieldBegin();
                    if (mdf.type === T_STOP) break;
                    if (mdf.fieldId === 1) physType = r.readI32();
                    else if (mdf.fieldId === 3 && mdf.type === T_LIST) {
                      const { size: pLen } = r.readListBegin();
                      const pathParts: string[] = [];
                      for (let p = 0; p < pLen; p++) pathParts.push(r.readString());
                      colName = pathParts.join('.');
                    } else if (mdf.fieldId === 4) codecCode = r.readI32();
                    else if (mdf.fieldId === 5) colNumValues = Number(r.readI64());
                    else if (mdf.fieldId === 9) dataPageOffset = Number(r.readI64());
                    else r.skip(mdf.type);
                  }
                  r.readStructEnd();
                } else {
                  r.skip(ccf.type);
                }
              }
              r.readStructEnd();
              const physicalType = THRIFT_PHYSICAL_TYPE_REV[physType] || 'BYTE_ARRAY';
              const codec = THRIFT_CODEC_REV[codecCode];
              if (!codec) {
                throw new Error(`Unsupported Parquet compression codec code: ${codecCode}`);
              }
              chunks.push({
                physicalType,
                name: colName,
                codec,
                numValues: colNumValues,
                dataPageOffset,
              });
            }
          } else {
            r.skip(rgf.type);
          }
        }
        r.readStructEnd();
        rowGroups.push(chunks);
      }
    } else if (f.fieldId === 5 && f.type === T_LIST) {
      const { size } = r.readListBegin();
      for (let i = 0; i < size; i++) {
        let k = '';
        let v = '';
        r.readStructBegin();
        while (true) {
          const kvf = r.readFieldBegin();
          if (kvf.type === T_STOP) break;
          if (kvf.fieldId === 1) k = r.readString();
          else if (kvf.fieldId === 2) v = r.readString();
          else r.skip(kvf.type);
        }
        r.readStructEnd();
        if (k) keyValueMetadata[k] = v;
      }
    } else if (f.fieldId === 6) {
      createdBy = r.readString();
    } else {
      r.skip(f.type);
    }
  }
  r.readStructEnd();

  const schemaByName = new Map(schema.map((s) => [s.name, s]));
  const rows: Record<string, string | number | bigint | boolean | null>[] = [];
  let detectedCodec: ParquetCodecName = 'UNCOMPRESSED';

  for (const chunks of rowGroups) {
    const colValues = new Map<string, Array<string | number | bigint | boolean | null>>();
    let rgRows = 0;

    for (const chunk of chunks) {
      detectedCodec = chunk.codec;
      const colSchema = schemaByName.get(chunk.name);
      if (chunk.dataPageOffset < 4 || chunk.dataPageOffset >= footerStart) {
        throw new Error(`Corrupt Parquet data_page_offset for column "${chunk.name}".`);
      }
      const header = readPageHeader(buf, chunk.dataPageOffset);
      if (header.numValues < 0 || header.compressedPageSize < 0 || header.uncompressedPageSize < 0) {
        throw new Error(`Corrupt Parquet page header values for column "${chunk.name}".`);
      }
      const compStart = header.nextOffset;
      const compEnd = compStart + header.compressedPageSize;
      if (compEnd > footerStart) {
        throw new Error(`Corrupt Parquet page bounds for column "${chunk.name}".`);
      }
      const compressed = buf.subarray(compStart, compEnd);
      const uncompressed = decompressBlock(compressed, chunk.codec);
      if (uncompressed.length !== header.uncompressedPageSize) {
        throw new Error(`Parquet uncompressed page size mismatch for column "${chunk.name}".`);
      }
      const count = header.numValues;
      rgRows = Math.max(rgRows, count);

      let defLevels: number[];
      let valuesOffset = 0;
      if (!colSchema || colSchema.nullable) {
        const decodedDef = decodeDefinitionLevels(uncompressed, 0, count);
        defLevels = decodedDef.levels;
        valuesOffset = decodedDef.nextOffset;
      } else {
        defLevels = new Array(count).fill(1);
      }

      const nonNullCount = defLevels.reduce((sum, v) => sum + (v === 1 ? 1 : 0), 0);
      const nonNulls = decodePlainValues(chunk.physicalType, uncompressed, valuesOffset, nonNullCount);

      const full: Array<string | number | bigint | boolean | null> = [];
      let ptr = 0;
      for (let i = 0; i < count; i++) {
        if (defLevels[i] === 1) {
          full.push(nonNulls[ptr++] ?? null);
        } else {
          full.push(null);
        }
      }
      colValues.set(chunk.name, full);
    }

    for (let rIdx = 0; rIdx < rgRows; rIdx++) {
      const row: Record<string, string | number | bigint | boolean | null> = {};
      for (const s of schema) {
        row[s.name] = colValues.get(s.name)?.[rIdx] ?? null;
      }
      rows.push(row);
    }
  }

  return {
    metadata: {
      version,
      numRows,
      codec: detectedCodec,
      schema,
      keyValueMetadata,
      createdBy,
    },
    rows,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
  };
}
