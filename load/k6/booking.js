import http from 'k6/http';
import { check, sleep } from 'k6';
import crypto from 'k6/crypto';
import { Counter, Rate } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3010';
const PASSWORD = __ENV.SEED_USER_PASSWORD || 'DevPassword123!';
const KEY_SECRET =
  __ENV.RAZORPAY_KEY_SECRET || 'mock-razorpay-key-secret-32chars!!';
const WEBHOOK_SECRET =
  __ENV.RAZORPAY_WEBHOOK_SECRET || 'mock-razorpay-webhook-secret-32';

const bookingCreated = new Counter('booking_created');
const bookingConflict = new Counter('booking_conflict');
const oversellGuard = new Rate('contention_accepted_or_conflict');
const expectedBooking = http.expectedStatuses(200, 201, 409);

export const options = {
  scenarios: {
    browse: {
      executor: 'constant-vus',
      vus: 10,
      duration: '20s',
      exec: 'browse',
    },
    search: {
      executor: 'constant-vus',
      vus: 8,
      duration: '20s',
      exec: 'search',
      startTime: '21s',
    },
    login: {
      executor: 'constant-vus',
      vus: 3,
      duration: '15s',
      exec: 'login',
      startTime: '42s',
    },
    booking: {
      executor: 'constant-vus',
      vus: 4,
      duration: '20s',
      exec: 'createBooking',
      startTime: '58s',
    },
    webhook: {
      executor: 'constant-vus',
      vus: 3,
      duration: '15s',
      exec: 'paymentWebhook',
      startTime: '79s',
    },
    verify: {
      executor: 'constant-vus',
      vus: 5,
      duration: '15s',
      exec: 'verifyTicket',
      startTime: '95s',
    },
    contention: {
      executor: 'shared-iterations',
      vus: 16,
      iterations: 32,
      exec: 'contend',
      startTime: '111s',
      maxDuration: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<1500'],
  },
};

function jsonHeaders(token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function loginRequest(email) {
  return http.post(
    `${BASE}/api/v1/auth/login`,
    JSON.stringify({ email, password: PASSWORD }),
    { headers: jsonHeaders() },
  );
}

function dataOf(response) {
  return response.json('data');
}

export function setup() {
  const organizerLogin = loginRequest('organizer@booking.local');
  check(organizerLogin, { 'organizer login': (res) => res.status === 200 });
  const organizerToken = dataOf(organizerLogin).accessToken;

  const customerLogin = loginRequest('customer@booking.local');
  check(customerLogin, { 'customer login': (res) => res.status === 200 });
  const customerToken = dataOf(customerLogin).accessToken;

  const gateLogin = loginRequest('gate@booking.local');
  check(gateLogin, { 'gate login': (res) => res.status === 200 });
  const gateToken = dataOf(gateLogin).accessToken;

  const venues = http.get(
    `${BASE}/api/v1/organizers/0193a0a0-0000-7000-8000-000000000101/venues`,
    { headers: jsonHeaders(organizerToken) },
  );
  check(venues, { 'venues listed': (res) => res.status === 200 });
  const venuePayload = dataOf(venues);
  const venueItems = venuePayload.items ? venuePayload.items : venuePayload;
  let venueId = venueItems[0] && venueItems[0].id;
  if (!venueId) {
    const createdVenue = http.post(
      `${BASE}/api/v1/organizers/0193a0a0-0000-7000-8000-000000000101/venues`,
      JSON.stringify({
        name: 'k6 Arena',
        addressLine1: '1 Load Road',
        city: 'Hyderabad',
        capacity: 1000,
      }),
      { headers: jsonHeaders(organizerToken) },
    );
    check(createdVenue, { 'venue created': (res) => res.status === 201 });
    venueId = dataOf(createdVenue).id;
  }

  const categories = http.get(`${BASE}/api/v1/event-categories`);
  check(categories, { 'categories listed': (res) => res.status === 200 });
  const categoryPayload = dataOf(categories);
  const categoryItems = Array.isArray(categoryPayload)
    ? categoryPayload
    : categoryPayload.items;
  let categoryId = categoryItems[0] && categoryItems[0].id;
  if (!categoryId) {
    const adminLogin = loginRequest('admin@booking.local');
    check(adminLogin, { 'admin login': (res) => res.status === 200 });
    const createdCategory = http.post(
      `${BASE}/api/v1/event-categories`,
      JSON.stringify({ name: 'k6 Concerts' }),
      { headers: jsonHeaders(dataOf(adminLogin).accessToken) },
    );
    check(createdCategory, {
      'category created': (res) => res.status === 201,
    });
    categoryId = dataOf(createdCategory).id;
  }

  const stamp = Date.now();
  const bookingEvent = createPublishedEvent(
    organizerToken,
    venueId,
    categoryId,
    `k6 booking ${stamp}`,
    400,
  );
  const contentionEvent = createPublishedEvent(
    organizerToken,
    venueId,
    categoryId,
    `k6 contention ${stamp}`,
    8,
  );

  const paid = payForTicket(
    customerToken,
    bookingEvent.eventId,
    bookingEvent.ticketTypeId,
    `k6-setup-${stamp}`,
  );

  return {
    organizerToken,
    customerToken,
    gateToken,
    bookingEvent,
    contentionEvent,
    ticketToken: paid.ticketToken,
  };
}

function createPublishedEvent(
  organizerToken,
  venueId,
  categoryId,
  title,
  quantity,
) {
  const created = http.post(
    `${BASE}/api/v1/organizers/0193a0a0-0000-7000-8000-000000000101/events`,
    JSON.stringify({
      title,
      summary: 'Phase 9 load fixture',
      description: 'Created by k6. Safe to unpublish after the run.',
      categoryId,
      venueId,
      startsAt: '2027-11-20T13:30:00.000Z',
      endsAt: '2027-11-20T17:30:00.000Z',
      salesStartAt: '2026-01-01T00:00:00.000Z',
      salesEndAt: '2027-11-20T12:00:00.000Z',
      ticketTypes: [
        {
          name: 'Load GA',
          priceMinor: 10000,
          totalQuantity: quantity,
          maxPerOrder: 1,
        },
      ],
    }),
    { headers: jsonHeaders(organizerToken) },
  );
  check(created, { 'event created': (res) => res.status === 201 });
  const event = dataOf(created);
  const published = http.post(
    `${BASE}/api/v1/organizers/0193a0a0-0000-7000-8000-000000000101/events/${event.id}/publish`,
    null,
    { headers: jsonHeaders(organizerToken) },
  );
  check(published, { 'event published': (res) => res.status === 200 });
  return {
    eventId: event.id,
    ticketTypeId: event.ticketTypes[0].id,
    slug: event.slug,
  };
}

function payForTicket(customerToken, eventId, ticketTypeId, idempotencyKey) {
  const booking = http.post(
    `${BASE}/api/v1/bookings`,
    JSON.stringify({
      eventId,
      items: [{ ticketTypeId, quantity: 1 }],
    }),
    {
      headers: {
        ...jsonHeaders(customerToken),
        'Idempotency-Key': idempotencyKey,
      },
      responseCallback: expectedBooking,
    },
  );
  check(booking, { 'setup booking': (res) => res.status === 201 });
  const bookingId = dataOf(booking).id;
  const order = http.post(
    `${BASE}/api/v1/bookings/${bookingId}/payments`,
    null,
    { headers: jsonHeaders(customerToken) },
  );
  check(order, { 'setup order': (res) => res.status === 201 });
  const providerOrderId = dataOf(order).providerOrderId;
  const paymentId = `pay_ok_${providerOrderId}`;
  const signature = crypto.hmac(
    'sha256',
    KEY_SECRET,
    `${providerOrderId}|${paymentId}`,
    'hex',
  );
  const verified = http.post(
    `${BASE}/api/v1/payments/verify`,
    JSON.stringify({
      razorpay_order_id: providerOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
    }),
    { headers: jsonHeaders(customerToken) },
  );
  check(verified, { 'setup verify': (res) => res.status === 200 });
  const tickets = http.get(`${BASE}/api/v1/tickets`, {
    headers: jsonHeaders(customerToken),
  });
  const ticket = dataOf(tickets).items.find((row) => row.bookingId === bookingId);
  const detail = http.get(`${BASE}/api/v1/tickets/${ticket.id}`, {
    headers: jsonHeaders(customerToken),
  });
  return { bookingId, ticketToken: dataOf(detail).qrPayload };
}

export function browse(data) {
  const list = http.get(`${BASE}/api/v1/events?limit=20`);
  check(list, { 'browse 200': (res) => res.status === 200 });
  const detail = http.get(`${BASE}/api/v1/events/${data.bookingEvent.slug}`);
  check(detail, { 'detail 200': (res) => res.status === 200 });
  sleep(0.1);
}

export function search() {
  const response = http.get(`${BASE}/api/v1/events?q=k6%20booking`);
  check(response, { 'search 200': (res) => res.status === 200 });
  sleep(0.1);
}

export function login() {
  const response = loginRequest('customer@booking.local');
  check(response, { 'login 200': (res) => res.status === 200 });
  sleep(0.2);
}

export function createBooking(data) {
  const response = http.post(
    `${BASE}/api/v1/bookings`,
    JSON.stringify({
      eventId: data.bookingEvent.eventId,
      items: [{ ticketTypeId: data.bookingEvent.ticketTypeId, quantity: 1 }],
    }),
    {
      headers: {
        ...jsonHeaders(data.customerToken),
        'Idempotency-Key': `k6-book-${__VU}-${__ITER}-${Date.now()}`,
      },
      responseCallback: expectedBooking,
    },
  );
  if (response.status === 201) {
    bookingCreated.add(1);
  }
  check(response, {
    'booking created or sold out': (res) =>
      res.status === 201 || res.status === 409,
  });
  sleep(0.2);
}

export function paymentWebhook(data) {
  const booking = http.post(
    `${BASE}/api/v1/bookings`,
    JSON.stringify({
      eventId: data.bookingEvent.eventId,
      items: [{ ticketTypeId: data.bookingEvent.ticketTypeId, quantity: 1 }],
    }),
    {
      headers: {
        ...jsonHeaders(data.customerToken),
        'Idempotency-Key': `k6-hook-book-${__VU}-${__ITER}-${Date.now()}`,
      },
      responseCallback: expectedBooking,
    },
  );
  if (booking.status !== 201) {
    return;
  }
  const bookingId = dataOf(booking).id;
  const order = http.post(
    `${BASE}/api/v1/bookings/${bookingId}/payments`,
    null,
    { headers: jsonHeaders(data.customerToken) },
  );
  if (order.status !== 201) {
    return;
  }
  const providerOrderId = dataOf(order).providerOrderId;
  const paymentId = `pay_ok_${providerOrderId}`;
  const payload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: providerOrderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
        },
      },
    },
  });
  const signature = crypto.hmac('sha256', WEBHOOK_SECRET, payload, 'hex');
  const response = http.post(
    `${BASE}/api/v1/payments/webhooks/razorpay`,
    payload,
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signature,
        'X-Razorpay-Event-Id': `k6-${bookingId}`,
      },
    },
  );
  check(response, { 'webhook 200': (res) => res.status === 200 });
}

