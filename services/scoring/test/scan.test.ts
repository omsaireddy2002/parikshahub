import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ingestSheet } from '../src/ingest';
import { batchStatus, createBatch, uploadSheet } from '../src/scan';
import { prisma, queues, resetScoring, seedRoster, sheetFor, storage } from './helpers';

/** Sheet intake (Scenario 7, invariant 4): idempotent batches, resumable uploads, no silent replacement. */
describe('scanned sheet intake', () => {
  beforeAll(() => storage.ensureBucket());
  beforeEach(resetScoring);
  afterAll(() => prisma.$disconnect());

  const deps = { storage, queues };
  const manifest = (sheets: { sheetId: string; contentHash: string }[]) => sheets.map((s) => ({ sheetId: s.sheetId, contentHash: s.contentHash }));

  it('creating the same batch twice (also concurrently) is a no-op; a different manifest under the same id is refused', async () => {
    const { entries } = await seedRoster(10);
    const sheets = entries.map((e) => sheetFor(e));
    const results = await Promise.all([1, 2, 3].map(() => createBatch(prisma, 'HUB-A', 'B1', manifest(sheets))));
    expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'exists')).toHaveLength(2);
    expect(await prisma.manifestItem.count()).toBe(10);
    expect((await createBatch(prisma, 'HUB-A', 'B1', manifest(sheets.slice(0, 5)))).kind).toBe('conflict');
  });

  it('a broken upload resumes from the batch status: only the missing sheets are sent, each stored once', async () => {
    const { entries } = await seedRoster(20);
    const sheets = entries.map((e) => sheetFor(e));
    await createBatch(prisma, 'HUB-A', 'B1', manifest(sheets));
    for (const s of sheets.slice(0, 8)) expect((await uploadSheet(prisma, deps, 'HUB-A', 'B1', s.sheetId, s.body)).kind).toBe('stored');
    // ... the connection breaks here ...
    const status = await batchStatus(prisma, 'HUB-A', 'B1');
    expect(status).toMatchObject({ total: 20, received: 8 });
    expect(status!.missing).toEqual(sheets.slice(8).map((s) => s.sheetId).sort());

    for (const id of status!.missing) {
      const s = sheets.find((x) => x.sheetId === id)!;
      expect((await uploadSheet(prisma, deps, 'HUB-A', 'B1', id, s.body)).kind).toBe('stored');
    }
    expect((await batchStatus(prisma, 'HUB-A', 'B1'))!.missing).toEqual([]);
    expect(await prisma.sheet.count()).toBe(20);
    expect(await queues.ingest.count()).toBe(20); // one ingestion job per sheet
  });

  it('the same sheets uploaded twice at once, and again from another hub, are stored once', async () => {
    const { entries } = await seedRoster(10);
    const sheets = entries.map((e) => sheetFor(e));
    await createBatch(prisma, 'HUB-B', 'B1', manifest(sheets));
    await createBatch(prisma, 'HUB-C', 'X9', manifest(sheets)); // a different hub re-sends the same sheets
    const results = await Promise.all(
      sheets.flatMap((s) => [
        uploadSheet(prisma, deps, 'HUB-B', 'B1', s.sheetId, s.body),
        uploadSheet(prisma, deps, 'HUB-B', 'B1', s.sheetId, s.body),
        uploadSheet(prisma, deps, 'HUB-C', 'X9', s.sheetId, s.body),
      ]),
    );
    expect(results.filter((r) => r.kind === 'stored')).toHaveLength(10);
    expect(results.filter((r) => r.kind === 'duplicate')).toHaveLength(20);
    expect(await prisma.sheet.count()).toBe(10);
  });

  it('the same sheet id with DIFFERENT content is flagged for review and never replaces the stored sheet', async () => {
    const { entries } = await seedRoster(1);
    const original = sheetFor(entries[0]);
    const altered = sheetFor(entries[0], { altered: true });
    expect(altered.contentHash).not.toBe(original.contentHash);
    await createBatch(prisma, 'HUB-A', 'B1', manifest([original]));
    await createBatch(prisma, 'HUB-B', 'B2', manifest([altered]));
    await uploadSheet(prisma, deps, 'HUB-A', 'B1', original.sheetId, original.body);

    expect((await batchStatus(prisma, 'HUB-B', 'B2'))!.missing).toEqual([altered.sheetId]); // not received yet: the hub must send it
    const r = await uploadSheet(prisma, deps, 'HUB-B', 'B2', altered.sheetId, altered.body);
    expect(r).toMatchObject({ kind: 'conflict', storedHash: original.contentHash });

    const stored = await prisma.sheet.findUniqueOrThrow({ where: { sheetId: original.sheetId } });
    expect(stored.contentHash).toBe(original.contentHash);
    const conflict = await prisma.sheetConflict.findFirstOrThrow();
    expect(conflict).toMatchObject({ sheetId: original.sheetId, newHash: altered.contentHash });
    expect(await storage.exists(conflict.newImageKey)).toBe(true); // the second image is kept too, for the reviewer
    expect((await batchStatus(prisma, 'HUB-B', 'B2'))!.conflicts).toEqual([altered.sheetId]);
  });

  it('rejects bytes that do not match the manifest hash (damaged in transit)', async () => {
    const { entries } = await seedRoster(1);
    const s = sheetFor(entries[0]);
    await createBatch(prisma, 'HUB-A', 'B1', manifest([s]));
    const damaged = { ...s.body, imageBase64: Buffer.from(s.image.subarray(0, 50)).toString('base64') };
    expect((await uploadSheet(prisma, deps, 'HUB-A', 'B1', s.sheetId, damaged)).kind).toBe('hash_mismatch');
    expect(await prisma.sheet.count()).toBe(0);
  });

  it('ingestion: readable -> SCORABLE, unreadable -> REVIEW, corrupt image -> CORRUPT without retry', async () => {
    const { entries } = await seedRoster(3);
    const good = sheetFor(entries[0]);
    const unreadable = sheetFor(entries[1], { unreadableRate: 1 });
    const corrupt = sheetFor(entries[2], { corrupt: true });
    await createBatch(prisma, 'HUB-A', 'B1', manifest([good, unreadable, corrupt]));
    for (const s of [good, unreadable, corrupt]) await uploadSheet(prisma, deps, 'HUB-A', 'B1', s.sheetId, s.body);

    expect(await ingestSheet(prisma, deps, good.sheetId)).toBe('scorable'); // no key yet: SCORABLE, unscored
    expect(await ingestSheet(prisma, deps, unreadable.sheetId)).toBe('review');
    await expect(ingestSheet(prisma, deps, corrupt.sheetId)).rejects.toThrow(/corrupt/);
    const status = Object.fromEntries((await prisma.sheet.findMany()).map((s) => [s.sheetId, s.status]));
    expect(status).toEqual({ [good.sheetId]: 'SCORABLE', [unreadable.sheetId]: 'REVIEW', [corrupt.sheetId]: 'CORRUPT' });
    expect(await ingestSheet(prisma, deps, good.sheetId)).toBe('skipped'); // repeat: nothing happens
    expect(await prisma.score.count()).toBe(0);
  });
});
