import type { Role } from '@tripflix/contracts';
import type { Db } from '@tripflix/db';
import { OutboxWriter } from '@tripflix/outbox';
import { and, asc, inArray, count, desc, eq, gt, ilike, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  accessOutboxEvents,
  auditLogs,
  emailVerifications,
  passwordResets,
  registrationChallenges,
  serviceClients,
  sessions,
  userIdentities,
  users,
  type ServiceClientRow,
  type SessionRow,
  type UserRow,
} from '../../db/schema/index.js';
import type {
  AccessOutbox,
  AccessStore,
  AuditEntry,
  AuditLog,
  NewSession,
  OneTimeTokenRepository,
  ProfilePatch,
  PublicUserSearchOptions,
  RegistrationChallenge,
  RegistrationChallengeRepository,
  SessionRecord,
  SessionRepository,
  ServiceClientRecord,
  ServiceClientRepository,
  SessionRotation,
  IdentityProvider,
  UserIdentityRepository,
  NewUser,
  UserRecord,
  UserRepository,
} from '../application/ports.js';
import { VIETNAMESE_TRANSLATE_FROM, VIETNAMESE_TRANSLATE_TO } from '../../account/domain/name-search.js';
import { pickFreeUsername } from '../../account/domain/username.js';

const mapUserRow = (row: UserRow): UserRecord => ({
  id: row.id,
  email: row.email,
  passwordHash: row.passwordHash,
  displayName: row.displayName,
  username: row.username,
  role: row.role as Role,
  status: row.status as UserRecord['status'],
  createdAt: row.createdAt,
  emailVerifiedAt: row.emailVerifiedAt,
  personal: {
    phone: row.phone,
    dateOfBirth: row.dateOfBirth,
    gender: row.gender as UserRecord['personal']['gender'],
    nationality: row.nationality,
    travelPreferences: row.travelPreferences,
  },
  avatarUrl: row.avatarUrl,
  avatarSource: row.avatarSource as UserRecord['avatarSource'],
  avatarDecor: row.avatarDecor,
});

// Mỗi lần va chạm có ít nhất một request thắng, nên n request cùng tên cùng lúc cần tối đa n lần thử.
const MAX_USERNAME_ATTEMPTS = 10;

