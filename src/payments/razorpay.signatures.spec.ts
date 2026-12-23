import {
  checkoutSignature,
  hmacSha256Hex,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from './razorpay.signatures.js';

describe('Razorpay signatures', () => {
  const keySecret = 'mock-razorpay-key-secret-32chars!!';
  const webhookSecret = 'mock-razorpay-webhook-secret-32';

  it('accepts a valid checkout signature', () => {
    const signature = checkoutSignature('order_1', 'pay_1', keySecret);
    expect(
      verifyCheckoutSignature({
        orderId: 'order_1',
        paymentId: 'pay_1',
        signature,
        keySecret,
      }),
    ).toBe(true);
  });

  it('rejects a checkout signature for a different payment', () => {
    const signature = checkoutSignature('order_1', 'pay_1', keySecret);
    expect(
      verifyCheckoutSignature({
        orderId: 'order_1',
        paymentId: 'pay_2',
        signature,
        keySecret,
      }),
    ).toBe(false);
  });

  it('verifies webhook signatures against the raw body', () => {
    const rawBody = '{"event":"payment.captured"}';
    const signature = hmacSha256Hex(webhookSecret, rawBody);
    expect(
      verifyWebhookSignature({ rawBody, signature, webhookSecret }),
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        rawBody: '{"event":"payment.failed"}',
        signature,
        webhookSecret,
      }),
    ).toBe(false);
  });
});
