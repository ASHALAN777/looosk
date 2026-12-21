import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createBackgroundJobProcessor } from '../../src/lib/jobQueue';
import { parseRedisUrl } from '../../src/lib/redisConfig';
import { createRedisPool, RedisSocketLike } from '../../src/lib/redisPool';

class InMemoryRedisSocket extends EventEmitter implements RedisSocketLike {
  destroyed = false;

  constructor(private readonly responder: (payload: string) => string | null) {
    super();
    queueMicrotask(() => {
      if (!this.destroyed) {
        this.emit('connect');
        this.emit('secureConnect');
      }
    });
  }

  setTimeout(_timeout: number): void {
    // no-op
  }

  write(data: string | Uint8Array): boolean {
    const str = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    const reply = this.responder(str);
    if (reply) {
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit('data', Buffer.from(reply, 'utf8'));
        }
      });
    }
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

function parseRespArrays(payload: string): string[][] {
  const lines = payload.split('\r\n');
  const commands: string[][] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('*')) {
      const argc = Number(line.slice(1));
      const args: string[] = [];
      i++;
      for (let a = 0; a < argc && i + 1 < lines.length; a++) {
        i++; // skip $<len>
        args.push(lines[i] ?? '');
        i++;
      }
      if (args.length > 0) commands.push(args);
    } else {
      i++;
    }
  }
  return commands;
}

function createFakeRedisResponder() {
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const seenCommands: string[] = [];

  const responder = (payload: string): string => {
    const cmds = parseRespArrays(payload);
    let out = '';
    for (const args of cmds) {
      const op = (args[0] || '').toUpperCase();
      seenCommands.push(op);
      if (op === 'AUTH' || op === 'SELECT' || op === 'EXPIRE' || op === 'LTRIM') {
        out += op === 'EXPIRE' ? ':1\r\n' : '+OK\r\n';
      } else if (op === 'PING') {
        out += '+PONG\r\n';
      } else if (op === 'SET') {
        kv.set(args[1], args[2] ?? '');
        out += '+OK\r\n';
      } else if (op === 'GET') {
        const val = kv.get(args[1]);
        if (val === undefined) {
          out += '$-1\r\n';
        } else {
          out += `$${Buffer.byteLength(val, 'utf8')}\r\n${val}\r\n`;
        }
      } else if (op === 'MGET') {
        const keys = args.slice(1);
        out += `*${keys.length}\r\n`;
        for (const k of keys) {
          const val = kv.get(k);
          if (val === undefined) {
            out += '$-1\r\n';
          } else {
            out += `$${Buffer.byteLength(val, 'utf8')}\r\n${val}\r\n`;
          }
        }
      } else if (op === 'LPUSH') {
        const list = lists.get(args[1]) || [];
        list.unshift(args[2] ?? '');
        lists.set(args[1], list);
        out += `:${list.length}\r\n`;
      } else if (op === 'RPUSH') {
        const list = lists.get(args[1]) || [];
        list.push(args[2] ?? '');
        lists.set(args[1], list);
        out += `:${list.length}\r\n`;
      } else if (op === 'LPOP') {
        const list = lists.get(args[1]) || [];
        const popped = list.shift();
        lists.set(args[1], list);
        if (popped === undefined) {
          out += '$-1\r\n';
        } else {
          out += `$${Buffer.byteLength(popped, 'utf8')}\r\n${popped}\r\n`;
        }
      } else if (op === 'LRANGE') {
        const list = lists.get(args[1]) || [];
        const start = Number(args[2] || 0);
        const stop = Number(args[3] || -1);
        const slice = stop < 0 ? list.slice(start) : list.slice(start, stop + 1);
        out += `*${slice.length}\r\n`;
        for (const item of slice) {
          out += `$${Buffer.byteLength(item, 'utf8')}\r\n${item}\r\n`;
        }
      } else {
        out += '+OK\r\n';
      }
    }
    return out;
  };

  return { kv, lists, seenCommands, responder };
}