/** Lỗi unique của Postgres (23505); drizzle có thể bọc lỗi gốc trong cause. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; typeof e === 'object' && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

const mapSessionRow = (row: SessionRow): SessionRecord => ({
  id: row.id,
  userId: row.userId,
  refreshTokenHash: row.refreshTokenHash,
  previousTokenHash: row.previousTokenHash,
  rotatedAt: row.rotatedAt,
  expiresAt: row.expiresAt,
  deviceName: row.deviceName,
  createdAt: row.createdAt,
});

class DrizzleUserRepository implements UserRepository {
  constructor(private readonly getDb: () => Db) {}

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async findByEmail(email: string) {
    const [row] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    return row ? mapUserRow(row) : null;
  }

  async findById(id: string) {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return row ? mapUserRow(row) : null;
  }

  async findByIds(ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await this.db.select().from(users).where(inArray(users.id, ids));
    return rows.map(mapUserRow);
  }

  async findDisplayNamesByIds(ids: string[]) {
    if (ids.length === 0) return [];
    return this.db.select({ id: users.id, displayName: users.displayName }).from(users).where(inArray(users.id, ids));
  }

  async findPublicAuthorsByIds(ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({ id: users.id, displayName: users.displayName, username: users.username, avatarUrl: users.avatarUrl, status: users.status })
      .from(users)
      .where(inArray(users.id, ids));
    return rows.map((row) => ({ ...row, status: row.status as UserRecord['status'] }));
  }

  async findContactsByIds(ids: string[]) {
    if (ids.length === 0) return [];
    return this.db
      .select({ id: users.id, displayName: users.displayName, email: users.email, createdAt: users.createdAt })
      .from(users)
      .where(inArray(users.id, ids));
  }

  async lockById(id: string) {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).for('no key update');
    return row ? mapUserRow(row) : null;
  }

  async findTakenUsernames(candidates: string[]) {
    if (candidates.length === 0) return new Set<string>();
    const rows = await this.db.select({ username: users.username }).from(users).where(inArray(users.username, candidates));
    return new Set(rows.map((r) => r.username));
  }

  async insert({ personal, terms, avatar, username, ...user }: NewUser) {
    const values = { ...user, ...personal, ...avatar, termsVersion: terms?.version, termsAcceptedAt: terms?.acceptedAt };
    // Không chỉ định cột xung đột: trùng email hay trùng username đều trả rỗng, không làm hỏng transaction đang mở.
    const tryInsert = async (name: string) => {
      const [row] = await this.db.insert(users).values({ ...values, username: name }).onConflictDoNothing().returning();
      return row ? mapUserRow(row) : null;
    };
    if (username) return tryInsert(username);
    for (let attempt = 0; attempt < MAX_USERNAME_ATTEMPTS; attempt += 1) {
      const created = await tryInsert(await pickFreeUsername(user.displayName, (c) => this.findTakenUsernames(c)));
      if (created) return created;
      if (await this.findByEmail(user.email)) return null;
    }
    throw new Error(`Không sinh được username còn trống sau ${MAX_USERNAME_ATTEMPTS} lần thử`);
  }

  async listStaff() {
    const rows = await this.db.select().from(users).where(ne(users.role, 'member')).orderBy(asc(users.createdAt));
    return rows.map(mapUserRow);
  }

  async search({ query, limit, offset }: { query?: string | undefined; limit: number; offset: number }) {
    // Thoát % _ \ trong từ khoá để ILIKE so đúng chữ người dùng gõ.
    const pattern = query ? `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
    const where = pattern ? or(ilike(users.email, pattern), ilike(users.displayName, pattern)) : undefined;
    const [rows, [counted]] = await Promise.all([
      this.db.select().from(users).where(where).orderBy(desc(users.createdAt)).limit(limit).offset(offset),
      this.db.select({ total: count() }).from(users).where(where),
    ]);
    return { items: rows.map(mapUserRow), total: counted?.total ?? 0 };
  }

  async searchPublic({ query, bornOnOrBefore, limit, offset }: PublicUserSearchOptions) {
    // shortcut: quét tuần tự bảng users (đủ cho pilot vài nghìn tài khoản); lớn hơn thì thêm cột tên đã bỏ dấu + index trigram.
    const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
    const pattern = `%${escapeLike(query)}%`;
    const usernamePrefix = `${escapeLike(query.replace(/^@/, ''))}%`;
    const foldedName = sql`translate(lower(${users.displayName}), ${VIETNAMESE_TRANSLATE_FROM}, ${VIETNAMESE_TRANSLATE_TO})`;
    const rows = await this.db
      .select()
      .from(users)
      .where(
        and(
          eq(users.status, 'active'),
          eq(users.role, 'member'),
          isNotNull(users.emailVerifiedAt),
          or(isNull(users.dateOfBirth), lte(users.dateOfBirth, bornOnOrBefore)),
          // Ghi rõ ESCAPE (gửi dạng tham số): không dựa vào mặc định riêng của PostgreSQL.
          or(
            sql`${foldedName} like ${pattern} escape ${'\\'}`,
            sql`${users.username} like ${usernamePrefix} escape ${'\\'}`,
          ),
        ),
      )
      .orderBy(asc(users.displayName), asc(users.id))
      .limit(limit)
      .offset(offset);
    return rows.map(mapUserRow);
  }

  async updateRole(id: string, role: UserRecord['role']) {
    const [row] = await this.db.update(users).set({ role, extraAdminModules: null, updatedAt: new Date() }).where(eq(users.id, id)).returning();
    return row ? mapUserRow(row) : null;
  }

  async updateStatus(id: string, status: UserRecord['status']) {
    return this.patch(id, { status, moderationLockSource: null });
  }

  async updateProfile(id: string, patch: ProfilePatch) {
    return this.patch(id, patch);
  }

  async updatePasswordHash(id: string, passwordHash: string | null) {
    return this.patch(id, { passwordHash });
  }

  async replacePasswordHash(id: string, currentHash: string, newHash: string) {
    const rows = await this.db
      .update(users)
      .set({ passwordHash: newHash, updatedAt: new Date() })
      .where(and(eq(users.id, id), eq(users.passwordHash, currentHash)))
      .returning({ id: users.id });
    return rows.length > 0;
  }

  async updateAvatar(id: string, avatar: Pick<UserRecord, 'avatarUrl' | 'avatarSource'>) {
    return this.patch(id, avatar);
  }

  async updateAvatarDecor(id: string, avatarDecor: UserRecord['avatarDecor']) {
    return this.patch(id, { avatarDecor });
  }

  async updateUsername(id: string, username: string) {
    try {
      return await this.patch(id, { username });
    } catch (err) {
      // Request khác vừa lấy tên này. Transaction đang mở sẽ rollback vì use case báo lỗi cho người dùng.
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  async markEmailVerified(id: string, at: Date) {
    // coalesce: đã xác thực rồi thì giữ mốc đầu tiên, không đổi updated_at vô ích.
    const [row] = await this.db
      .update(users)
      .set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${at.toISOString()}::timestamptz)` })
      .where(eq(users.id, id))
      .returning();
    return row ? mapUserRow(row) : null;
  }

  private async patch(
    id: string,
    values: Partial<
      Pick<UserRow, 'status' | 'moderationLockSource' | 'displayName' | 'username' | 'passwordHash' | 'phone' | 'dateOfBirth' | 'gender' | 'nationality' | 'travelPreferences' | 'avatarUrl' | 'avatarSource' | 'avatarDecor'>
    >,
  ) {
    const [row] = await this.db.update(users).set({ ...values, updatedAt: new Date() }).where(eq(users.id, id)).returning();
    return row ? mapUserRow(row) : null;
  }
}

class DrizzleSessionRepository implements SessionRepository {
  constructor(private readonly getDb: () => Db) {}

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async insert(session: NewSession) {
    const [row] = await this.db.insert(sessions).values(session).returning();
    if (!row) throw new Error('Không tạo được phiên đăng nhập');
    return mapSessionRow(row);
  }

  async findByTokenHash(hash: string) {
    const [row] = await this.db
      .select()
      .from(sessions)
      .where(or(eq(sessions.refreshTokenHash, hash), eq(sessions.previousTokenHash, hash)))
      .limit(1);
    return row ? mapSessionRow(row) : null;
  }

  async rotate(id: string, expectedCurrentHash: string, next: SessionRotation) {
    const rows = await this.db
      .update(sessions)
      .set(next)
      .where(and(eq(sessions.id, id), eq(sessions.refreshTokenHash, expectedCurrentHash)))
      .returning({ id: sessions.id });
    return rows.length > 0;
  }

  async delete(id: string) {
    const rows = await this.db.delete(sessions).where(eq(sessions.id, id)).returning({ id: sessions.id });
    return rows.length > 0;
  }

  async deleteByUser(userId: string, exceptId?: string) {
    const where = exceptId ? and(eq(sessions.userId, userId), ne(sessions.id, exceptId)) : eq(sessions.userId, userId);
    const rows = await this.db.delete(sessions).where(where).returning({ id: sessions.id });
    return rows.map((r) => r.id);
  }

  async deleteOwned(id: string, userId: string) {
    const rows = await this.db
      .delete(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.userId, userId)))
      .returning({ id: sessions.id });
    return rows.length > 0;
  }

  async listActiveByUser(userId: string, now: Date) {
    return this.db
      .select({
        id: sessions.id,
        deviceName: sessions.deviceName,
        userAgent: sessions.userAgent,
        createdAt: sessions.createdAt,
        lastUsedAt: sessions.lastUsedAt,
      })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastUsedAt));
  }

  async deleteExpired(before: Date) {
    // Có idx_sessions_expires_at nên không quét cả bảng.
    const rows = await this.db.delete(sessions).where(lt(sessions.expiresAt, before)).returning({ id: sessions.id });
    return rows.length;
  }
}

const mapServiceClientRow = (row: ServiceClientRow): ServiceClientRecord => ({ ...row });

class DrizzleServiceClientRepository implements ServiceClientRepository {
  constructor(private readonly getDb: () => Db) {}

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async findById(clientId: string) {
    const [row] = await this.db.select().from(serviceClients).where(eq(serviceClients.clientId, clientId)).limit(1);
    return row ? mapServiceClientRow(row) : null;
  }

  async insert(client: Pick<ServiceClientRecord, 'clientId' | 'secretHash' | 'allowedAudiences'>) {
    const [row] = await this.db.insert(serviceClients).values(client).onConflictDoNothing().returning();
    return row ? mapServiceClientRow(row) : null;
  }

  async disable(clientId: string, at: Date) {
    const rows = await this.db
      .update(serviceClients)
      .set({ disabledAt: sql`coalesce(${serviceClients.disabledAt}, ${at})` })
      .where(eq(serviceClients.clientId, clientId))
      .returning({ clientId: serviceClients.clientId });
    return rows.length > 0;
  }
}

class DrizzleUserIdentityRepository implements UserIdentityRepository {
  constructor(private readonly getDb: () => Db) {}

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async findUserId(provider: IdentityProvider, subject: string) {
    const [row] = await this.db
      .select({ userId: userIdentities.userId })
      .from(userIdentities)
      .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, subject)))
      .limit(1);
    return row?.userId ?? null;
  }

  async insert(identity: { provider: IdentityProvider; subject: string; userId: string; email: string }) {
    const rows = await this.db.insert(userIdentities).values(identity).onConflictDoNothing().returning({ userId: userIdentities.userId });
    return rows.length > 0;
  }
}

/** Bảng token dùng một lần qua email: password_resets, email_verifications có cùng các cột. */
type OneTimeTokenTable = typeof passwordResets | typeof emailVerifications;

