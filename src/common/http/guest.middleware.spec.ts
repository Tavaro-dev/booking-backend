import express from 'express';
import request from 'supertest';
import { guestMiddleware, limitBy } from './guest.middleware.js';

const KEY = 'k'.repeat(32);

/** A real server that answers with who it thinks is asking, and what their requests are counted under. */
function ask(headers: Record<string, string>, key: string | undefined = KEY) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(guestMiddleware(key));
  app.get('/', (req, res) => {
    res.json({ ip: req.ip, limit: limitBy(req) });
  });
  return request(app).get('/').set(headers).then((res) => res.body as { ip: string; limit: string });
}

describe('telling guests apart', () => {
  it('counts guests of our websites by their own address', async () => {
    const guest = await ask({ 'x-bff-key': KEY, 'x-guest-ip': '49.43.1.2' });
    expect(guest).toEqual({ ip: '49.43.1.2', limit: '49.43.1.2' });
  });

  it('ignores a guest address sent without our key', async () => {
    const none = await ask({ 'x-guest-ip': '49.43.1.2' });
    const wrong = await ask({ 'x-bff-key': 'x'.repeat(32), 'x-guest-ip': '49.43.1.2' });
    expect(none.ip).not.toBe('49.43.1.2');
    expect(wrong.ip).not.toBe('49.43.1.2');
  });

  it('ignores something that is not an address', async () => {
    const guest = await ask({ 'x-bff-key': KEY, 'x-guest-ip': 'anything' });
    expect(guest.ip).toMatch(/127\.0\.0\.1$/);
  });

  it('counts signed-in staff by their sign-in, so a gate on one Wi-Fi does not share a limit', async () => {
    const at = { 'x-bff-key': KEY, 'x-guest-ip': '49.43.1.2' };
    const one = await ask({ ...at, authorization: 'Bearer one' });
    const two = await ask({ ...at, authorization: 'Bearer two' });
    expect(one.limit).not.toBe(two.limit);
    expect(one.ip).toBe('49.43.1.2');
  });

  it('does not let an outsider dodge a limit with a made-up sign-in', async () => {
    const one = await ask({ authorization: 'Bearer one' });
    const two = await ask({ authorization: 'Bearer two' });
    expect(one.limit).toBe(two.limit);
  });
});
