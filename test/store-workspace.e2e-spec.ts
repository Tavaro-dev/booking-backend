import request from 'supertest';
import { openStore, type Kit } from './store-kit.js';

describe('Settings and drafts the team shares (e2e)', () => {
  let kit: Kit;
  let was: Awaited<ReturnType<Kit['prisma']['organizerSettings']['findMany']>>;
  beforeAll(async () => {
    kit = await openStore();
    was = await kit.prisma.organizerSettings.findMany();
    await kit.prisma.organizerSettings.deleteMany();
    await kit.prisma.eventDraft.deleteMany();
  });
  afterAll(async () => {
    await kit.prisma.organizerSettings.deleteMany();
    await kit.prisma.eventDraft.deleteMany();
    for (const row of was) await kit.prisma.organizerSettings.create({ data: { ...row, data: row.data as object } });
    await kit.close();
  });

  async function form(method: 'post' | 'put' | 'patch', path: string, fields: Record<string, string>, status = 200, as = kit.organizer) {
    let ask = request(kit.app.getHttpServer())[method](`/api/v1/store/manage/${path}`).set('Authorization', `Bearer ${as}`);
    for (const [key, value] of Object.entries(fields)) ask = ask.field(key, value);
    const res = await ask;
    if (res.status !== status) throw new Error(`${path} gave ${res.status}: ${res.text.slice(0, 200)}`);
    return res.body.data ?? res.body.error;
  }
  const change = (part: object, status = 200, as?: string) => form('patch', 'settings', { payload: JSON.stringify(part) }, status, as);
  const settings = async (as = kit.organizer) => (await kit.call('get', '/store/manage/settings', { as })).data;
  const profile = (id: string, name: string, more = {}) => ({ saveProfile: { id, name, ...more } });
  const event = (title: string, pub: object = {}) => JSON.stringify({ title, cover: 'left out', pub: { organizer: 'Tavaro', site: '', ...pub } });

  it('starts empty and keeps what an admin sets, for everyone', async () => {
    expect(await settings()).toBeNull();
    await change({ org: { name: 'Lake Events', email: 'hello@example.com' }, refunds: { refunds: 'yes', refundDays: '5' }, coverFee: true, tax: { on: true, gstin: '29ABCDE1234F1ZW', rate: '18' } }, 200, kit.admin);
    expect(await settings()).toMatchObject({ org: { name: 'Lake Events', phone: '' }, refunds: { refundDays: '5' }, coverFee: true, tax: { on: true, exempt: false } });
  });

  it('lets only admins change the business settings, and nobody at the gate read them', async () => {
    await change({ coverFee: false }, 403);
    await change({ readySeen: true });
    expect(await settings()).toMatchObject({ coverFee: true, readySeen: true });
    await kit.call('get', '/store/manage/settings', { as: kit.gate, status: 403 });
    await change({ org: { name: 'x'.repeat(101) } }, 400, kit.admin);
    await form('patch', 'settings', { payload: 'nonsense' }, 400);
  });

  it('keeps organizer profiles, and never two with one name', async () => {
    await Promise.all([change(profile('a', 'Asha Arts', { phone: '98' })), change(profile('b', 'Bala Band'))]); // both at once, neither lost
    expect((await settings()).profiles.map((x: any) => x.name).sort()).toEqual(['Asha Arts', 'Bala Band', 'Tavaro']);
    await change(profile('c', 'asha arts'), 400);
    await change({ main: 'a' });
    await change({ removeProfile: 'a' });
    expect(await settings()).toMatchObject({ main: 'tavaro' });
    await change({ removeProfile: 'b' });
    await change({ removeProfile: 'tavaro' });
    expect((await settings()).profiles).toHaveLength(1); // the last one stays
  });

  it('saves drafts for the whole team', async () => {
    const made = await form('post', 'drafts', { data: event('Lake Day'), cover: 'data:image/jpeg;base64,AAAA' }, 201);
    await form('put', `drafts/${made.id}`, { version: '1', data: event('Lake Night') });
    const { draft } = await kit.call('get', `/store/manage/drafts/${made.id}`, { as: kit.admin });
    expect(draft).toMatchObject({ version: 2, cover: 'data:image/jpeg;base64,AAAA', data: { title: 'Lake Night', cover: '' } }); // the photo stays when it isn't sent
    expect(await kit.call('get', '/store/manage/drafts', { as: kit.admin })).toMatchObject([{ id: made.id, data: { title: 'Lake Night' }, by: expect.any(String) }]);
  });

  it('never writes over what someone else saved', async () => {
    const [{ id }] = await kit.call('get', '/store/manage/drafts', { as: kit.organizer });
    const said = await form('put', `drafts/${id}`, { version: '1', data: event('Older') }, 409, kit.admin);
    expect(said.message).toContain('Someone else');
    expect((await kit.call('get', `/store/manage/drafts/${id}`, { as: kit.admin })).draft.data.title).toBe('Lake Night');
  });

  it('follows an organizer who is renamed', async () => {
    const { id } = await form('post', 'drafts', { data: event('By Chitra', { organizer: 'Chitra' }) }, 201);
    await change(profile('c', 'Chitra'));
    await change(profile('c', 'Chitra & Co'));
    expect((await kit.call('get', `/store/manage/drafts/${id}`, { as: kit.organizer })).draft).toMatchObject({ version: 2, data: { pub: { organizer: 'Chitra & Co', site: '' } } });
    await kit.call('delete', `/store/manage/drafts/${id}`, { as: kit.organizer });
    await kit.call('delete', `/store/manage/drafts/${id}`, { as: kit.organizer, status: 404 });
  });

  it('finds unsent changes by the event they belong to, and refuses what is not a draft', async () => {
    const { id } = await form('post', 'drafts', { data: event('On sale', { site: 'on-sale' }) }, 201);
    expect((await kit.call('get', '/store/manage/events/on-sale/draft', { as: kit.organizer })).draft.id).toBe(id);
    expect((await kit.call('get', '/store/manage/events/other/draft', { as: kit.organizer })).draft).toBeNull();
    expect((await kit.call('get', '/store/manage/drafts', { as: kit.organizer })).map((x: any) => x.id)).not.toContain(id); // it is listed as an event
    await form('post', 'drafts', { data: '[]' }, 400);
    await form('post', 'drafts', { data: event('x'), cover: 'https://example.com/x.jpg' }, 400);
    await kit.call('get', `/store/manage/drafts/${id}`, { as: kit.gate, status: 403 });
  });
});
