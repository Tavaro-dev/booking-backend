import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/types/auth-user.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertGst } from './checks.js';
import { StoreService } from './store.service.js';

type Row = Record<string, unknown>;
const TEAM = { id: 'tavaro', name: 'Tavaro' };
const PROFILE = { id: 40, name: 100, logo: 400_000, bio: 1000, website: 300, instagram: 60, email: 100, person: 100, phone: 30, mail: 100, address: 300, gstin: 20, notes: 2000 };
const TAX = { gstin: 20, name: 100, rate: 10, mode: 10 };
const CHANGED = 'Someone else in your team changed this event while you had it open.';

const isRow = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
/** Keeps only the texts named in `most`, each no longer than its number. */
function texts(input: unknown, most: Record<string, number>): Row {
  const row = isRow(input) ? input : {};
  return Object.fromEntries(
    Object.entries(most).map(([key, max]) => {
      const value = typeof row[key] === 'string' ? row[key] : '';
      if (value.length > max) throw new BadRequestException('One of these is too long. Please shorten it.');
      return [key, value];
    }),
  );
}

/** What the team shares: its settings, and the events it is still writing. */
@Injectable()
export class WorkspaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: StoreService,
  ) {}

  private async team(user: AuthUser) {
    this.store.requireOrganizer(user);
    return this.store.organizerIdFor(user);
  }

  /** Null until the team saves something. */
  async settings(user: AuthUser) {
    const row = await this.prisma.organizerSettings.findUnique({ where: { organizerId: await this.team(user) } });
    return { data: row?.data ?? null };
  }

  /** Changes only the parts that are sent, on what is stored now, so two people can each change something at once. */
  async changeSettings(user: AuthUser, input: unknown) {
    const organizerId = await this.team(user);
    if (!isRow(input)) throw new BadRequestException('Please check the form.');
    const admin = ['org', 'refunds', 'coverFee', 'tax'].some((key) => key in input);
    if (admin && this.store.staffRole(user) !== 'admin') {
      throw new ForbiddenException('Only an admin can change these settings.');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.organizerSettings.upsert({ where: { organizerId }, create: { organizerId }, update: {} });
      await tx.$queryRaw`SELECT 1 FROM organizer_settings WHERE organizer_id = ${organizerId}::uuid FOR UPDATE`;
      const { data } = await tx.organizerSettings.findUniqueOrThrow({ where: { organizerId } });
      const next: Row = { ...(data as Row) };
      if ('org' in input) next.org = texts(input.org, { name: 100, email: 100, phone: 30, address: 300 });
      if ('refunds' in input) next.refunds = texts(input.refunds, { refunds: 10, refundDays: 5, review: 10 });
      if ('coverFee' in input) next.coverFee = input.coverFee === true;
      if ('tax' in input) {
        const tax = isRow(input.tax) ? input.tax : {};
        const row = texts(tax, TAX);
        const on = tax.on === true;
        const rate = String(row.rate).trim();
        const good = /^\d{1,3}(\.\d{1,2})?$/.test(rate) && Number(rate) > 0;
        if (on && !row.gstin) throw new BadRequestException('Enter your 15-character GSTIN.');
        if (on && !good) throw new BadRequestException('Enter a rate above 0 and up to 40.');
        assertGst(on ? String(row.gstin) : '', on ? Number(rate) : 0);
        // Every event copies these, so nothing in them can be left empty.
        next.tax = { ...row, rate: good && Number(rate) <= 40 ? rate : '18', mode: row.mode === 'include' ? 'include' : 'add', on, exempt: tax.exempt === true };
      }
      if ('readySeen' in input) next.readySeen = input.readySeen === true;

      let profiles = (Array.isArray(next.profiles) ? next.profiles : [TEAM]) as Row[];
      if ('saveProfile' in input) {
        const profile = texts(input.saveProfile, PROFILE);
        const name = String(profile.name).trim().toLowerCase();
        if (!profile.id || name.length < 2) throw new BadRequestException('Enter a name guests will know you by.');
        if (profiles.some((x) => x.id !== profile.id && String(x.name).toLowerCase() === name)) {
          throw new BadRequestException('Another organizer already has this name.');
        }
        const before = profiles.find((x) => x.id === profile.id);
        if (!before && profiles.length >= 100) throw new BadRequestException('You can have 100 organizers.');
        profiles = before ? profiles.map((x) => (x === before ? profile : x)) : [...profiles, profile];
        if (before && before.name !== profile.name) {
          // An event keeps its organizer by name, so the ones still being written follow.
          await tx.$executeRaw`
            UPDATE event_drafts SET data = jsonb_set(data, '{pub,organizer}', to_jsonb(${String(profile.name)}::text)), version = version + 1
            WHERE organizer_id = ${organizerId}::uuid AND lower(data->'pub'->>'organizer') = lower(${String(before.name)})`;
        }
      }
      if ('removeProfile' in input) {
        const left = profiles.filter((x) => x.id !== input.removeProfile);
        if (left.length) profiles = left; // every event needs an organizer, so the last one stays
      }
      if ('main' in input && profiles.some((x) => x.id === input.main)) next.main = input.main;
      if ('saveProfile' in input || 'removeProfile' in input || next.profiles) next.profiles = profiles;
      if (!profiles.some((x) => x.id === (next.main ?? TEAM.id))) next.main = profiles[0].id;
      await tx.organizerSettings.update({ where: { organizerId }, data: { data: next as Prisma.InputJsonValue } });
      return { data: next };
    });
  }

  /** Events that are not in the booking system yet, the last one touched first. */
  async drafts(user: AuthUser) {
    const rows = await this.prisma.eventDraft.findMany({
      where: { organizerId: await this.team(user), site: null },
      select: { id: true, data: true, updatedAt: true, updatedBy: { select: { firstName: true, lastName: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return rows.map(({ updatedBy, ...row }) => ({ ...row, by: updatedBy ? `${updatedBy.firstName} ${updatedBy.lastName}`.trim() : '' }));
  }

  /** One of them, or with `site` the unsent changes to an event in the booking system. Null when there are none. */
  async draft(user: AuthUser, by: { id: string } | { site: string }) {
    const row = await this.prisma.eventDraft.findFirst({
      where: { organizerId: await this.team(user), ...by },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, data: true, cover: true, version: true },
    });
    return row;
  }

  /** `cover` is left out while the photo stays the same. */
  async saveDraft(user: AuthUser, input: { id?: string; version?: number; data?: string; cover?: string }) {
    const organizerId = await this.team(user);
    let data: unknown;
    try {
      data = JSON.parse(input.data ?? '');
    } catch {
      throw new BadRequestException('Please check the event.');
    }
    if (!isRow(data) || typeof data.title !== 'string') throw new BadRequestException('Please check the event.');
    if (input.cover && !/^data:image\/[a-z]+;base64,/.test(input.cover)) throw new BadRequestException('Choose the cover photo again.');
    const site = isRow(data.pub) && typeof data.pub.site === 'string' && data.pub.site ? data.pub.site : null;
    const row = {
      site,
      data: { ...data, cover: '' } as Prisma.InputJsonValue,
      updatedById: user.id,
      ...(input.cover !== undefined && { cover: input.cover }),
    };
    if (!input.id) {
      if ((await this.prisma.eventDraft.count({ where: { organizerId, site: null } })) >= 200) {
        throw new BadRequestException('You have 200 unfinished events. Delete one you no longer need first.');
      }
      return this.prisma.eventDraft.create({ data: { ...row, organizerId }, select: { id: true, version: true } });
    }
    const { count } = await this.prisma.eventDraft.updateMany({
      where: { id: input.id, organizerId, version: input.version },
      data: { ...row, version: { increment: 1 } },
    });
    if (!count) throw new ConflictException(CHANGED);
    return { id: input.id, version: (input.version ?? 0) + 1 };
  }

  async deleteDraft(user: AuthUser, id: string) {
    const { count } = await this.prisma.eventDraft.deleteMany({ where: { id, organizerId: await this.team(user) } });
    if (!count) throw new NotFoundException('This event was already deleted.');
  }
}
