import {
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  GatewayOrder,
  GatewayPayment,
  GatewayRefund,
  PaymentGateway,
} from './payment-gateway.js';

type RazorpayOrderResponse = {
  id: string;
  amount: number;
  currency: string;
};

type RazorpayPaymentResponse = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
};

type RazorpayRefundResponse = {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
  /** An empty list when there is nothing. */
  notes?: { refundId?: unknown };
};

@Injectable()
export class RazorpayGateway implements PaymentGateway {
  constructor(private readonly config: ConfigService) {}

  async createOrder(input: {
    amountMinor: number;
    currency: string;
    receipt: string;
    bookingId: string;
  }): Promise<GatewayOrder> {
    const order = await this.request<RazorpayOrderResponse>('/orders', {
      method: 'POST',
      body: {
        amount: input.amountMinor,
        currency: input.currency,
        receipt: input.receipt,
        notes: { bookingId: input.bookingId },
      },
    });
    return {
      id: order.id,
      amountMinor: order.amount,
      currency: order.currency,
    };
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const payment = await this.request<RazorpayPaymentResponse>(
      `/payments/${paymentId}`,
    );
    return this.toPayment(payment);
  }

  async findCaptured(orderId: string): Promise<GatewayPayment | undefined> {
    const payments = await this.request<{ items: RazorpayPaymentResponse[] }>(`/orders/${orderId}/payments`);
    return payments.items.map((payment) => this.toPayment(payment)).find((payment) => payment.status === 'captured');
  }

  private toPayment(payment: RazorpayPaymentResponse): GatewayPayment {
    return {
      id: payment.id,
      orderId: payment.order_id,
      amountMinor: payment.amount,
      currency: payment.currency,
      status: this.mapPaymentStatus(payment.status),
    };
  }

  async findRefund(paymentId: string, refundId?: string): Promise<GatewayRefund | undefined> {
    const refunds = await this.request<{ items: RazorpayRefundResponse[] }>(
      `/payments/${paymentId}/refunds`,
    );
    return refunds.items
      .filter((refund) => !refundId || refund.notes?.refundId === refundId)
      .map((refund) => this.toRefund(refund))
      .find((refund) => refund.status !== 'failed');
  }

  async refundPayment(input: {
    paymentId: string;
    amountMinor: number;
    refundId: string;
  }): Promise<GatewayRefund> {
    const refund = await this.request<RazorpayRefundResponse>(
      `/payments/${input.paymentId}/refund`,
      {
        method: 'POST',
        body: { amount: input.amountMinor, notes: { refundId: input.refundId } },
      },
    );
    return this.toRefund(refund);
  }

  private toRefund(refund: RazorpayRefundResponse): GatewayRefund {
    return {
      id: refund.id,
      paymentId: refund.payment_id,
      amountMinor: refund.amount,
      status:
        refund.status === 'processed'
          ? 'processed'
          : refund.status === 'failed'
            ? 'failed'
            : 'pending',
    };
  }

  private mapPaymentStatus(
    status: string,
  ): GatewayPayment['status'] {
    if (status === 'captured') {
      return 'captured';
    }
    if (status === 'authorized') {
      return 'authorized';
    }
    if (status === 'failed') {
      return 'failed';
    }
    return 'created';
  }

  private async request<T>(
    path: string,
    init?: { method?: string; body?: Record<string, unknown> },
  ): Promise<T> {
    const keyId = this.config.getOrThrow<string>('RAZORPAY_KEY_ID');
    const keySecret = this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET');
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

    let response: Response;
    try {
      response = await fetch(`https://api.razorpay.com/v1${path}`, {
        method: init?.method ?? 'GET',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: init?.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ServiceUnavailableException('Payment provider is unavailable');
    }

    if (!response.ok) {
      throw new ServiceUnavailableException('Payment provider request failed');
    }

    return (await response.json()) as T;
  }
}
