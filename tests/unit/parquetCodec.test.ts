import { describe, expect, it } from 'vitest';
import {
  hasNativeZstd,
  isParquetBuffer,
  PARQUET_MAGIC,
  readParquetTable,
  resolveDefaultParquetCodec,
  writeParquetTable,
  type ParquetCodecName,
  type ParquetColumnSchema,
} from '../../src/lib/parquetCodec.ts';

describe('Apache Parquet v2 Codec (zero-dependency pure TS)', () => {
  const schema: ParquetColumnSchema[] = [
    { name: 'record_id', type: 'UTF8', nullable: false },
    { name: 'revision', type: 'INT64', nullable: false },
    { name: 'amount', type: 'DOUBLE', nullable: true },
    { name: 'is_deleted', type: 'BOOLEAN', nullable: false },
    { name: 'notes', type: 'UTF8', nullable: true },
    { name: 'data_json', type: 'UTF8', nullable: false },
  ];

  const sampleRows = [
    {
      record_id: 'cnt_001',
      revision: 1,
      amount: 12500.75,
      is_deleted: false,
      notes: 'VIP prospect — 東京 🚀',
      data_json: JSON.stringify({ id: 'cnt_001', name: 'Aiko Tanaka', tags: ['vip', 'enterprise'] }),
    },
    {
      record_id: 'cnt_002',
      revision: 4,
      amount: null,
      is_deleted: true,
      notes: null,
      data_json: JSON.stringify({ id: 'cnt_002', name: 'Marco Rossi', tags: [] }),
    },
    {
      record_id: 'cnt_003',
      revision: 2,
      amount: 0,
      is_deleted: false,
      notes: '',
      data_json: JSON.stringify({ id: 'cnt_003', name: 'Sara Okafor' }),
    },
  ];

  it('detects native ZSTD support in Node 22+ and selects ZSTD as default codec', () => {
    expect(hasNativeZstd()).toBe(true);
    expect(resolveDefaultParquetCodec()).toBe('ZSTD');
  });

  it.each<ParquetCodecName>(['ZSTD', 'GZIP', 'UNCOMPRESSED'])(
    'round-trips schema, rows, nulls, unicode, and keyValueMetadata using %s codec',
    (codec) => {
      const written = writeParquetTable({
        schema,
        rows: sampleRows,
        codec,
        keyValueMetadata: {
          veylo_workspace_id: 'ws_test_1',
          veylo_collection: 'contacts',
          veylo_schema_version: '1',
        },
      });

      expect(isParquetBuffer(written.bytes)).toBe(true);
      expect(written.bytes.subarray(0, 4).equals(PARQUET_MAGIC)).toBe(true);
      expect(written.bytes.subarray(written.bytes.length - 4).equals(PARQUET_MAGIC)).toBe(true);
      expect(written.codec).toBe(codec);
      expect(written.numRows).toBe(3);
      expect(written.sizeBytes).toBe(written.bytes.byteLength);

      const decoded = readParquetTable(written.bytes);
      expect(decoded.metadata.version).toBe(2);
      expect(decoded.metadata.codec).toBe(codec);
      expect(decoded.metadata.numRows).toBe(3);
      expect(decoded.metadata.schema).toEqual(schema);
      expect(decoded.metadata.keyValueMetadata).toEqual({
        veylo_workspace_id: 'ws_test_1',
        veylo_collection: 'contacts',
        veylo_schema_version: '1',
      });
      expect(decoded.sha256).toBe(written.sha256);

      expect(decoded.rows).toHaveLength(3);
      expect(decoded.rows[0]).toEqual({
        record_id: 'cnt_001',
        revision: 1,
        amount: 12500.75,
        is_deleted: false,
        notes: 'VIP prospect — 東京 🚀',
        data_json: sampleRows[0]!.data_json,
      });
      expect(decoded.rows[1]).toEqual({
        record_id: 'cnt_002',
        revision: 4,
        amount: null,
        is_deleted: true,
        notes: null,
        data_json: sampleRows[1]!.data_json,
      });
      expect(decoded.rows[2]).toEqual({
        record_id: 'cnt_003',
        revision: 2,
        amount: 0,
        is_deleted: false,
        notes: '',
        data_json: sampleRows[2]!.data_json,
      });
    }
  );

  it('handles empty tables (0 rows) cleanly', () => {
    const written = writeParquetTable({
      schema,
      rows: [],
      codec: 'ZSTD',
    });
    expect(isParquetBuffer(written.bytes)).toBe(true);
    const decoded = readParquetTable(written.bytes);
    expect(decoded.metadata.numRows).toBe(0);
    expect(decoded.rows).toEqual([]);
  });

  it('rejects null values in non-nullable columns', () => {
    expect(() =>
      writeParquetTable({
        schema,
        rows: [
          {
            record_id: null,
            revision: 1,
            amount: 10,
            is_deleted: false,
            notes: null,
            data_json: '{}',
          },
        ],
      })
    ).toThrow(/Non-nullable Parquet column "record_id"/);
  });

  it('rejects corrupted buffers and invalid PAR1 magic bytes', () => {
    expect(isParquetBuffer(Buffer.from('not-parquet'))).toBe(false);
    expect(() => readParquetTable(Buffer.from('not-a-valid-parquet-buffer'))).toThrow(
      /missing PAR1 magic/
    );

    const valid = writeParquetTable({ schema, rows: sampleRows, codec: 'ZSTD' }).bytes;
    const tampered = Buffer.from(valid);
    // Flip a byte inside the compressed data page
    tampered[20] = (tampered[20]! ^ 0xff) & 0xff;
    expect(() => readParquetTable(tampered)).toThrow();
  });

  it('handles larger batches with multiple RLE runs and booleans', () => {
    const manyRows = Array.from({ length: 120 }, (_, i) => ({
      record_id: `rec_${String(i).padStart(4, '0')}`,
      revision: i + 1,
      amount: i % 3 === 0 ? null : i * 1.5,
      is_deleted: i % 5 === 0,
      notes: i % 2 === 0 ? `Note ${i}` : null,
      data_json: JSON.stringify({ index: i, label: 'repeated-payload-for-zstd-compression' }),
    }));
    const zstd = writeParquetTable({ schema, rows: manyRows, codec: 'ZSTD' });
    const raw = writeParquetTable({ schema, rows: manyRows, codec: 'UNCOMPRESSED' });
    expect(zstd.sizeBytes).toBeLessThan(raw.sizeBytes);

    const decoded = readParquetTable(zstd.bytes);
    expect(decoded.rows).toHaveLength(120);
    expect(decoded.rows[0]?.record_id).toBe('rec_0000');
    expect(decoded.rows[119]?.amount).toBe(119 * 1.5);
    expect(decoded.rows[117]?.amount).toBeNull();
    expect(decoded.rows[15]?.is_deleted).toBe(true);
    expect(decoded.rows[16]?.is_deleted).toBe(false);
  });

  it('preserves full signed INT64 precision beyond JS safe integers using bigint', () => {
    const int64Schema: ParquetColumnSchema[] = [
      { name: 'id', type: 'UTF8', nullable: false },
      { name: 'big_val', type: 'INT64', nullable: true },
    ];
    const rows = [
      { id: 'safe_pos', big_val: Number.MAX_SAFE_INTEGER },
      { id: 'unsafe_pos', big_val: 9007199254740993n },
      { id: 'int64_max', big_val: 9223372036854775807n },
      { id: 'int64_min', big_val: -9223372036854775808n },
      { id: 'unsafe_neg', big_val: -9007199254740993n },
      { id: 'null_val', big_val: null },
    ];
    const written = writeParquetTable({ schema: int64Schema, rows, codec: 'ZSTD' });
    const decoded = readParquetTable(written.bytes);
    expect(decoded.rows[0]?.big_val).toBe(Number.MAX_SAFE_INTEGER);
    expect(decoded.rows[1]?.big_val).toBe(9007199254740993n);
    expect(decoded.rows[2]?.big_val).toBe(9223372036854775807n);
    expect(decoded.rows[3]?.big_val).toBe(-9223372036854775808n);
    expect(decoded.rows[4]?.big_val).toBe(-9007199254740993n);
    expect(decoded.rows[5]?.big_val).toBeNull();
  });

  it('rejects out-of-range INT64 values and non-integer numbers', () => {
    const int64Schema: ParquetColumnSchema[] = [{ name: 'n', type: 'INT64', nullable: false }];
    expect(() =>
      writeParquetTable({ schema: int64Schema, rows: [{ n: 9223372036854775808n }] })
    ).toThrow(/INT64/);
    expect(() =>
      writeParquetTable({ schema: int64Schema, rows: [{ n: -9223372036854775809n }] })
    ).toThrow(/INT64/);
    expect(() =>
      writeParquetTable({ schema: int64Schema, rows: [{ n: 3.14 }] })
    ).toThrow(/INT64|integer/i);
  });

  it('rejects duplicate or empty column names in schema', () => {
    expect(() =>
      writeParquetTable({
        schema: [
          { name: 'id', type: 'UTF8', nullable: false },
          { name: 'id', type: 'INT64', nullable: false },
        ],
        rows: [],
      })
    ).toThrow(/Duplicate|column/i);
    expect(() =>
      writeParquetTable({
        schema: [{ name: '  ', type: 'UTF8', nullable: false }],
        rows: [],
      })
    ).toThrow(/empty|column/i);
  });

  it('reads v1 Parquet snapshot cleanly alongside v2 snapshot with added optional column', () => {
    const v1Schema: ParquetColumnSchema[] = [
      { name: 'record_id', type: 'UTF8', nullable: false },
      { name: 'name', type: 'UTF8', nullable: false },
    ];
    const v2Schema: ParquetColumnSchema[] = [
      ...v1Schema,
      { name: 'segment', type: 'UTF8', nullable: true },
    ];
    const v1Buf = writeParquetTable({
      schema: v1Schema,
      rows: [{ record_id: 'c_1', name: 'Legacy Row' }],
      codec: 'GZIP',
    }).bytes;
    const v2Buf = writeParquetTable({
      schema: v2Schema,
      rows: [{ record_id: 'c_2', name: 'New Row', segment: 'enterprise' }],
      codec: 'ZSTD',
    }).bytes;

    const v1 = readParquetTable(v1Buf);
    const v2 = readParquetTable(v2Buf);
    expect(v1.rows[0]).toEqual({ record_id: 'c_1', name: 'Legacy Row' });
    expect(v1.rows[0]?.segment).toBeUndefined();
    expect(v2.rows[0]).toEqual({ record_id: 'c_2', name: 'New Row', segment: 'enterprise' });
  });
});
