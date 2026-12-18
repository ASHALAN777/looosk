import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EncryptedTtlSpool, SpoolError } from '../../src/lib/encryptedTtlSpool';

const tempDirs: string[] = [];

function listFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('EncryptedTtlSpool AI Input & Result Lifecycle', () => {
  it('supports repeatable worker reads of ai_job_input across retries and deletes cleanly on terminal state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veylo-spool-test-'));
    tempDirs.push(dir);
    const spool = new EncryptedTtlSpool({
      spoolDir: dir,
      encryptionKeySecret: 'test-spool-key-secret-32-bytes-ok!',
      persistToDisk: true,
    });

    const staged = await spool.stageAiJobInput({
      jobId: 'job_100',
      reservationId: 'res_100',
      workspaceId: 'ws_1',
      ownerUid: 'u_1',
      taskType: 'chat',
      body: { messages: [{ role: 'user', content: 'Confidential CRM prompt' }] },
      stagedAt: new Date().toISOString(),
    });

    // Disk encryption check: raw encrypted file must NOT contain plaintext prompt
    const files = listFilesRecursive(dir).filter((f) => f.endsWith('.enc.json'));
    expect(files.length).toBeGreaterThanOrEqual(1);
    const rawDisk = fs.readFileSync(files[0], 'utf8');
    expect(rawDisk).not.toContain('Confidential CRM prompt');

    // Cross-process read-through from fresh spool instance pointing at same dir
    const workerSpool = new EncryptedTtlSpool({
      spoolDir: dir,
      encryptionKeySecret: 'test-spool-key-secret-32-bytes-ok!',
      persistToDisk: true,
    });
    const read1 = await workerSpool.readAiJobInput('ws_1', staged.id, { workerAuthorized: true });
    const read2 = await workerSpool.readAiJobInput('ws_1', staged.id, { workerAuthorized: true });
    expect(read1.payload.body.messages).toEqual(read2.payload.body.messages);

    // Non-worker caller or wrong workspace cannot read
    await expect(
      workerSpool.readAiJobInput('ws_1', staged.id, { workerAuthorized: false })
    ).rejects.toThrow(SpoolError);
    await expect(
      workerSpool.readAiJobInput('ws_other', staged.id, { workerAuthorized: true })
    ).rejects.toMatchObject({ status: 404 });

    // Terminal cleanup removes entry
    await workerSpool.deleteAiJobInput('ws_1', staged.id);
    await expect(
      workerSpool.readAiJobInput('ws_1', staged.id, { workerAuthorized: true })
    ).rejects.toMatchObject({ status: 404 });
  });

  it('retains ai_job_result until explicit authenticated owner ack (repeatable retrieval on refresh)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veylo-spool-res-'));
    tempDirs.push(dir);
    const spool = new EncryptedTtlSpool({
      spoolDir: dir,
      encryptionKeySecret: 'test-spool-key-secret-32-bytes-ok!',
      persistToDisk: true,
    });

    const staged = await spool.stageAiJobResult({
      jobId: 'job_200',
      reservationId: 'res_200',
      workspaceId: 'ws_1',
      ownerUid: 'u_owner',
      taskType: 'morning_briefing',
      result: { briefing: 'Follow up with Acme today.' },
      persistedAt: new Date().toISOString(),
    });

    // Multiple reads succeed before ack
    const first = await spool.readAiJobResult('ws_1', staged.id, 'u_owner');
    const second = await spool.readAiJobResult('ws_1', staged.id, 'u_owner');
    expect(first.payload.result).toEqual({ briefing: 'Follow up with Acme today.' });
    expect(second.payload.result).toEqual({ briefing: 'Follow up with Acme today.' });

    // Wrong owner cannot read or ack
    await expect(spool.readAiJobResult('ws_1', staged.id, 'u_other')).rejects.toMatchObject({
      status: 403,
    });
    await expect(spool.ackAndDeleteAiJobResult('ws_1', staged.id, 'u_other')).rejects.toMatchObject(
      { status: 403 }
    );

    // Owner ack removes entry
    const acked = await spool.ackAndDeleteAiJobResult('ws_1', staged.id, 'u_owner');
    expect(acked.deleted).toBe(true);
    await expect(spool.readAiJobResult('ws_1', staged.id, 'u_owner')).rejects.toMatchObject({
      status: 404,
    });
  });
});