export function verifyTicket(data) {
  const response = http.post(
    `${BASE}/api/v1/tickets/verify`,
    JSON.stringify({ token: data.ticketToken }),
    { headers: jsonHeaders(data.gateToken) },
  );
  check(response, { 'verify 200': (res) => res.status === 200 });
  sleep(0.1);
}

export function contend(data) {
  const response = http.post(
    `${BASE}/api/v1/bookings`,
    JSON.stringify({
      eventId: data.contentionEvent.eventId,
      items: [{ ticketTypeId: data.contentionEvent.ticketTypeId, quantity: 1 }],
    }),
    {
      headers: {
        ...jsonHeaders(data.customerToken),
        'Idempotency-Key': `k6-race-${__VU}-${__ITER}-${Date.now()}`,
      },
      responseCallback: expectedBooking,
    },
  );
  if (response.status === 201) {
    bookingCreated.add(1);
    oversellGuard.add(true);
  } else if (response.status === 409) {
    bookingConflict.add(1);
    oversellGuard.add(true);
  } else {
    oversellGuard.add(false);
  }
  check(response, {
    'contention 201 or 409': (res) => res.status === 201 || res.status === 409,
  });
}

export function teardown(data) {
  if (!data) {
    return;
  }
  for (const eventId of [
    data.bookingEvent?.eventId,
    data.contentionEvent?.eventId,
  ]) {
    if (!eventId) {
      continue;
    }
    http.post(
      `${BASE}/api/v1/organizers/0193a0a0-0000-7000-8000-000000000101/events/${eventId}/unpublish`,
      null,
      { headers: jsonHeaders(data.organizerToken) },
    );
  }
}