async function waitForCompletion(
  getFn: () => Promise<{ status: string } | null>,
  timeoutMs = 3000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await getFn();
    if (
      job &&
      (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
    ) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for background job completion');
}

describe('BackgroundJobProcessor (Redis Queue + Async Workers)', () => {
  it('enqueues and persists bulk contact CSV jobs to pooled Redis and yields across chunks', async () => {
    const fakeRedis = createFakeRedisResponder();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 2 }),
      socketFactory: () => new InMemoryRedisSocket(fakeRedis.responder),
    });

    const processor = createBackgroundJobProcessor({
      redisPool: pool,
      maxConcurrentWorkers: 2,
    });

    expect(processor.getQueueBackend()).toBe('redis');

    const rows = Array.from({ length: 115 }, (_, i) => [
      `Contact ${i + 1}`,
      i === 0 ? 'existing@acme.io' : `lead${i + 1}@example.com`,
      `555-010-${String(i).padStart(4, '0')}`,
      `Company ${i % 5}`,
    ]);

    const initial = await processor.enqueue({
      workspaceId: 'ws_redis_1',
      type: 'bulk_csv_contacts_import',
      payload: {
        headers: ['Full Name', 'Email', 'Phone', 'Company'],
        rows,
        mappings: ['fullName', 'email', 'phone', 'companyName'],
        existingEmails: ['existing@acme.io'],
        existingCompanyNames: ['Company 0'],
        skipExistingDuplicates: true,
        autoCreateCompanies: true,
      },
    });

    expect(initial.id).toMatch(/^job_/);
    expect(initial.progress.total).toBe(115);

    const finished = await waitForCompletion(() => processor.getJob('ws_redis_1', initial.id));
    const job = await processor.getJob('ws_redis_1', initial.id);

    expect(finished.status).toBe('completed');
    expect(job?.progress.processed).toBe(115);
    expect(job?.progress.succeeded).toBe(114);
    expect(job?.progress.skipped).toBe(1);
    expect(job?.result?.kind).toBe('bulk_csv_contacts_import');
    if (job?.result?.kind === 'bulk_csv_contacts_import') {
      expect(job.result.importedContacts).toHaveLength(114);
      // Company 0 already existed, so Company 1..4 should be auto-created
      expect(job.result.autoCompanies.sort()).toEqual([
        'Company 1',
        'Company 2',
        'Company 3',
        'Company 4',
      ]);
    }

    // Verify Redis list & state commands ran and persisted JSON state
    expect(fakeRedis.seenCommands).toContain('SET');
    expect(fakeRedis.seenCommands).toContain('LPUSH');
    expect(fakeRedis.seenCommands).toContain('RPUSH');
    expect(fakeRedis.seenCommands).toContain('LREM');
    expect(fakeRedis.kv.has(`kestrel:job:${initial.id}`)).toBe(true);

    // Verify a fresh processor reading the same Redis pool can inspect historical jobs via MGET
    const readerProcessor = createBackgroundJobProcessor({ redisPool: pool });
    const history = await readerProcessor.listJobs('ws_redis_1', 10);
    expect(history.some((h) => h.id === initial.id && h.status === 'completed')).toBe(true);
    expect(fakeRedis.seenCommands).toContain('MGET');

    // Corrupt Redis JSON entry must be safely ignored without throwing
    fakeRedis.kv.set(`kestrel:job:job_corrupt_1`, '{not valid json');
    fakeRedis.lists.set('kestrel:jobs:ws:ws_corrupt', ['job_corrupt_1']);
    expect(await readerProcessor.getJob('ws_corrupt', 'job_corrupt_1')).toBeNull();
    expect(await readerProcessor.listJobs('ws_corrupt', 10)).toEqual([]);

    await processor.drain();
    await readerProcessor.drain();
    await pool.drain();
  });

  it('marks jobs failed when CSV schema contains unmapped headers', async () => {
    const processor = createBackgroundJobProcessor();
    expect(processor.getQueueBackend()).toBe('memory');

    const enqueued = await processor.enqueue({
      workspaceId: 'ws_fail',
      type: 'bulk_csv_companies_import',
      payload: {
        headers: ['Company Name', 'UnknownCol'],
        rows: [['Acme Corp', 'foo']],
        mappings: ['name', 'unmapped'],
      },
    });

    await waitForCompletion(() => processor.getJob('ws_fail', enqueued.id));
    const failedJob = await processor.getJob('ws_fail', enqueued.id);
    expect(failedJob?.status).toBe('failed');
    expect(failedJob?.error).toContain('UnknownCol');
    await processor.drain();
  });

  it('processes outreach_campaign_batch asynchronously with token rendering and address filtering', async () => {
    const processor = createBackgroundJobProcessor();
    const queued = await processor.enqueue({
      workspaceId: 'ws_outreach',
      type: 'outreach_campaign_batch',
      payload: {
        campaignId: 'camp_1',
        campaignName: 'Q4 Demo Follow-Up',
        channel: 'WhatsApp',
        subjectTemplate: 'Hello {{first_name}}',
        bodyTemplate: 'Hi {{first_name}} from {{company_name}}, ready for a quick demo?',
        recipients: [
          {
            contactId: 'c1',
            firstName: 'Maya',
            lastName: 'Lin',
            email: 'maya@harbor.io',
            phone: '+1 206 555 0144',
            companyName: 'Harbor Roasters',
          },
          {
            contactId: 'c2',
            firstName: 'NoPhone',
            lastName: 'User',
            email: 'nophone@example.com',
            phone: '',
            companyName: 'Test Co',
          },
        ],
      },
    });

    await waitForCompletion(() => processor.getJob('ws_outreach', queued.id));
    const done = await processor.getJob('ws_outreach', queued.id);
    expect(done?.status).toBe('completed');
    expect(done?.progress.succeeded).toBe(1);
    expect(done?.progress.skipped).toBe(1);
    if (done?.result?.kind === 'outreach_campaign_batch') {
      const rendered = done.result.deliveries.filter((d) => d.status !== 'skipped');
      const skipped = done.result.deliveries.filter((d) => d.status === 'skipped');
      expect(rendered).toHaveLength(1);
      expect(skipped).toHaveLength(1);
      expect(rendered[0].body).toBe(
        'Hi Maya from Harbor Roasters, ready for a quick demo?'
      );
    }
    await processor.drain();
  });

  it('supports cancelling queued jobs cleanly and enforces workspace active limits', async () => {
    const processor = createBackgroundJobProcessor({ maxConcurrentWorkers: 1 });
    const createdIds: string[] = [];

    for (let i = 0; i < 20; i++) {
      const job = await processor.enqueue({
        workspaceId: 'ws_cap',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_cap',
          campaignName: 'Limit Check',
          channel: 'Email',
          subjectTemplate: 'Hi {{first_name}}',
          bodyTemplate: 'Body',
          recipients: Array.from({ length: 60 }, (_, idx) => ({
            contactId: `c_${idx}`,
            firstName: 'Test',
            lastName: String(idx),
            email: `t${idx}@example.com`,
          })),
        },
      });
      createdIds.push(job.id);
    }

    await expect(
      processor.enqueue({
        workspaceId: 'ws_cap',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_cap',
          campaignName: 'Over Limit',
          channel: 'Email',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: [
            {
              contactId: 'c_extra',
              firstName: 'Extra',
              lastName: 'User',
              email: 'extra@example.com',
            },
          ],
        },
      })
    ).rejects.toThrow(/queue limit/i);

    const lastId = createdIds[createdIds.length - 1];
    const cancelled = await processor.cancelJob('ws_cap', lastId);
    expect(cancelled?.status).toBe('cancelled');
    await processor.drain();
  });

  it('rejects malformed payloads, oversized batches, invalid channels, and enqueues after drain', async () => {
    const processor = createBackgroundJobProcessor();

    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'bulk_csv_contacts_import',
        payload: { headers: [], rows: [['a']], mappings: [] },
      })
    ).rejects.toThrow(/Invalid bulk contact CSV/);

    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['Email'],
          rows: [null as unknown as string[]],
          mappings: ['email'],
        },
      })
    ).rejects.toThrow(/array of strings/i);

    const overRowCap = Array.from({ length: 2001 }, (_, i) => [`user${i}@example.com`]);
    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'bulk_csv_contacts_import',
        payload: { headers: ['Email'], rows: overRowCap, mappings: ['email'] },
      })
    ).rejects.toThrow(/2000 rows/);

    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'Bad Channel',
          channel: 'Fax' as unknown as 'Email',
          subjectTemplate: 'Sub',
          bodyTemplate: 'Body',
          recipients: [{ contactId: '1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
    ).rejects.toThrow(/Invalid outreach batch payload/);

    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'Empty Body',
          channel: 'Email',
          subjectTemplate: 'Sub',
          bodyTemplate: '   ',
          recipients: [{ contactId: '1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
    ).rejects.toThrow(/Invalid outreach batch payload/);

    await processor.drain();
    await expect(
      processor.enqueue({
        workspaceId: 'ws_edge',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'After Drain',
          channel: 'Email',
          subjectTemplate: 'Sub',
          bodyTemplate: 'Hi',
          recipients: [{ contactId: '1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
    ).rejects.toThrow(/shutting down/i);
  });
});
