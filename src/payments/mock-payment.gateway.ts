import { randomUUID } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  GatewayOrder,
  GatewayPayment,
  GatewayRefund,
  PaymentGateway,
} from './payment-gateway.js';

@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  private readonly orders = new Map<string, GatewayOrder>();
  private readonly payments = new Map<string, GatewayPayment>();

  async createOrder(input: {
    amountMinor: number;
    currency: string;
    receipt: string;
    bookingId: string;
  }): Promise<GatewayOrder> {
    const order: GatewayOrder = {
      id: `order_mock_${randomUUID()}`,
      amountMinor: input.amountMinor,
      currency: input.currency,
    };
    this.orders.set(order.id, order);
    return order;
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const stored = this.payments.get(paymentId);
    if (stored) {
      return stored;
    }

    const failed = paymentId.startsWith('pay_fail_');
    const captured = paymentId.startsWith('pay_ok_');
    if (!failed && !captured) {
      throw new NotFoundException('Payment not found');
    }

    const orderId = paymentId.slice(
      failed ? 'pay_fail_'.length : 'pay_ok_'.length,
    );
    const order = this.orders.get(orderId);
    if (!order) {
      throw new NotFoundException('Payment order not found');
    }

    const payment: GatewayPayment = {
      id: paymentId,
      orderId,
      amountMinor: order.amountMinor,
      currency: order.currency,
      status: failed ? 'failed' : 'captured',
    };
    this.payments.set(paymentId, payment);
    return payment;
  }

  findCaptured(): Promise<GatewayPayment | undefined> {
    return Promise.resolve(undefined);
  }

  findRefund(): Promise<GatewayRefund | undefined> {
    return Promise.resolve(undefined);
  }

  async refundPayment(input: {
    paymentId: string;
    amountMinor: number;
    refundId: string;
  }): Promise<GatewayRefund> {
    const payment = await this.fetchPayment(input.paymentId);
    return {
      id: `rfnd_mock_${randomUUID()}`,
      paymentId: payment.id,
      amountMinor: input.amountMinor,
      status: 'processed',
    };
  }
}
