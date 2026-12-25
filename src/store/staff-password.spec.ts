import { StoreService } from './store.service.js';

const admin = { id: 'a1', roles: ['ADMIN'], organizerIds: [] };

/** `role` is the role of the person being reset, or null when nobody on the team has that id. */
function team(role: string | null) {
  const update = vi.fn().mockResolvedValue(undefined);
  const revokeAllForUser = vi.fn(() => Promise.resolve());
  const audit = vi.fn(() => Promise.resolve());
  const store = Object.create(StoreService.prototype) as StoreService;
  Object.assign(store, {
    organizerIdFor: () => Promise.resolve('o1'),
    prisma: { user: { findFirst: () => Promise.resolve(role && { roles: [{ role: { name: role } }] }), update } },
    passwords: { hash: (password: string) => Promise.resolve(`hashed ${password}`) },
    sessions: { revokeAllForUser },
    audit,
  });
  return { store, update, revokeAllForUser, audit };
}

describe('giving a team member a new password', () => {
  it('stores it, lifts the lock and signs them out everywhere', async () => {
    const { store, update, revokeAllForUser, audit } = team('GATE_STAFF');
    const { password } = await store.resetStaffPassword(admin as never, 'u1');
    expect(password).toMatch(/^[\w-]{16}$/);
    expect(update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { passwordHash: `hashed ${password}`, failedLogins: 0, lockedUntil: null } });
    expect(revokeAllForUser).toHaveBeenCalledWith('u1');
    expect(JSON.stringify(audit.mock.calls)).not.toContain(password);
  });

  it.each([
    ['organizers', { ...admin, roles: ['ORGANIZER'] }, 'u1', 'GATE_STAFF', 403],
    ['gate staff', { ...admin, roles: ['GATE_STAFF'] }, 'u1', 'GATE_STAFF', 403],
    ['an admin on their own account', admin, 'a1', 'ADMIN', 400],
    ['someone who is not on the team', admin, 'u1', null, 404],
    ['an admin on a super admin', admin, 'u1', 'SUPER_ADMIN', 403],
  ])('refuses %s', async (_, actor, id, role, status) => {
    const { store, update } = team(role);
    await expect(store.resetStaffPassword(actor as never, id)).rejects.toMatchObject({ status });
    expect(update).not.toHaveBeenCalled();
  });
});
