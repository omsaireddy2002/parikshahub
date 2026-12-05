/** Admit card settings, from the environment (see docker-compose.yml). */
export interface AdmitCardConfig {
  /** Internal S3 endpoint (MinIO) used for uploads and reads, e.g. http://minio:9000. */
  s3Endpoint: string;
  /** Endpoint the applicant's browser can reach; presigned URLs are signed for this host. */
  s3PublicEndpoint: string;
  s3AccessKey: string;
  s3SecretKey: string;
  /** Secret used to sign QR verification URLs. */
  qrSecret: string;
  /** Public base URL of the verification page printed in the QR code. */
  publicBaseUrl: string;
  /** Candidates per bulk generation job. */
  chunkSize: number;
  /** How long a download link stays valid. */
  downloadUrlTtlSeconds: number;
}

export const BUCKETS = { photos: 'photos', admitCards: 'admit-cards' } as const;

export function loadAdmitCardConfig(): AdmitCardConfig {
  return {
    s3Endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    s3PublicEndpoint: process.env.S3_PUBLIC_URL ?? process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    s3AccessKey: process.env.S3_ACCESS_KEY ?? 'minioadmin',
    s3SecretKey: process.env.S3_SECRET_KEY ?? 'minioadmin',
    qrSecret: process.env.QR_HMAC_SECRET ?? 'dev-qr-hmac-secret',
    publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'http://localhost:3002',
    chunkSize: Number(process.env.CARD_CHUNK_SIZE ?? 200),
    downloadUrlTtlSeconds: Number(process.env.CARD_URL_TTL_SECONDS ?? 300),
  };
}
