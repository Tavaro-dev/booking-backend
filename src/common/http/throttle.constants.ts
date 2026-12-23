function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? String(fallback));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function bookingThrottleLimit(): number {
  return positiveInt(process.env.BOOKING_THROTTLE_LIMIT, 20);
}

export function paymentVerifyThrottleLimit(): number {
  return positiveInt(process.env.PAYMENT_VERIFY_THROTTLE_LIMIT, 30);
}

export function checkInThrottleLimit(): number {
  return positiveInt(process.env.CHECKIN_THROTTLE_LIMIT, 60);
}
