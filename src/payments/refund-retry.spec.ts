import { ConfigService } from '@nestjs/config';
import type { GatewayRefund } from './payment-gateway.js';
import { PaymentsService } from './payments.service.js';
import { RazorpayGateway } from './razorpay.gateway.js';

const done: GatewayRefund = { id: 'rfnd_1', paymentId: 'pay_1', amountMinor: 102, status: 'processed' };

function setup(gateway: { findRefund?: () => Promise<GatewayRefund | undefined>; refundPayment?: () => Promise<GatewayRefund> }, claimed = 1) {
  const row: Record<string, unknown> = { id: 'r1', amountMinor: 102, status: 'PENDING', providerRefundId: null, payment: { providerPaymentId: 'pay_1' } };
  const findMany = vi.fn(() => Promise.resolve([row]));
  const refundPayment = vi.fn(gateway.refundPayment ?? (() => Promise.resolve(done)));
  const finalizeRefund = vi.fn(() => Promise.resolve());
  const service = Object.create(PaymentsService.prototype) as PaymentsService;
  Object.assign(service, {
    logger: { error: vi.fn() },
    finalizeRefund,
    gateway: { findRefund: gateway.findRefund ?? (() => Promise.resolve(undefined)), refundPayment },
    prisma: {
      refund: {
        findMany,
        updateMany: () => Promise.resolve({ count: claimed }),
        update: ({ data }: { data: Record<string, unknown> }) => Promise.resolve(Object.assign(row, data)),
      },
    },
  });
  return { service, row, findMany, refundPayment, finalizeRefund };
}

describe('retryRefunds', () => {
  it('sends an automatic refund again after it failed', async () => {
    const { service, row, refundPayment, finalizeRefund } = setup({});
    await service.retryRefunds();
    expect(refundPayment).toHaveBeenCalledExactlyOnceWith({ paymentId: 'pay_1', amountMinor: 102, refundId: 'r1' });
    expect(row).toMatchObject({ status: 'PROCESSED', providerRefundId: 'rfnd_1' });
    expect(finalizeRefund).toHaveBeenCalledWith('r1');
  });

  it('never refunds twice when Razorpay already has the refund', async () => {
    const { service, row, refundPayment } = setup({ findRefund: () => Promise.resolve(done) });
    await service.retryRefunds();
    expect(refundPayment).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'PROCESSED', providerRefundId: 'rfnd_1' });
  });

  it('sends nothing when it cannot tell whether a refund exists', async () => {
    const { service, row, refundPayment } = setup({ findRefund: () => Promise.reject(new Error('down')) });
    await service.retryRefunds();
    expect(refundPayment).not.toHaveBeenCalled();
    expect(row.status).toBe('PENDING');
  });

  it('leaves the refund to be tried again when it fails once more', async () => {
    const { service, row, finalizeRefund } = setup({ refundPayment: () => Promise.reject(new Error('no balance')) });
    await service.retryRefunds();
    expect(row).toMatchObject({ status: 'PENDING', providerRefundId: null });
    expect(finalizeRefund).not.toHaveBeenCalled();
  });

  it('skips a refund another server has just taken', async () => {
    const { service, refundPayment } = setup({}, 0);
    await service.retryRefunds();
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it('only looks at automatic refunds of money still held', async () => {
    const { service, findMany } = setup({});
    await service.retryRefunds();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ reason: 'Payment captured after the booking hold ended', payment: { status: 'CAPTURED', providerPaymentId: { not: null } } }) as unknown,
    }));
  });
});

describe('RazorpayGateway.findRefund', () => {
  afterEach(() => vi.unstubAllGlobals());
  const find = (items: object[]) => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ entity: 'collection', count: items.length, items })));
    return new RazorpayGateway(new ConfigService({ RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's' })).findRefund('pay_1');
  };

  it('ignores refunds that failed, so they can be sent again', async () => {
    expect(await find([{ id: 'rfnd_0', payment_id: 'pay_1', amount: 102, status: 'failed' }])).toBeUndefined();
  });

  it('finds one that is under way', async () => {
    expect(await find([{ id: 'rfnd_1', payment_id: 'pay_1', amount: 102, status: 'pending' }])).toMatchObject({ id: 'rfnd_1', status: 'pending' });
  });
});