class DrizzleOneTimeTokenRepository implements OneTimeTokenRepository {
  constructor(
    private readonly getDb: () => Db,
    // Hai bảng cùng cột; Drizzle không suy được kiểu cho hợp (union) của hai bảng, nên dùng kiểu của password_resets.
    private readonly table: typeof passwordResets,
  ) {}

  static for(getDb: () => Db, table: OneTimeTokenTable): DrizzleOneTimeTokenRepository {
    return new DrizzleOneTimeTokenRepository(getDb, table as typeof passwordResets);
  }

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async insert(token: { userId: string; tokenHash: string; expiresAt: Date }) {
    await this.db.insert(this.table).values(token);
  }

  async deleteUnusedByUser(userId: string) {
    const t = this.table;
    const rows = await this.db
      .delete(t)
      .where(and(eq(t.userId, userId), isNull(t.usedAt)))
      .returning({ id: t.id });
    return rows.length;
  }

  async findUsable(tokenHash: string, now: Date) {
    const t = this.table;
    const [row] = await this.db.select({ userId: t.userId }).from(t).where(this.usable(tokenHash, now)).limit(1);
    return row ?? null;
  }

  async consume(tokenHash: string, now: Date) {
    const t = this.table;
    const [row] = await this.db
      .update(t)
      .set({ usedAt: now })
      .where(this.usable(tokenHash, now))
      .returning({ userId: t.userId });
    return row ?? null;
  }

