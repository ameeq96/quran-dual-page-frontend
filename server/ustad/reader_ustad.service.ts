import { createHash, randomBytes } from 'crypto';
import { isIP } from 'net';
import type { RequestHandler } from 'express';
import { DataSource, EntityManager, In, MoreThan, Not } from 'typeorm';
import { AppUser } from '../entities/app_user.entity.js';
import { Edition } from '../entities/edition.entity.js';
import { ReaderUstadLink } from '../entities/reader_ustad_link.entity.js';
import { ReaderUstadAssignment } from '../entities/reader_ustad_assignment.entity.js';
import { ReaderUstadSubmission } from '../entities/reader_ustad_submission.entity.js';
import { HttpError } from '../errors.js';
import { buildPaginatedResponse, normalizePagination } from '../common/pagination/pagination.js';

export type UstadActor = { userId: number };
export const USTAD_LIMITS = { maxClipBytes: 8 * 1024 * 1024, maxClipMillis: 60000, studentQuotaBytes: 100 * 1024 * 1024, retentionDays: 30 };
export const ustadId = () => randomBytes(16).toString('hex');
export function requireUstadId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new HttpError(400, 'Choose a valid lesson item.');
  return value;
}
export function ustadBody(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new HttpError(400, 'A valid private lesson request is required.');
  }
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, required = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || required && !value.trim()) {
    throw new HttpError(400, `Use ${required ? '1' : '0'} to ${max} characters.`);
  }
  return value.trim();
}
function editionKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const key = value.trim().toLowerCase();
  const lines = /^(\d+)_lines?$/.exec(key);
  const result = lines ? `${lines[1]}_lines` : key === 'kanzuliman' ? 'kanzul_iman' : key;
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(result) ? result : null;
}
function pagination(rawPage?: unknown, rawSize?: unknown) {
  for (const value of [rawPage, rawSize]) if (value !== undefined && (typeof value !== 'string' && typeof value !== 'number' || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 1000000)) throw new HttpError(400, 'Choose valid lesson pagination.');
  return normalizePagination(rawPage as string | number | undefined, rawSize as string | number | undefined);
}
export async function ustadOperation<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const item = error as { code?: string; driverError?: { code?: string } } | null;
    if ((item?.driverError?.code ?? item?.code) === 'ER_NO_SUCH_TABLE') {
      throw new HttpError(503, 'Private lessons are not available on this server yet.');
    }
    throw error;
  }
}
export function ustadTransportAddress(socketAddress: string | undefined, forwarded: string | undefined) {
  const address = socketAddress ?? 'unknown';
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
    const chain = forwarded?.split(',');
    const nearest = chain?.[chain.length - 1]?.trim();
    if (nearest && isIP(nearest)) return nearest;
  }
  return address;
}
export function createUstadRequestGuard(): RequestHandler {
  const windows = new Map<string, { until: number; count: number }>();
  let global = { until: 0, count: 0 };
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const now = Date.now();
    if (global.until <= now) global = { until: now + 60000, count: 0 };
    for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
    const device = req.get('X-Reader-Device-Id') ?? '';
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(device) || !/^Bearer [A-Za-z0-9_-]{43}$/i.test(req.get('authorization') ?? '')) {
      next(new HttpError(401, 'Sign in to your registered reader account.')); return;
    }
    const key = ustadTransportAddress(req.socket.remoteAddress, req.get('x-forwarded-for'));
    const entry = windows.get(key) ?? { until: now + 60000, count: 0 };
    if (global.count >= 300 || entry.count >= 80 || !windows.has(key) && windows.size >= 2048) {
      res.setHeader('Retry-After', '60'); next(new HttpError(429, 'Too many private lesson requests. Try again shortly.')); return;
    }
    global.count++; entry.count++; windows.set(key, entry);
    if (['POST', 'PATCH'].includes(req.method) && !req.is('application/json') &&
        !(req.method === 'POST' && /^\/assignments\/[a-f0-9]{32}\/submissions\/?$/.test(req.path) && req.is('multipart/form-data'))) {
      next(new HttpError(415, 'Use JSON or a supported lesson recording upload.')); return;
    }
    next();
  };
}

