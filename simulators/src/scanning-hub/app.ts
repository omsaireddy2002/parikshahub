import express, { type Express } from 'express';
import { TRACE_HEADER, currentTraceId, logger, traceMiddleware } from '@pariksha/shared';
import { generateSheet, sheetIdFor, trueKey, type SheetSpec } from './sheets';

/**
 * Scanning hub simulator: a district hub that scans answer sheets and uploads
 * them to scoring over a poor network.
 *
 *   POST /admin/batches                          define a batch: candidates from the roster (offset/limit),
 *                                                unreadable rate, corrupt sheets, altered sheets
 *   POST /admin/batches/:hubId/:batchId/upload   send the manifest, ask what is missing, upload it.
 *                                                { stopAfter: n } breaks the upload after n sheets
 *                                                (resume by calling it again); call it twice at once
 *                                                to upload the same batch concurrently
 *   GET  /admin/answer-key/:shift                the true answer key (what the scenario runner publishes)
 */

interface BatchDef {
  hubId: string;
  batchId: string;
  seed: number;
  sheets: SheetSpec[];
  unreadableRate: number;
  corrupt: Set<string>;
  altered: Set<string>;
}

export function createScanningHub(opts: { scoringUrl: string; internalToken: string; keySeed: number }): Express {
  const batches = new Map<string, BatchDef>();
  const keyOf = (hubId: string, batchId: string) => `${hubId}/${batchId}`;

  /** Like a real hub on a poor network: retry a failed call a few times with back-off. */
  async function scoring(method: string, path: string, body?: unknown, _internal = false) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await scoringOnce(method, path, body);
      } catch (err) {
        if (attempt >= 4) throw err;
        logger.warn('call to scoring failed; retrying', { method, path, attempt, err: (err as Error).message });
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  }

  async function scoringOnce(method: string, path: string, body?: unknown) {
    const res = await fetch(`${opts.scoringUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        [TRACE_HEADER]: currentTraceId() ?? '',
        // The hub is a machine client: it always authenticates with the internal token.
        'x-internal-token': opts.internalToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  const sheetFor = (b: BatchDef, spec: SheetSpec) =>
    generateSheet(spec, {
      seed: b.seed,
      keySeed: opts.keySeed,
      unreadableRate: b.unreadableRate,
      corrupt: b.corrupt.has(spec.sheetId),
      altered: b.altered.has(spec.sheetId),
    });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(traceMiddleware);

  app.post('/admin/batches', async (req, res) => {
    const b = (req.body ?? {}) as {
      hubId: string;
      batchId: string;
      seed?: number;
      offset?: number;
      limit?: number;
      unreadableRate?: number;
      corrupt?: number; // how many sheets (from the start of the batch) are corrupt
      alteredSheetIds?: string[]; // sheet ids to send with different content
      alterAll?: boolean; // every sheet of this batch is sent with different content (same barcodes)
    };
    if (!b.hubId || !b.batchId) return void res.status(400).json({ error: 'hubId and batchId are required' });

    // Candidates come from scoring's roster (the hub's attendance list), in pages.
    const offset = b.offset ?? 0;
    const limit = b.limit ?? 1000;
    const specs: SheetSpec[] = [];
    let after: string | undefined;
    let seen = 0;
    while (specs.length < limit) {
      const page = await scoring('GET', `/internal/roster?limit=10000${after ? `&after=${after}` : ''}`, undefined, true);
      if (page.status !== 200) return void res.status(502).json({ error: 'roster not available', detail: page.body });
      for (const e of page.body.entries as { applicantId: string; shift: number }[]) {
        if (seen++ < offset) continue;
        if (specs.length < limit) specs.push({ sheetId: sheetIdFor(e.applicantId), applicantId: e.applicantId, shift: e.shift });
      }
      if (!page.body.next) break;
      after = page.body.next;
    }
    const def: BatchDef = {
      hubId: b.hubId,
      batchId: b.batchId,
      seed: b.seed ?? 1,
      sheets: specs,
      unreadableRate: b.unreadableRate ?? 0.01,
      corrupt: new Set(specs.slice(0, b.corrupt ?? 0).map((s) => s.sheetId)),
      altered: new Set(b.alterAll ? specs.map((s) => s.sheetId) : (b.alteredSheetIds ?? [])),
    };
    batches.set(keyOf(def.hubId, def.batchId), def);
    res.status(201).json({ hubId: def.hubId, batchId: def.batchId, sheets: specs.length, corrupt: [...def.corrupt] });
  });

  app.post('/admin/batches/:hubId/:batchId/upload', async (req, res) => {
    const def = batches.get(keyOf(req.params.hubId, req.params.batchId));
    if (!def) return void res.status(404).json({ error: 'define the batch first' });
    const { stopAfter, concurrency } = (req.body ?? {}) as { stopAfter?: number; concurrency?: number };
    const started = Date.now();

    // 1. Manifest (idempotent at scoring).
    const manifest = def.sheets.map((s) => {
      const g = sheetFor(def, s);
      return { sheetId: g.sheetId, contentHash: g.contentHash };
    });
    const created = await scoring('POST', '/scan/batches', { hubId: def.hubId, batchId: def.batchId, sheets: manifest });
    if (created.status >= 300 && created.status !== 200) return void res.status(502).json({ error: 'manifest rejected', detail: created.body });

    // 2. Ask what is missing: this is how a broken upload resumes.
    const status = await scoring('GET', `/scan/batches/${def.hubId}/${def.batchId}`);
    const missing = new Set<string>(status.body.missing);
    const todo = def.sheets.filter((s) => missing.has(s.sheetId)).slice(0, stopAfter ?? Number.MAX_SAFE_INTEGER);

    // 3. Upload, several at a time.
    const counts: Record<string, number> = {};
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, concurrency ?? 16) }, async () => {
        while (next < todo.length) {
          const g = sheetFor(def, todo[next++]);
          const r = await scoring('PUT', `/scan/batches/${def.hubId}/${def.batchId}/sheets/${g.sheetId}`, {
            imageBase64: g.image.toString('base64'),
            omr: g.omr,
          }).catch(() => ({ status: 0, body: { result: 'network_error' } }));
          const k = r.body?.result ?? `http_${r.status}`;
          counts[k] = (counts[k] ?? 0) + 1;
        }
      }),
    );
    const ms = Date.now() - started;
    logger.info('hub upload pass', { hubId: def.hubId, batchId: def.batchId, attempted: todo.length, counts, ms });
    res.json({
      manifest: manifest.length,
      missingBefore: missing.size,
      attempted: todo.length,
      stoppedEarly: stopAfter !== undefined && todo.length < missing.size,
      results: counts,
      ms,
      sheetsPerSecond: todo.length > 0 ? Math.round((todo.length / ms) * 1000) : null,
    });
  });

  app.get('/admin/answer-key/:shift', (req, res) => {
    const shift = Number(req.params.shift);
    res.json(trueKey(shift, opts.keySeed).map((a, i) => ({ q: i + 1, accepted: [a] })));
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'scanning-hub' });
  });

  return app;
}
