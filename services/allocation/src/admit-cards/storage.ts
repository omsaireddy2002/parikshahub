import { Client } from 'minio';
import { logger, placeholderPhotoPng } from '@pariksha/shared';
import { BUCKETS, type AdmitCardConfig } from './config';

/**
 * Object storage (MinIO, S3-compatible). Photos and admit card PDFs live here,
 * never in the database; the database only stores their keys.
 */

const REGION = 'us-east-1'; // set explicitly so the client never makes a network call to discover it

function clientFor(endpoint: string, cfg: AdmitCardConfig): Client {
  const url = new URL(endpoint);
  return new Client({
    endPoint: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    useSSL: url.protocol === 'https:',
    accessKey: cfg.s3AccessKey,
    secretKey: cfg.s3SecretKey,
    region: REGION,
  });
}

export const PLACEHOLDER_PHOTO_COUNT = 100;
export const placeholderPhotoKey = (n: number) => `generated/placeholder-${String(n).padStart(3, '0')}.png`;

export class Storage {
  private readonly internal: Client;
  private readonly publicSigner: Client;
  /** Placeholder photos are shared by many candidates: cache them in memory. */
  private readonly photoCache = new Map<string, Buffer>();

  constructor(private readonly cfg: AdmitCardConfig) {
    this.internal = clientFor(cfg.s3Endpoint, cfg);
    this.publicSigner = clientFor(cfg.s3PublicEndpoint, cfg);
  }

  async ensureBuckets(): Promise<void> {
    for (const bucket of Object.values(BUCKETS)) {
      if (!(await this.internal.bucketExists(bucket))) await this.internal.makeBucket(bucket, REGION);
    }
  }

  /** Upload the 100 demo placeholder photos if they are missing (idempotent). */
  async ensurePlaceholderPhotos(): Promise<void> {
    await this.ensureBuckets();
    let uploaded = 0;
    for (let n = 0; n < PLACEHOLDER_PHOTO_COUNT; n++) {
      const key = placeholderPhotoKey(n);
      if (await this.exists(BUCKETS.photos, key)) continue;
      const png = placeholderPhotoPng(n);
      await this.internal.putObject(BUCKETS.photos, key, png, png.length, { 'Content-Type': 'image/png' });
      uploaded++;
    }
    if (uploaded > 0) logger.info('placeholder photos uploaded', { uploaded });
  }

  async putPhoto(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.internal.putObject(BUCKETS.photos, key, bytes, bytes.length, { 'Content-Type': contentType });
  }

  async photoExists(key: string): Promise<boolean> {
    return this.exists(BUCKETS.photos, key);
  }

  async getPhoto(key: string): Promise<Buffer> {
    const cached = this.photoCache.get(key);
    if (cached) return cached;
    const stream = await this.internal.getObject(BUCKETS.photos, key);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    const buf = Buffer.concat(chunks);
    if (key.startsWith('generated/')) this.photoCache.set(key, buf);
    return buf;
  }

  /** Deterministic key: a retried upload of the same card version overwrites, never duplicates. */
  static cardKey(applicantId: string, version: number): string {
    return `${applicantId}/v${version}.pdf`;
  }

  async putCard(key: string, pdf: Buffer): Promise<void> {
    await this.internal.putObject(BUCKETS.admitCards, key, pdf, pdf.length, { 'Content-Type': 'application/pdf' });
  }

  async cardExists(key: string): Promise<boolean> {
    return this.exists(BUCKETS.admitCards, key);
  }

  /** Short-lived download link for the browser. The API never streams PDFs itself. */
  async cardDownloadUrl(key: string): Promise<string> {
    return this.publicSigner.presignedGetObject(BUCKETS.admitCards, key, this.cfg.downloadUrlTtlSeconds);
  }

  private async exists(bucket: string, key: string): Promise<boolean> {
    try {
      await this.internal.statObject(bucket, key);
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'NotFound' || code === 'NoSuchKey') return false;
      throw err;
    }
  }
}
