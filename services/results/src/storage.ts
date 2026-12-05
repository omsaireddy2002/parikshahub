import { createHash } from 'node:crypto';
import { Client } from 'minio';

/**
 * Object storage for results: reads scoring's normalisation snapshots, and
 * archives every built revision (so the results database can be rebuilt from
 * history, Scenario 18).
 */

export const ARCHIVE_BUCKET = 'results-archive';
const REGION = 'us-east-1';

export const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export class ResultsStorage {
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
    if (!(await this.client.bucketExists(ARCHIVE_BUCKET))) await this.client.makeBucket(ARCHIVE_BUCKET, REGION);
  }

  async get(bucket: string, key: string): Promise<Buffer> {
    const stream = await this.client.getObject(bucket, key);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async putArchive(key: string, bytes: Buffer): Promise<void> {
    await this.client.putObject(ARCHIVE_BUCKET, key, bytes, bytes.length, { 'Content-Type': 'application/gzip' });
  }
}
