import { Injectable } from '@nestjs/common';
import { PlatformPrismaService } from '../database/platform-prisma.service';

/**
 * The only file in the auth module that touches the privileged connection.
 *
 * ---------------------------------------------------------------------------
 * WHY AUTHENTICATION CANNOT BE TENANT-SCOPED
 * ---------------------------------------------------------------------------
 *
 * `user_account`, `user_session` and `platform_session` carry no `company_id`,
 * and they must be readable *before* a company is known — looking up a user by
 * email is what identifies the caller in the first place. RLS on those tables
 * denies the tenant connection outright (001_hardening.sql 8d), precisely so
 * that nothing inside a tenant request can read a credential.
 *
 * That leaves authentication needing its own connection, which is this file.
 * The containment is the same shape as TenantDirectoryService:
 *
 *   - It is allowlisted in .eslintrc.js by exact path, not by directory.
 *   - Every query filters by a primary key or a unique credential the caller
 *     already presented. There is no method that lists or searches users.
 *   - It returns credential material to the auth service and nothing else; no
 *     business data is reachable from here.
 *
 * Adding a method to this class is a security review, not a refactor.
 */
@Injectable()
export class IdentityRepository {
  constructor(private readonly prisma: PlatformPrismaService) {}

  // -------------------------------------------------------------------------
  // Staff realm
  // -------------------------------------------------------------------------

  async findStaffByEmail(email: string) {
    return this.prisma.userAccount.findFirst({
      where: { email, deletedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        passwordHash: true,
        status: true,
        lockedUntil: true,
        failedLoginCount: true,
      },
    });
  }

  /**
   * The password hash for an already-authenticated caller.
   *
   * Separate from `findStaffById`, which deliberately does not select a
   * credential, so that the ordinary lookup used on every refresh cannot pull
   * a hash into memory it has no use for. Reached only by the change-password
   * flow, which must verify the current password.
   */
  async findStaffCredentialsById(userAccountId: string) {
    return this.prisma.userAccount.findFirst({
      where: { id: userAccountId, deletedAt: null },
      select: { id: true, email: true, passwordHash: true, status: true },
    });
  }

  async findStaffById(userAccountId: string) {
    return this.prisma.userAccount.findFirst({
      where: { id: userAccountId, deletedAt: null },
      select: { id: true, email: true, fullName: true, status: true },
    });
  }

