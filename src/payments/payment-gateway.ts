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
  refundPayment(input: {
    paymentId: string;
    amountMinor: number;
  }): Promise<GatewayRefund>;
}
