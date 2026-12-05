import express, { type Express } from 'express';
import type Redis from 'ioredis';
import { allow, ownApplicantOnly, requireInternalToken, userOf } from '@pariksha/shared';
import type { Db } from '../db';
import type { AdmitCardConfig } from './config';
import { changePhoto, PhotoRejected } from './issue';
import { batchProgress, estimatePosition, latestBatchId } from './progress';
import { verifyUrl } from './qr';
import type { CardQueues } from './queues';
import { readStatus, rebuildStatusCache, type StatusCache } from './status-cache';
import type { Storage } from './storage';
import { verifyCard } from './verify';

export interface AdmitCardDeps {
  storage: Storage;
  cache: StatusCache;
  queues: CardQueues;
  config: AdmitCardConfig;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerAdmitCardRoutes(app: Express, db: Db, redis: Redis, deps: AdmitCardDeps): void {
  /**
   * "Where is my admit card?" Served from the Redis read model (falls back to
   * Postgres on a miss). GENERATED -> a short-lived presigned download link
   * straight to object storage; the API never streams the PDF.
   */
  app.get('/applications/:id/admit-card', allow('CANDIDATE', 'HELPDESK', 'CONTROLLER'), ownApplicantOnly('id'), async (req, res) => {
    if (!UUID.test(req.params.id)) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const { rec, source } = await readStatus(db, deps.cache, req.params.id);
    res.setHeader('x-read-source', source);
    if (!rec) {
      res.status(404).json({ status: 'NOT_ISSUED' });
      return;
    }
    if (rec.status === 'GENERATED' && rec.objectKey) {
      // The PDF carries the candidate's photo: the helpdesk sees that it is ready, not the card itself.
      if (userOf(req)?.role === 'HELPDESK') return void res.json({ status: 'GENERATED', cardId: rec.cardId, version: rec.version });
      res.json({
        status: 'GENERATED',
        cardId: rec.cardId,
        version: rec.version,
        downloadUrl: await deps.storage.cardDownloadUrl(rec.objectKey),
        downloadUrlExpiresInSeconds: deps.config.downloadUrlTtlSeconds,
      });
      return;
    }
    if (rec.status === 'PENDING') {
      let position: { cardsAhead: number; etaSeconds: number | null } | null = null;
      if (rec.batchId !== null && rec.chunkNo !== null) {
        const p = await batchProgress(db, redis, rec.batchId);
        if (p) position = estimatePosition(rec.chunkNo, p);
      }
      res.json({
        status: 'PENDING',
        cardId: rec.cardId,
        version: rec.version,
        priority: rec.batchId === null ? 'URGENT' : 'BULK',
        cardsAhead: rec.batchId === null ? 0 : (position?.cardsAhead ?? null),
        etaSeconds: position?.etaSeconds ?? null,
      });
      return;
    }
    res.json({ status: rec.status, cardId: rec.cardId, version: rec.version, reason: rec.endReason });
  });

  /** Replace the applicant's photo (raw PNG/JPEG body). Supersedes the current card; v+1 jumps the queue. */
  app.put('/applications/:id/photo', allow('CANDIDATE'), ownApplicantOnly('id'), express.raw({ type: ['image/png', 'image/jpeg'], limit: '2mb' }), async (req, res) => {
    if (!UUID.test(req.params.id)) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(415).json({ error: 'send the photo as the raw body with Content-Type image/png or image/jpeg' });
      return;
    }
    try {
      const out = await changePhoto(db, deps, req.params.id, req.body);
      if (!out) {
        res.status(404).json({ error: 'application not found' });
        return;
      }
      res.json({
        photoKey: out.photoKey,
        unchanged: out.unchanged,
        newCard: out.newCard ? { cardId: out.newCard.id, version: out.newCard.version, status: out.newCard.status } : null,
      });
    } catch (err) {
      if (err instanceof PhotoRejected) {
        res.status(415).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  /** Public QR verification. */
  app.get('/verify', async (req, res) => {
    const q = req.query as { card?: string; v?: string; sig?: string };
    res.json(await verifyCard(db, deps.config.qrSecret, q));
  });

  app.get('/admit-cards/progress', allow('CONTROLLER', 'HELPDESK'), async (_req, res) => {
    const id = await latestBatchId(db);
    const p = id ? await batchProgress(db, redis, id) : null;
    if (!p) {
      res.status(404).json({ error: 'no admit card batch yet' });
      return;
    }
    res.json(p);
  });

  app.get('/admit-cards/batches/:batchId/progress', allow('CONTROLLER', 'HELPDESK'), async (req, res) => {
    const p = await batchProgress(db, redis, req.params.batchId);
    if (!p) {
      res.status(404).json({ error: 'no such batch' });
      return;
    }
    res.json(p);
  });

  /** Internal: page through cards (with their QR URLs) so the scenario runner can verify every one. */
  app.get('/internal/admit-cards', requireInternalToken, async (req, res) => {
    const status = String(req.query.status ?? 'GENERATED');
    const after = UUID.test(String(req.query.after ?? '')) ? String(req.query.after) : '00000000-0000-0000-0000-000000000000';
    const limit = Math.min(5000, Math.max(1, Number(req.query.limit ?? 1000)));
    if (!['PENDING', 'GENERATED', 'SUPERSEDED', 'WITHDRAWN'].includes(status)) {
      res.status(400).json({ error: 'bad status' });
      return;
    }
    const cards = await db.admitCard.findMany({
      where: { status: status as 'GENERATED', id: { gt: after } },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true, applicantId: true, version: true, status: true, batchId: true },
    });
    res.json({
      cards: cards.map((c) => ({ ...c, cardId: c.id, verifyUrl: verifyUrl(deps.config.publicBaseUrl, deps.config.qrSecret, c.id, c.version) })),
      next: cards.length === limit ? cards[cards.length - 1].id : null,
    });
  });

  /** Internal: reload the status read model from admit_cards (e.g. after Redis was wiped). */
  app.post('/internal/admit-cards/rebuild-status-cache', requireInternalToken, async (_req, res) => {
    const started = Date.now();
    const candidates = await rebuildStatusCache(db, deps.cache);
    res.json({ candidates, ms: Date.now() - started });
  });
}