  async recordStaffLoginSuccess(userAccountId: string): Promise<void> {
    await this.prisma.userAccount.update({
      where: { id: userAccountId },
      data: { lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    });
  }

  /**
   * Count a failed attempt against the account.
   *
   * A durable figure for the audit trail and for support; it is cleared by a
   * successful sign-in or a password reset. It deliberately locks nothing: a
   * lock set by wrong guesses is a lock an attacker can hold on someone else's
   * account. Slowing the guesser is LoginAttemptsService's job.
   */
  async recordStaffLoginFailure(userAccountId: string): Promise<void> {
    await this.prisma.userAccount.updateMany({
      // Bounded: the column is a smallint and nothing else stops it climbing.
      where: { id: userAccountId, failedLoginCount: { lt: FAILED_LOGIN_COUNT_CAP } },
      data: { failedLoginCount: { increment: 1 } },
    });
  }

  // -------------------------------------------------------------------------
  // Account creation — invitation and provisioning paths
  // -------------------------------------------------------------------------

  /**
   * What the invitation-accept path is allowed to learn about an address.
   *
   * Deliberately narrower than `findStaffByEmail`: that method returns the
   * password hash, and accept is reachable from a PUBLIC route. Pulling a
   * credential into a public code path is how it ends up in a log line or an
   * error payload. `hasPassword` is the only thing the flow actually needs —
   * enough to choose between "set a password" and "sign in first" — and it
   * cannot be turned back into the hash.
   *
   * Soft-deleted accounts are returned rather than filtered out, so the caller
   * can refuse them explicitly instead of silently creating a duplicate.
   */
  async findStaffAccountForInvite(email: string) {
    const account = await this.prisma.userAccount.findFirst({
      where: { email },
      select: { id: true, email: true, status: true, deletedAt: true, passwordHash: true },
    });

    if (!account) return null;

    const { passwordHash, ...rest } = account;
    return { ...rest, hasPassword: passwordHash !== null };
  }

  /**
   * Create a fully active staff account, used when someone accepts an
   * invitation for an address that has no account yet.
   *
   * `emailVerifiedAt` stays null on purpose. A link distributed by hand proves
   * nothing about who controls the address — only that whoever accepted had
   * the link. Verification is a separate flow and arrives with email in phase 6.
   */
  async createActiveStaffAccount(input: {
    email: string;
    fullName: string;
    passwordHash: string;
    locale?: string;
  }) {
    return this.prisma.userAccount.create({
      data: {
        email: input.email,
        fullName: input.fullName,
        passwordHash: input.passwordHash,
        locale: input.locale,
        status: 'ACTIVE',
      },
      select: { id: true, email: true, fullName: true, status: true },
    });
  }

  /**
   * Give a placeholder account its password and activate it.
   *
   * A placeholder is what provisioning leaves for an owner: a row with no
   * password, `INVITED`, that cannot be signed into. Completing it is not a
   * password reset — there was never a password to reset and no session was
   * ever possible — which is why this is safe to reach from the invitation
   * flow while `updateStaffPassword` is not.
   *
   * The `passwordHash: null` predicate is what keeps that true: if the account
   * has since acquired a password, this matches nothing and the caller is
   * routed down the sign-in-first path instead of silently overwriting a live
   * credential.
   */
  async activateStaffAccountWithPassword(
    userAccountId: string,
    passwordHash: string,
    fullName?: string,
  ): Promise<boolean> {
    const { count } = await this.prisma.userAccount.updateMany({
      where: { id: userAccountId, passwordHash: null, deletedAt: null },
      data: {
        passwordHash,
        status: 'ACTIVE',
        ...(fullName ? { fullName } : {}),
      },
    });

    return count > 0;
  }

  /**
   * Find or create the placeholder account a provisioned company's owner will
   * accept into.
   *
   * Created with no password and `INVITED` status: the account exists so the
   * invitation can point at a membership, but it cannot be signed into until
   * the owner accepts and sets a password. Idempotent by email, because the
   * owner of a new company may already be a member of another one — and
   * because it makes provisioning safe to retry.
   */
  async findOrCreateInvitedStaffAccount(input: { email: string; fullName: string }) {
    const existing = await this.prisma.userAccount.findFirst({
      where: { email: input.email, deletedAt: null },
      select: { id: true, email: true, fullName: true, status: true },
    });

    if (existing) return { account: existing, created: false };

    const account = await this.prisma.userAccount.create({
      data: { email: input.email, fullName: input.fullName, status: 'INVITED' },
      select: { id: true, email: true, fullName: true, status: true },
    });

    return { account, created: true };
  }

  // -------------------------------------------------------------------------
  // Passwords and account state
  // -------------------------------------------------------------------------

  /**
   * Replace the password on an ACTIVE account.
   *
   * Distinct from `activateStaffAccountWithPassword`, which only fills in a
   * blank. This one overwrites a live credential, so it is reachable from
   * exactly two places — an authenticated change, and a reset that presented a
   * valid one-time token — and from nowhere else.
   */
  async updateStaffPassword(userAccountId: string, passwordHash: string): Promise<void> {
    await this.prisma.userAccount.update({
      where: { id: userAccountId },
      data: {
        passwordHash,
        // A successful reset also clears a lockout: the person has just proved
        // control of the address, and leaving them locked out would punish the
        // victim of the brute-force rather than the attacker.
        failedLoginCount: 0,
        lockedUntil: null,
      },
    });
  }

  async markEmailVerified(userAccountId: string): Promise<void> {
    await this.prisma.userAccount.update({
      where: { id: userAccountId },
      data: { emailVerifiedAt: new Date() },
    });
  }

  /** Profile fields the owner of the account may change about themselves. */
  async updateStaffProfile(
    userAccountId: string,
    data: { fullName?: string; phone?: string | null; locale?: string },
  ) {
    return this.prisma.userAccount.update({
      where: { id: userAccountId },
      // Field-by-field, never a spread of the request body: `status`,
      // `emailVerifiedAt` and `passwordHash` all live on this table, and a
      // spread is how one of them ends up settable from a PATCH.
      data: {
        ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
        ...(data.phone !== undefined ? { phone: data.phone } : {}),
        ...(data.locale !== undefined ? { locale: data.locale } : {}),
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        locale: true,
        status: true,
        emailVerifiedAt: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });
  }

  /** The full profile for `/users/me`. Never selects credential columns. */
  async findStaffProfile(userAccountId: string) {
    return this.prisma.userAccount.findFirst({
      where: { id: userAccountId, deletedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        locale: true,
        status: true,
        emailVerifiedAt: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Staff sessions — family rotation with reuse detection
  // -------------------------------------------------------------------------

  async createStaffSession(input: {
    userAccountId: string;
    tokenHash: string;
    familyId: string;
    expiresAt: Date;
    activeCompanyId?: string | null;
    ipAddress?: string;
    userAgent?: string;
  }) {
    return this.prisma.userSession.create({
      data: {
        userAccountId: input.userAccountId,
        tokenHash: input.tokenHash,
        familyId: input.familyId,
        expiresAt: input.expiresAt,
        activeCompanyId: input.activeCompanyId ?? null,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent?.slice(0, 512),
      },
      select: { id: true, familyId: true },
    });
  }

  async findStaffSessionByHash(tokenHash: string) {
    return this.prisma.userSession.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        userAccountId: true,
        familyId: true,
        replacedById: true,
        revokedAt: true,
        expiresAt: true,
        activeCompanyId: true,
      },
    });
  }

  async rotateStaffSession(input: {
    previousSessionId: string;
    userAccountId: string;
    tokenHash: string;
    familyId: string;
    expiresAt: Date;
    activeCompanyId?: string | null;
    ipAddress?: string;
    userAgent?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // Claim the old session first, conditionally. Two refreshes racing on one
      // token both read it as live; only one of these updates can match, and
      // the loser gets null — which the caller treats as reuse, exactly like a
      // token presented after it was rotated.
      const now = new Date();
      const claimed = await tx.userSession.updateMany({
        where: { id: input.previousSessionId, revokedAt: null, replacedById: null },
        data: { revokedAt: now },
      });
      if (claimed.count === 0) return null;

      const next = await tx.userSession.create({
        data: {
          userAccountId: input.userAccountId,
          tokenHash: input.tokenHash,
          familyId: input.familyId,
          expiresAt: input.expiresAt,
          activeCompanyId: input.activeCompanyId ?? null,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent?.slice(0, 512),
        },
        select: { id: true },
      });

      await tx.userSession.update({
        where: { id: input.previousSessionId },
        data: { replacedById: next.id },
      });

      return next;
    });
  }

  /**
   * Kill an entire session family.
   *
   * Called when an already-rotated refresh token is presented again. That means
   * either a benign race or a stolen token, and the two are indistinguishable
   * from here — so the whole family dies and the user signs in again. Losing a
   * session to a race is a minor annoyance; honouring a stolen token is not.
   */
  async revokeStaffSessionFamily(familyId: string): Promise<string[]> {
    const sessions = await this.prisma.userSession.findMany({
      where: { familyId, revokedAt: null },
      select: { id: true },
    });

    await this.prisma.userSession.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return sessions.map((s) => s.id);
  }

  /**
   * Kill every live session for an account.
   *
   * Used by "sign out everywhere", by a password change, and by a password
   * reset. In the latter two the reason is the same: if the old password was
   * compromised, so is every session it created — changing the credential
   * without ending those sessions leaves the attacker exactly where they were.
   *
   * `except` keeps the caller's own session alive on a deliberate change, so
   * the ordinary case is not "you changed your password, now sign in again on
   * this device too".
   *
   * Returns the revoked ids so the caller can push them into the in-process
   * deny list — the database revocation only takes effect at the next refresh,
   * while an access token stays valid for its remaining minutes.
   */
  async revokeAllStaffSessions(userAccountId: string, except?: string): Promise<string[]> {
    const where = {
      userAccountId,
      revokedAt: null,
      ...(except ? { id: { not: except } } : {}),
    };

    const sessions = await this.prisma.userSession.findMany({ where, select: { id: true } });
    await this.prisma.userSession.updateMany({ where, data: { revokedAt: new Date() } });

    return sessions.map((s) => s.id);
  }

  /**
   * Whether a session row still stands: present, not revoked, not expired.
   *
   * The durable answer behind SessionDenyList. Read on the platform connection
   * for every realm: a customer session is tenant-scoped, but the caller holds
   * only a session id here and the lookup is by primary key.
   */
  async isSessionLive(realm: 'staff' | 'platform' | 'customer', sessionId: string): Promise<boolean> {
    const args = { where: { id: sessionId }, select: { revokedAt: true, expiresAt: true } };
    const row =
      realm === 'staff'
        ? await this.prisma.userSession.findUnique(args)
        : realm === 'platform'
          ? await this.prisma.platformSession.findUnique(args)
          : await this.prisma.customerSession.findUnique(args);
    return row !== null && row.revokedAt === null && row.expiresAt.getTime() > Date.now();
  }

  async revokeStaffSession(sessionId: string): Promise<void> {
    await this.prisma.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  // -------------------------------------------------------------------------
  // Platform realm
  // -------------------------------------------------------------------------

  async findPlatformUserByEmail(email: string) {
    return this.prisma.platformUser.findFirst({
      where: { email, deletedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        passwordHash: true,
        status: true,
        mfaEnrolledAt: true,
        mfaSecret: true,
        lockedUntil: true,
      },
    });
  }

  /** MFA state for one operator. `mfaSecret` is sealed; only the MFA service opens it. */
  async findPlatformMfa(platformUserId: string) {
    return this.prisma.platformUser.findFirst({
      where: { id: platformUserId, deletedAt: null },
      select: { id: true, email: true, mfaSecret: true, mfaEnrolledAt: true },
    });
  }

  /** Store a new, not yet confirmed secret. Refused once enrolled. */
  async setPendingPlatformMfa(platformUserId: string, sealedSecret: string): Promise<boolean> {
    const { count } = await this.prisma.platformUser.updateMany({
      where: { id: platformUserId, deletedAt: null, mfaEnrolledAt: null },
      data: { mfaSecret: sealedSecret },
    });
    return count === 1;
  }

  /** Confirm the pending secret with the step of the code that proved it. */
  async confirmPlatformMfa(platformUserId: string, step: number): Promise<boolean> {
    const { count } = await this.prisma.platformUser.updateMany({
      where: { id: platformUserId, deletedAt: null, mfaEnrolledAt: null, mfaSecret: { not: null } },
      data: { mfaEnrolledAt: new Date(), mfaLastStep: BigInt(step) },
    });
    return count === 1;
  }

  /**
   * Spend a TOTP time step. Conditional on it being later than the last one,
   * so a code cannot be replayed, and two sign-ins racing with one code cannot
   * both win.
   */
  async claimPlatformMfaStep(platformUserId: string, step: number): Promise<boolean> {
    const { count } = await this.prisma.platformUser.updateMany({
      where: {
        id: platformUserId,
        OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: BigInt(step) } }],
      },
      data: { mfaLastStep: BigInt(step) },
    });
    return count === 1;
  }

  async createPlatformSession(input: {
    platformUserId: string;
    tokenHash: string;
    familyId: string;
    expiresAt: Date;
    ipAddress?: string;
    userAgent?: string;
  }) {
    return this.prisma.platformSession.create({
      data: {
        platformUserId: input.platformUserId,
        tokenHash: input.tokenHash,
        familyId: input.familyId,
        expiresAt: input.expiresAt,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent?.slice(0, 512),
      },
      select: { id: true },
    });
  }

  async revokePlatformSession(sessionId: string): Promise<void> {
    await this.prisma.platformSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async recordPlatformLogin(platformUserId: string): Promise<void> {
    await this.prisma.platformUser.update({
      where: { id: platformUserId },
      data: { lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    });
  }

  /** As `recordStaffLoginFailure`: counted, never locked. */
  async recordPlatformLoginFailure(platformUserId: string): Promise<void> {
    await this.prisma.platformUser.updateMany({
      where: { id: platformUserId, failedLoginCount: { lt: FAILED_LOGIN_COUNT_CAP } },
      data: { failedLoginCount: { increment: 1 } },
    });
  }
}

const FAILED_LOGIN_COUNT_CAP = 30_000;
