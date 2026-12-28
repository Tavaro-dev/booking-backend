export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export type GatewayOrder = {
  id: string;
  amountMinor: number;
  currency: string;
};

export type GatewayPayment = {
  id: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'failed';
};

export type GatewayRefund = {
  id: string;
  paymentId: string;
  amountMinor: number;
  status: 'pending' | 'processed' | 'failed';
};

export interface PaymentGateway {
  createOrder(input: {
    amountMinor: number;
    currency: string;
    receipt: string;
    bookingId: string;
  }): Promise<GatewayOrder>;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  /** The payment that was completed for an order, if there is one. Only looks. */
  findCaptured(orderId: string): Promise<GatewayPayment | undefined>;
  /** The payment's refund that is under way or done, if there is one. With `refundId`, only the one we sent under it. */
  findRefund(paymentId: string, refundId?: string): Promise<GatewayRefund | undefined>;
  /** `refundId` is ours. Razorpay sends it back in its messages. */
  refundPayment(input: {
    paymentId: string;
    amountMinor: number;
    refundId: string;
  }): Promise<GatewayRefund>;
}