  async deleteExpired(before: Date) {
    const t = this.table;
    const rows = await this.db.delete(t).where(lt(t.expiresAt, before)).returning({ id: t.id });
    return rows.length;
  }

  private usable(tokenHash: string, now: Date) {
    const t = this.table;
    return and(eq(t.tokenHash, tokenHash), isNull(t.usedAt), gt(t.expiresAt, now));
  }
}

class DrizzleRegistrationChallenges implements RegistrationChallengeRepository {
  constructor(private readonly getDb: () => Db) {}

  async save(challenge: RegistrationChallenge) {
    await this.getDb().insert(registrationChallenges).values(challenge).onConflictDoUpdate({
      target: registrationChallenges.email,
      set: { id: challenge.id, codeHash: challenge.codeHash, expiresAt: challenge.expiresAt },
    });
  }

  async findUsable(email: string, id: string, now: Date) {
    const [row] = await this.getDb().select().from(registrationChallenges).where(this.usable(email, id, now));
    return row ?? null;
  }

  async consume(email: string, id: string, now: Date) {
    const [row] = await this.getDb().delete(registrationChallenges).where(this.usable(email, id, now))
      .returning({ id: registrationChallenges.id });
    return row !== undefined;
  }

  async deleteExpired(before: Date) {
    const rows = await this.getDb().delete(registrationChallenges).where(lt(registrationChallenges.expiresAt, before))
      .returning({ id: registrationChallenges.id });
    return rows.length;
  }