export class ReaderUstadService {
  private readonly actorWindows = new Map<number, { until: number; count: number }>();
  constructor(readonly data: DataSource, readonly now: () => Date = () => new Date()) {}
  admitActor(actor: UstadActor) {
    const now = this.now().getTime();
    for (const [id, window] of this.actorWindows) if (window.until <= now) this.actorWindows.delete(id);
    const window = this.actorWindows.get(actor.userId) ?? { until: now + 60000, count: 0 };
    if (window.count >= 40 || !this.actorWindows.has(actor.userId) && this.actorWindows.size >= 2048) throw new HttpError(429, 'Too many private lesson requests. Try again shortly.');
    window.count++; this.actorWindows.set(actor.userId, window);
  }
  private role(actor: UstadActor, link: ReaderUstadLink): 'teacher' | 'student' {
    return actor.userId === link.teacherId ? 'teacher' : 'student';
  }
  private linkView(actor: UstadActor, link: ReaderUstadLink) {
    return { id: link.id, role: this.role(actor, link), teacherName: link.teacherName, studentName: link.studentName,
      status: link.status, createdAt: link.createdAt.toISOString(), expiresAt: link.expiresAt.toISOString(), acceptedAt: link.acceptedAt?.toISOString() ?? null };
  }
  submissionView(row: ReaderUstadSubmission) {
    return { id: row.id, assignmentId: row.assignmentId, clientUploadId: row.clientUploadId, createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(), mimeType: row.mimeType, bytes: row.bytes, durationMillis: row.durationMillis,
      durationVerified: false as const, feedbackStatus: row.feedbackStatus, feedbackNote: row.feedbackNote,
      reviewedAt: row.reviewedAt?.toISOString() ?? null, deliveryState: row.state, deleted: row.state !== 'ready' || row.expiresAt.getTime() <= this.now().getTime() };
  }
  private assignmentView(actor: UstadActor, row: ReaderUstadAssignment, link: ReaderUstadLink, submissions: ReaderUstadSubmission[] = [], submissionCount = submissions.length) {
    return { id: row.id, linkId: row.linkId, clientRequestId: row.clientRequestId, role: this.role(actor, link),
      teacherName: link.teacherName, studentName: link.studentName, kind: row.kind, editionKey: row.editionKey,
      startPage: row.startPage, endPage: row.endPage, title: row.title, instructions: row.instructions,
      dueAt: row.dueAt?.toISOString() ?? null, status: row.status, createdAt: row.createdAt.toISOString(),
      submissions: submissions.slice(0, 20).map((item) => this.submissionView(item)), hasMoreSubmissions: submissionCount > Math.min(submissions.length, 20) };
  }
  private async lockActor(manager: EntityManager, actor: UstadActor) {
    const user = await manager.getRepository(AppUser).findOne({ where: { id: actor.userId }, lock: { mode: 'pessimistic_write' } });
    if (!user?.active) throw new HttpError(401, 'This reader account is unavailable.');
  }
  async linkFor(actor: UstadActor, rawId: unknown, role?: 'teacher' | 'student', active = false, manager = this.data.manager) {
    const id = requireUstadId(rawId);
    const link = await manager.getRepository(ReaderUstadLink).findOne({ where: { id },
      ...(manager.queryRunner?.isTransactionActive ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!link || actor.userId !== link.teacherId && actor.userId !== link.studentId) throw new HttpError(404, 'Private lesson not found.');
    if (role && this.role(actor, link) !== role || active && link.status !== 'active') throw new HttpError(403, 'This lesson action is not permitted.');
    return link;
  }
  async assignmentFor(actor: UstadActor, rawId: unknown, role?: 'teacher' | 'student', active = false, manager = this.data.manager) {
    const row = await manager.getRepository(ReaderUstadAssignment).findOne({ where: { id: requireUstadId(rawId) } });
    if (!row) throw new HttpError(404, 'Assignment not found.');
    const link = await this.linkFor(actor, row.linkId, role, active, manager);
    if (this.role(actor, link) === 'teacher' && link.status !== 'active' || active && row.status !== 'assigned') {
      throw new HttpError(403, 'This assignment is no longer shared.');
    }
    return { row, link };
  }
  async submissionFor(actor: UstadActor, rawId: unknown, manager = this.data.manager) {
    const row = await manager.getRepository(ReaderUstadSubmission).findOne({ where: { id: requireUstadId(rawId) } });
    if (!row) throw new HttpError(404, 'Recording not found.');
    const assignment = await this.assignmentFor(actor, row.assignmentId, undefined, false, manager);
    return { ...assignment, submission: row };
  }
  async links(actor: UstadActor, rawPage?: unknown, rawSize?: unknown) {
    const { page, pageSize, skip, take } = pagination(rawPage, rawSize);
    return ustadOperation(async () => {
      const [links, total] = await this.data.getRepository(ReaderUstadLink).findAndCount({ where: [{ teacherId: actor.userId }, { studentId: actor.userId }], order: { createdAt: 'DESC', id: 'DESC' }, skip, take });
      const usage = await this.data.getRepository(ReaderUstadSubmission).sum('bytes', { studentId: actor.userId, state: Not('deleted') });
      return { success: true, links: links.map((link) => this.linkView(actor, link)), limits: USTAD_LIMITS, usageBytes: Number(usage ?? 0), meta: buildPaginatedResponse([], total, page, pageSize).meta };
    });
  }
  async createInvite(actor: UstadActor, payload: unknown) {
    const input = ustadBody(payload, ['teacherName']);
    const teacherName = text(input.teacherName, 80, true);
    return ustadOperation(() => this.data.transaction(async (manager) => {
      await this.lockActor(manager, actor);
      const repo = manager.getRepository(ReaderUstadLink);
      if (await repo.count({ where: { teacherId: actor.userId, status: 'pending', expiresAt: MoreThan(this.now()) } }) >= 10 ||
          await repo.count({ where: { teacherId: actor.userId, status: 'active' } }) >= 50) throw new HttpError(429, 'Close an older invitation or lesson first.');
      const code = randomBytes(32).toString('base64url');
      const row = await repo.save(repo.create({ id: ustadId(), teacherId: actor.userId, studentId: null, teacherName, studentName: null,
        inviteHash: createHash('sha256').update(code).digest('hex'), status: 'pending', createdAt: this.now(),
        expiresAt: new Date(this.now().getTime() + 24 * 60 * 60000), acceptedAt: null, revokedAt: null }));
      return { success: true, invite: { id: row.id, code, teacherName, expiresAt: row.expiresAt.toISOString() } };
    }));
  }
  private inviteCode(payload: unknown, extra: string[] = []) {
    const body = ustadBody(payload, ['code', ...extra]);
    if (typeof body.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.code)) throw new HttpError(400, 'Enter a valid private invitation.');
    return { body, hash: createHash('sha256').update(body.code).digest('hex') };
  }
  async previewInvite(actor: UstadActor, payload: unknown) {
    const { hash } = this.inviteCode(payload);
    return ustadOperation(async () => {
      const row = await this.data.getRepository(ReaderUstadLink).findOne({ where: { inviteHash: hash } });
      if (!row || row.status !== 'pending' || row.expiresAt.getTime() <= this.now().getTime()) throw new HttpError(404, 'Invitation unavailable or expired.');
      if (row.teacherId === actor.userId) throw new HttpError(403, 'The student must use their own reader account.');
      return { success: true, invite: { teacherName: row.teacherName, expiresAt: row.expiresAt.toISOString() } };
    });
  }
  async acceptInvite(actor: UstadActor, payload: unknown) {
    const { body, hash } = this.inviteCode(payload, ['studentName', 'consent']);
    const studentName = text(body.studentName, 80, true);
    if (body.consent !== true) throw new HttpError(400, 'Accept the private sharing invitation explicitly.');
    return ustadOperation(async () => {
      const invitation = await this.data.getRepository(ReaderUstadLink).findOne({ where: { inviteHash: hash } });
      if (!invitation) throw new HttpError(409, 'Invitation unavailable, expired or already accepted.');
      return this.data.transaction(async (manager) => {
        for (const userId of [...new Set([actor.userId, invitation.teacherId])].sort((left, right) => left - right)) {
          await this.lockActor(manager, { userId });
        }
        const repo = manager.getRepository(ReaderUstadLink);
        const row = await repo.findOne({ where: { inviteHash: hash }, lock: { mode: 'pessimistic_write' } });
        if (row?.status === 'active' && row.studentId === actor.userId) return { success: true, link: this.linkView(actor, row) };
        if (!row || row.teacherId !== invitation.teacherId || row.status !== 'pending' || row.expiresAt.getTime() <= this.now().getTime()) throw new HttpError(409, 'Invitation unavailable, expired or already accepted.');
        if (row.teacherId === actor.userId) throw new HttpError(403, 'The student must use their own reader account.');
        if (await repo.count({ where: { studentId: actor.userId, status: 'active' } }) >= 50 ||
            await repo.count({ where: { teacherId: row.teacherId, status: 'active' } }) >= 50) throw new HttpError(429, 'Close an older lesson first.');
        row.studentId = actor.userId; row.studentName = studentName; row.status = 'active'; row.acceptedAt = this.now();
        await repo.save(row);
        return { success: true, link: this.linkView(actor, row) };
      });
    });
  }
  async revoke(actor: UstadActor, id: unknown) {
    return ustadOperation(() => this.data.transaction(async (manager) => {
      const link = await this.linkFor(actor, id, undefined, false, manager);
      if (link.status !== 'revoked') await manager.getRepository(ReaderUstadLink).update({ id: link.id }, { status: 'revoked', revokedAt: this.now() });
      await manager.getRepository(ReaderUstadSubmission).update({ linkId: link.id, state: 'uploading' }, { state: 'deleting' });
      return { success: true };
    }));
  }
  async assignments(actor: UstadActor, rawLink?: unknown, rawPage?: unknown, rawSize?: unknown) {
    const { page, pageSize, skip, take } = pagination(rawPage, rawSize);
    const linkId = rawLink === undefined ? undefined : requireUstadId(rawLink);
    return ustadOperation(async () => {
      const query = this.data.getRepository(ReaderUstadAssignment).createQueryBuilder('a').innerJoin(ReaderUstadLink, 'l', 'l.id = a.linkId')
        .where('(l.studentId = :actor OR (l.teacherId = :actor AND l.status = :active))', { actor: actor.userId, active: 'active' });
      if (linkId) query.andWhere('a.linkId = :linkId', { linkId });
      const [rows, total] = await query.orderBy('a.createdAt', 'DESC').addOrderBy('a.id', 'DESC').skip(skip).take(take).getManyAndCount();
      const links = rows.length ? await this.data.getRepository(ReaderUstadLink).find({ where: { id: In(rows.map((row) => row.linkId)) } }) : [];
      const ids = rows.map((row) => row.id);
      const clips = ids.length ? await this.data.getRepository(ReaderUstadSubmission).find({ where: { assignmentId: In(ids), state: 'ready', expiresAt: MoreThan(this.now()) }, order: { createdAt: 'DESC', id: 'DESC' }, take: 2000 }) : [];
      const counts: { assignmentId: string; total: string }[] = ids.length ? await this.data.getRepository(ReaderUstadSubmission).createQueryBuilder('s')
        .select('s.assignmentId', 'assignmentId').addSelect('COUNT(*)', 'total').where('s.assignmentId IN (:...ids)', { ids })
        .andWhere('s.state = :state', { state: 'ready' }).andWhere('s.expiresAt > :now', { now: this.now() }).groupBy('s.assignmentId').getRawMany() : [];
      return { success: true, assignments: rows.map((row) => this.assignmentView(actor, row, links.find((link) => link.id === row.linkId)!, clips.filter((clip) => clip.assignmentId === row.id), Number(counts.find((item) => item.assignmentId === row.id)?.total ?? 0))),
        meta: buildPaginatedResponse([], total, page, pageSize).meta };
    });
  }
  async submissions(actor: UstadActor, rawAssignment?: unknown, rawPage?: unknown, rawSize?: unknown) {
    const { page, pageSize, skip, take } = pagination(rawPage, rawSize);
    const assignmentId = rawAssignment === undefined ? undefined : requireUstadId(rawAssignment);
    return ustadOperation(async () => {
      const query = this.data.getRepository(ReaderUstadSubmission).createQueryBuilder('s')
        .innerJoin(ReaderUstadAssignment, 'a', 'a.id = s.assignmentId').innerJoin(ReaderUstadLink, 'l', 'l.id = s.linkId AND l.id = a.linkId')
        .where('((s.studentId = :actor AND l.studentId = :actor AND s.state != :deleted) OR (l.teacherId = :actor AND l.status = :active AND s.state = :ready AND s.expiresAt > :now))',
          { actor: actor.userId, deleted: 'deleted', active: 'active', ready: 'ready', now: this.now() });
      if (assignmentId) query.andWhere('s.assignmentId = :assignmentId', { assignmentId });
      const [rows, total] = await query.orderBy('s.createdAt', 'DESC').addOrderBy('s.id', 'DESC').skip(skip).take(take).getManyAndCount();
      const assignments = rows.length ? await this.data.getRepository(ReaderUstadAssignment).find({ where: { id: In(rows.map((row) => row.assignmentId)) } }) : [];
      const links = rows.length ? await this.data.getRepository(ReaderUstadLink).find({ where: { id: In(rows.map((row) => row.linkId)) } }) : [];
      return { success: true, submissions: rows.map((row) => {
        const assignment = assignments.find((item) => item.id === row.assignmentId)!;
        const link = links.find((item) => item.id === row.linkId)!;
        return { ...this.submissionView(row), assignmentTitle: assignment.title, linkId: row.linkId, role: this.role(actor, link), teacherName: link.teacherName, studentName: link.studentName };
      }), meta: buildPaginatedResponse([], total, page, pageSize).meta };
    });
  }
  async createAssignment(actor: UstadActor, rawLink: unknown, payload: unknown) {
    const input = ustadBody(payload, ['clientRequestId', 'kind', 'editionKey', 'startPage', 'endPage', 'title', 'instructions', 'dueAt']);
    const clientRequestId = requireUstadId(input.clientRequestId);
    const edition = editionKey(input.editionKey);
    if (typeof input.kind !== 'string' || !['sabaq', 'sabqi', 'manzil'].includes(input.kind) || !edition ||
        typeof input.startPage !== 'number' || !Number.isInteger(input.startPage) || input.startPage < 1 ||
        typeof input.endPage !== 'number' || !Number.isInteger(input.endPage) || input.endPage < input.startPage || input.endPage > 10000) {
      throw new HttpError(400, 'Choose a valid lesson type, edition and page range.');
    }
    const dueAt = input.dueAt == null ? null : typeof input.dueAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(input.dueAt) ? new Date(input.dueAt) : new Date(NaN);
    if (dueAt && !Number.isFinite(dueAt.getTime())) throw new HttpError(400, 'Choose a valid UTC due date.');
    const values = { clientRequestId, kind: input.kind as ReaderUstadAssignment['kind'], editionKey: edition,
      startPage: input.startPage, endPage: input.endPage, title: text(input.title, 120, true), instructions: text(input.instructions, 1000), dueAt };
    return ustadOperation(() => this.data.transaction(async (manager) => {
      const link = await this.linkFor(actor, rawLink, 'teacher', true, manager);
      const repo = manager.getRepository(ReaderUstadAssignment);
      const old = await repo.findOne({ where: { linkId: link.id, clientRequestId } });
      if (old) {
        if (Object.entries(values).some(([key, value]) => key === 'dueAt' ? old.dueAt?.getTime() !== dueAt?.getTime() : old[key as keyof ReaderUstadAssignment] !== value)) {
          throw new HttpError(409, 'This assignment identifier was used for different lesson content.');
        }
        return { success: true, assignment: this.assignmentView(actor, old, link) };
      }
      const editions = await manager.getRepository(Edition).find({ select: { key: true } });
      if (!editions.some((item) => editionKey(item.key) === edition)) throw new HttpError(400, 'Choose a known Quran edition.');
      if (await repo.count({ where: { linkId: link.id, status: 'assigned' } }) >= 200) throw new HttpError(429, 'Cancel an older assignment first.');
      const row = await repo.save(repo.create({ ...values, id: ustadId(), linkId: link.id, status: 'assigned', createdAt: this.now() }));
      return { success: true, assignment: this.assignmentView(actor, row, link) };
    }));
  }
  async cancelAssignment(actor: UstadActor, id: unknown) {
    return ustadOperation(() => this.data.transaction(async (manager) => {
      const { row } = await this.assignmentFor(actor, id, 'teacher', false, manager);
      await manager.getRepository(ReaderUstadAssignment).update({ id: row.id }, { status: 'cancelled' });
      await manager.getRepository(ReaderUstadSubmission).update({ assignmentId: row.id, state: 'uploading' }, { state: 'deleting' });
      return { success: true };
    }));
  }
  async feedback(actor: UstadActor, id: unknown, payload: unknown) {
    const input = ustadBody(payload, ['status', 'note']);
    if (input.status !== 'complete' && input.status !== 'repeat') throw new HttpError(400, 'Choose Complete or Repeat.');
    const status = input.status;
    const note = text(input.note, 1000);
    return ustadOperation(() => this.data.transaction(async (manager) => {
      let submission = await manager.getRepository(ReaderUstadSubmission).findOne({ where: { id: requireUstadId(id) } });
      if (!submission) throw new HttpError(404, 'Recording not found.');
      await this.assignmentFor(actor, submission.assignmentId, 'teacher', false, manager);
      submission = await manager.getRepository(ReaderUstadSubmission).findOne({ where: { id: submission.id }, lock: { mode: 'pessimistic_write' } });
      if (!submission) throw new HttpError(404, 'Recording not found.');
      if (submission.state !== 'ready' || submission.expiresAt.getTime() <= this.now().getTime()) throw new HttpError(404, 'Recording unavailable or expired.');
      await manager.getRepository(ReaderUstadSubmission).update({ id: submission.id, state: 'ready' }, { feedbackStatus: status, feedbackNote: note, reviewedAt: this.now() });
      return { success: true, submission: this.submissionView({ ...submission, feedbackStatus: status, feedbackNote: note, reviewedAt: this.now() }) };
    }));
  }
  async deleteSubmission(actor: UstadActor, id: unknown) {
    return ustadOperation(() => this.data.transaction(async (manager) => {
      const item = await this.submissionFor(actor, id, manager);
      if (item.submission.studentId !== actor.userId) throw new HttpError(403, 'Only the student can delete their recording.');
      await manager.getRepository(ReaderUstadSubmission).update({ id: item.submission.id, state: Not('deleted') }, { state: 'deleting' });
      return { success: true };
    }));
  }
  async deleteLinkData(actor: UstadActor, id: unknown) {
    return ustadOperation(() => this.data.transaction(async (manager) => {
      const link = await this.linkFor(actor, id, 'student', false, manager);
      await manager.getRepository(ReaderUstadLink).update({ id: link.id }, { status: 'revoked', revokedAt: this.now() });
      await manager.getRepository(ReaderUstadSubmission).update({ linkId: link.id, studentId: actor.userId, state: Not('deleted') }, { state: 'deleting' });
      return { success: true };
    }));
  }
}
