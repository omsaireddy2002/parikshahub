import { createHash } from 'node:crypto';
import { Client } from 'minio';

/**
 * Sheet images live in object storage (MinIO), never in the database.
 * Keys are content-addressed: the sha256 of the image bytes. Uploading the
 * same image twice writes the same key, so retries can never duplicate it.
 */

export const SHEETS_BUCKET = 'answer-sheets';
/** Normalisation snapshots handed to results (one gzipped NDJSON file per version). */
export const SNAPSHOTS_BUCKET = 'normalisation-snapshots';
const REGION = 'us-east-1';

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class SheetStorage {
  private readonly client: Client;

  constructor(endpoint = process.env.S3_ENDPOINT ?? 'http://localhost:9000') {
    const url = new URL(endpoint);
    this.client = new Client({
      endPoint: url.hostname,
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      useSSL: url.protocol === 'https:',
      accessKey: process.env.S3_ACCESS_KEY ?? 'minioadmin',
      secretKey: process.env.S3_SECRET_KEY ?? 'minioadmin',
      region: REGION,
    });
  }

  async ensureBucket(): Promise<void> {
    for (const bucket of [SHEETS_BUCKET, SNAPSHOTS_BUCKET]) {
      if (!(await this.client.bucketExists(bucket))) await this.client.makeBucket(bucket, REGION);
    }
  }

  async putSnapshot(key: string, bytes: Buffer): Promise<void> {
    await this.client.putObject(SNAPSHOTS_BUCKET, key, bytes, bytes.length, { 'Content-Type': 'application/gzip' });
  }

  static imageKey(contentHash: string): string {
    return `${contentHash}.png`;
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await this.client.putObject(SHEETS_BUCKET, key, bytes, bytes.length, { 'Content-Type': 'image/png' });
  }

  async get(key: string): Promise<Buffer> {
    const stream = await this.client.getObject(SHEETS_BUCKET, key);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.statObject(SHEETS_BUCKET, key);
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'NotFound' || code === 'NoSuchKey') return false;
      throw err;
    }
  }
}