  private usable(email: string, id: string, now: Date) {
    return and(eq(registrationChallenges.email, email), eq(registrationChallenges.id, id), gt(registrationChallenges.expiresAt, now));
  }
}

class DrizzleAuditLog implements AuditLog {
  constructor(private readonly getDb: () => Db) {}

  // Mỗi lệnh lấy executor mới: trong @Transactional là transaction đang mở, ngoài ra là kết nối thường.
  private get db(): Db {
    return this.getDb();
  }

  async record({ action, actorUserId, ip, userAgent, meta }: AuditEntry) {
    await this.db.insert(auditLogs).values({
      action,
      actorUserId: actorUserId ?? null,
      ip: ip ?? null,
      userAgent: userAgent ?? null,
      meta: meta ?? {},
    });
  }
}

/** Tên nguồn phát ghi vào phong bì sự kiện của access. */
export const ACCESS_EVENT_PRODUCER = 'core-api/access';

/**
 * Repository của access trên user Postgres tf_access, chỉ có quyền trên schema access.
 * `getDb` trả executor cho từng lệnh: trong Nest là `() => txHost.tx` (transaction của @Transactional('access')
 * nếu đang mở); ở CLI, test là `() => db`.
 */
export class DrizzleAccessStore implements AccessStore {
  readonly registrationChallenges: RegistrationChallengeRepository;
  readonly users: UserRepository;
  readonly sessions: SessionRepository;
  readonly audit: AuditLog;
  readonly outbox: AccessOutbox;
  readonly serviceClients: ServiceClientRepository;
  readonly passwordResets: OneTimeTokenRepository;
  readonly emailVerifications: OneTimeTokenRepository;
  readonly identities: UserIdentityRepository;

  constructor(getDb: () => Db) {
    this.registrationChallenges = new DrizzleRegistrationChallenges(getDb);
    this.users = new DrizzleUserRepository(getDb);
    this.sessions = new DrizzleSessionRepository(getDb);
    this.audit = new DrizzleAuditLog(getDb);
    this.outbox = new OutboxWriter(getDb, accessOutboxEvents, ACCESS_EVENT_PRODUCER);
    this.serviceClients = new DrizzleServiceClientRepository(getDb);
    this.passwordResets = DrizzleOneTimeTokenRepository.for(getDb, passwordResets);
    this.emailVerifications = DrizzleOneTimeTokenRepository.for(getDb, emailVerifications);
    this.identities = new DrizzleUserIdentityRepository(getDb);
  }
}
