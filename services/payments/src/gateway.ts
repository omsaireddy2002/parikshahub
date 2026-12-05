import { TRACE_HEADER, currentTraceId } from '@pariksha/shared';

/**
 * Client for the payment gateway (in this repo: simulators/payment-gateway).
 *
 * Every call has a short timeout. A timeout does NOT mean the call failed: the
 * gateway may have done the work and only the answer was lost. Callers must
 * treat any error as "outcome unknown" and find out later with getStatus().
 */

export type GatewayOrderStatus = 'CREATED' | 'CAPTURED' | 'FAILED' | 'NOT_FOUND';

export interface GatewayStatus {
  status: GatewayOrderStatus;
  gatewayOrderId?: string;
  gatewayTxnId?: string;
  amountPaise?: number;
}

export interface GatewayClient {
  createOrder(input: {
    merchantOrderId: string;
    amountPaise: number;
    customerRef: string;
    callbackUrl: string;
  }): Promise<{ gatewayOrderId: string }>;
  /** Look an order up by OUR id, so it works even if createOrder timed out. */
  getStatus(merchantOrderId: string): Promise<GatewayStatus>;
  /** `idempotencyKey` makes a retried refund call refund only once. */
  refund(input: { gatewayTxnId: string; amountPaise: number; idempotencyKey: string }): Promise<{ refundId: string }>;
}

export class GatewayError extends Error {}

export class HttpGatewayClient implements GatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 2000,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, okStatuses = [200, 201]): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', [TRACE_HEADER]: currentTraceId() ?? '' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new GatewayError(`gateway ${method} ${path} failed: ${(err as Error).name}`);
    }
    if (!okStatuses.includes(res.status)) throw new GatewayError(`gateway ${method} ${path} returned ${res.status}`);
    return { status: res.status, data: (await res.json()) as T };
  }

  async createOrder(input: { merchantOrderId: string; amountPaise: number; customerRef: string; callbackUrl: string }) {
    const { data } = await this.call<{ gatewayOrderId: string }>('POST', '/orders', input);
    return { gatewayOrderId: data.gatewayOrderId };
  }

  async getStatus(merchantOrderId: string): Promise<GatewayStatus> {
    const { status, data } = await this.call<GatewayStatus>(
      'GET',
      `/orders/status?merchantOrderId=${encodeURIComponent(merchantOrderId)}`,
      undefined,
      [200, 404],
    );
    return status === 404 ? { status: 'NOT_FOUND' } : data;
  }

  async refund(input: { gatewayTxnId: string; amountPaise: number; idempotencyKey: string }) {
    const { data } = await this.call<{ refundId: string }>('POST', '/refunds', input);
    return { refundId: data.refundId };
  }
}
