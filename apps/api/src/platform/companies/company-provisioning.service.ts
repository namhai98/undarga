import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../config';
import { InvitationDeliveryService } from '../../mail/invitation-delivery.service';
import { AuditService } from '../../audit/audit.service';
import { TokenHashService } from '../../auth/token-hash.service';
import { ConflictError, ResourceNotFoundError, ValidationFailedError } from '../../common/errors';
import { PlatformPrismaService } from '../../database/platform-prisma.service';
import { SYSTEM_ROLES, SYSTEM_ROLE_PERMISSIONS } from '../../authz/permissions';
import { TenantDirectoryService } from '../../tenancy/directory/tenant-directory.service';
import type { ProvisionCompanyDto } from './dto/provision-company.dto';
import { DEFAULT_TRIAL_PLAN } from '../../subscriptions/plan-catalog';
import { addDays, addInterval } from '../../subscriptions/subscription-state';

export interface ProvisionedCompany {
  company: {
    id: string;
    slug: string;
    legalName: string;
    displayName: string;
    status: string;
    defaultTimezoneName: string;
    currencyCode: string;
    locale: string;
    createdAt: Date;
  };
  owner: {
    userAccountId: string;
    companyUserId: string;
    email: string;
    fullName: string;
    /** Membership status — ACTIVE if they can already sign in, else INVITED. */
    status: string;
    /** True when provisioning created the account rather than reusing one. */
    accountCreated: boolean;
    /**
     * True when the owner cannot sign in yet and needs an invitation link.
     * The onboarding UI branches on this rather than inferring it from status.
     */
    requiresInvitation: boolean;
    /**
     * Present exactly when `requiresInvitation` is true: the one-time
     * invitation that activates the owner's membership. Its link is emailed to
     * the owner; in production neither `token` nor `acceptUrl` is returned to
     * the operator (InvitationDeliveryService).
     */
    invitation?: {
      id: string;
      expiresAt: Date;
      delivery?: 'EMAILED' | 'NOT_SENT';
      token?: string;
      acceptUrl?: string;
    };
  };
  roles: Array<{ id: string; key: string; name: string; isSystem: boolean }>;
}

/** The company's own fields: what the operator path and self-serve onboarding share. */
export type CompanyCoreInput = Omit<ProvisionCompanyDto, 'owner' | 'planKey'>;

/** Who becomes the first owner. */
type OwnerSpec =
  /** Operator provisioning: found or created by email, invited if they cannot sign in. */
  | { kind: 'invite'; email: string; fullName: string }
  /** Self-serve onboarding: the signed-in account itself, a member immediately. */
  | { kind: 'account'; userAccountId: string };

/** Extra writes run inside the provisioning transaction, after the owner exists. */
export type ProvisioningSetup<T> = (tx: Prisma.TransactionClient, companyId: string) => Promise<T>;

/** Human labels for the seeded roles. Keys come from SYSTEM_ROLES. */
const SYSTEM_ROLE_NAMES: Record<string, string> = {
  OWNER: 'Owner',
  ADMIN: 'Administrator',
  BRANCH_MANAGER: 'Branch manager',
  RECEPTIONIST: 'Receptionist',
  EMPLOYEE: 'Employee',
  READ_ONLY: 'Read only',
};

/**
 * Creates a company and everything it cannot function without.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS RUNS ON THE PLATFORM CONNECTION
 * ---------------------------------------------------------------------------
 *
 * Two reasons, and both are structural rather than convenient:
 *
 *   1. There is no tenant to scope to. `TenantPrismaService.runInCompany` needs
 *      a company id, and the company does not exist until halfway through this
 *      transaction.
 *   2. `user_account` carries FORCE ROW LEVEL SECURITY with a SELECT-only
 *      policy (001_hardening.sql 8e), so the owner's account cannot be created
 *      from a tenant connection at all.
 *
 * `src/platform/**` is allowlisted for PlatformPrismaService in
 * packages/eslint-config/nest.js, so no new exemption is introduced here.
 *
 * ---------------------------------------------------------------------------
 * WHY IT IS ONE TRANSACTION
 * ---------------------------------------------------------------------------
 *
 * A company with no roles cannot grant anyone anything; a company with no owner
 * is unadministrable and, because there is no self-serve signup, unrecoverable
 * without another operator call. Both are worse than no company at all, so
 * every write below commits together or not at all.
 *
 * The one thing deliberately OUTSIDE the transaction is the directory cache
 * invalidation, which must happen after the commit — see the note at the end.
 */
@Injectable()
export class CompanyProvisioningService {
  private readonly logger = new Logger(CompanyProvisioningService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly directory: TenantDirectoryService,
    private readonly audit: AuditService,
    private readonly hashes: TokenHashService,
    private readonly config: AppConfig,
    private readonly invitationDelivery: InvitationDeliveryService,
  ) {}

  async provision(input: ProvisionCompanyDto): Promise<ProvisionedCompany> {
    await this.assertReferencesExist(input);
    await this.assertSlugAvailable(input.slug);

    const { owner, planKey, ...company } = input;
    const result = await this.runProvisioningTransaction(company, {
      owner: { kind: 'invite', email: owner.email, fullName: owner.fullName },
      planKey,
      status: 'PENDING_SETUP',
      onboardingStatus: 'NOT_STARTED',
    });

    // AFTER the commit, never inside it.
    //
    // `findCompanyIdBySlug` caches misses as well as hits, so a slug probed
    // before provisioning stays unresolvable for TENANT_CACHE_TTL_SECONDS.
    // Invalidating inside the transaction would open the same hole from the
    // other side: a concurrent read could repopulate the cache from a snapshot
    // that does not include a company which then commits.
    this.directory.invalidate(result.company.id, result.company.slug);

    await this.audit.record({
      action: 'platform.company.provisioned',
      resourceType: 'company',
      resourceId: result.company.id,
      // A platform-level row (company_id NULL): this is an action ON a company,
      // not within one, and the operator who did it is not a member.
      platformLevel: true,
      after: {
        slug: result.company.slug,
        displayName: result.company.displayName,
        ownerEmail: result.owner.email,
        ownerAccountCreated: result.owner.accountCreated,
      },
    });

    this.logger.log(
      `Provisioned company ${result.company.slug} (${result.company.id}) ` +
        `with owner ${result.owner.email}`,
    );

    // After the commit: the link goes to the owner's mailbox. What comes back
    // to the operator is decided there — in production, no token and no link.
    const provisionedOwner: ProvisionedCompany['owner'] = result.owner;
    const pending = provisionedOwner.invitation;
    if (pending?.token) {
      const { token, ...rest } = pending;
      provisionedOwner.invitation = {
        ...rest,
        ...(await this.invitationDelivery.deliver({
          to: result.owner.email,
          companyName: result.company.displayName,
          token,
          expiresAt: pending.expiresAt,
        })),
      };
    }

    return {
      company: {
        id: result.company.id,
        slug: result.company.slug,
        legalName: result.company.legalName,
        displayName: result.company.displayName,
        status: result.company.status,
        defaultTimezoneName: result.company.defaultTimezoneName,
        currencyCode: result.company.currencyCode,
        locale: result.company.locale,
        createdAt: result.company.createdAt,
      },
      owner: result.owner,
      roles: result.roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        isSystem: r.isSystem,
      })),
    };
  }

  /**
   * Create a company owned by an EXISTING, signed-in account — self-serve
   * onboarding (docs/ONBOARDING.md).
   *
   * The same transaction as `provision`: settings, the six system roles, the
   * owner membership and the default plan's trial, plus whatever `setup`
   * writes (the first branch). Any failure — including one inside `setup` —
   * rolls all of it back, so no partial company is ever left behind.
   *
   * Differences from operator provisioning, each deliberate:
   *   - the owner is the CALLER's account, never one named by email in a body,
   *     so nobody can make someone else the owner of a company;
   *   - the membership is ACTIVE immediately, because the caller can already
   *     sign in — there is nothing to accept;
   *   - the company is ACTIVE, not PENDING_SETUP: `setup` has created its first
   *     branch, so it is set up.
   *
   * Auditing is the caller's job: this is an action WITHIN the new company by
   * one of its members, not a platform-level one.
   */
  async createForAccount<T>(
    input: CompanyCoreInput,
    userAccountId: string,
    setup: ProvisioningSetup<T>,
  ): Promise<{
    company: ProvisionedCompany['company'];
    owner: ProvisionedCompany['owner'];
    setup: T;
  }> {
    await this.assertReferencesExist(input);
    await this.assertSlugAvailable(input.slug);

    const result = await this.runProvisioningTransaction(input, {
      owner: { kind: 'account', userAccountId },
      status: 'ACTIVE',
      onboardingStatus: 'IN_PROGRESS',
      setup,
    });

    // After the commit — see `provision`.
    this.directory.invalidate(result.company.id, result.company.slug);

    return {
      company: {
        id: result.company.id,
        slug: result.company.slug,
        legalName: result.company.legalName,
        displayName: result.company.displayName,
        status: result.company.status,
        defaultTimezoneName: result.company.defaultTimezoneName,
        currencyCode: result.company.currencyCode,
        locale: result.company.locale,
        createdAt: result.company.createdAt,
      },
      owner: result.owner,
      setup: result.setup as T,
    };
  }

  /**
   * Every write, in one transaction.
   *
   * Nothing here is conditional on anything outside it, so a failure at any
   * step — a bad foreign key, a lost slug race, a missing permission row —
   * leaves the database exactly as it was. There is no compensating cleanup
   * path because there is nothing to compensate for.
   */
  private async runProvisioningTransaction(
    input: CompanyCoreInput,
    options: {
      owner: OwnerSpec;
      planKey?: string;
      status: 'PENDING_SETUP' | 'ACTIVE';
      onboardingStatus: 'NOT_STARTED' | 'IN_PROGRESS';
      setup?: ProvisioningSetup<unknown>;
    },
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const company = await tx.company.create({
          data: {
            slug: input.slug,
            legalName: input.legalName,
            displayName: input.displayName,
            // Operator provisioning: PENDING_SETUP, not ACTIVE. The owner has
            // not accepted, there are no branches and no services — nothing can
            // be booked yet, and the status should say so rather than flatter
            // the situation. Self-serve onboarding passes ACTIVE because its
            // `setup` creates the first branch in this same transaction.
            status: options.status,
            onboardingStatus: options.onboardingStatus,
            defaultTimezoneName: input.defaultTimezoneName,
            currencyCode: input.currencyCode,
            locale: input.locale,
            registrationNumber: input.registrationNumber,
            taxNumber: input.taxNumber,
            contactEmail: input.contactEmail,
            contactPhone: input.contactPhone,
          },
        });

        // Schema defaults carry every booking policy value, so this is a bare
        // create. Tuning them is the company's job, not provisioning's.
        await tx.companySettings.create({ data: { companyId: company.id } });

        // Its subscription: a trial of the chosen (or default) plan.
        await this.startSubscription(tx, company.id, options.planKey);

        const roles = await this.createSystemRoles(tx, company.id);

        const ownerRole = roles.find((r) => r.key === SYSTEM_ROLES.OWNER);
        if (!ownerRole) {
          // Unreachable unless SYSTEM_ROLE_PERMISSIONS loses its OWNER entry,
          // in which case rolling back is the only safe outcome.
          throw new Error('System role seeding produced no OWNER role.');
        }

        const owner =
          options.owner.kind === 'invite'
            ? await this.createOwner(tx, company.id, ownerRole.id, options.owner)
            : await this.attachAccountOwner(
                tx,
                company.id,
                ownerRole.id,
                options.owner.userAccountId,
              );

        const setup = options.setup ? await options.setup(tx, company.id) : undefined;

        return { company, roles, owner, setup };
      });
    } catch (error) {
      // The slug check above is a check-then-act, so two concurrent provisions
      // of the same slug both pass it and one loses at the unique index. Map
      // that to the same 409, so the race is indistinguishable from the
      // ordinary case rather than surfacing as a 500.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError(`The slug "${input.slug}" is already taken.`, { field: 'slug' });
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Pre-flight validation
  // ---------------------------------------------------------------------------

  /**
   * Check the reference-table foreign keys before opening a transaction.
   *
   * Both would be caught by the database, but as an opaque constraint violation
   * that the exception filter can only render as a 500. Checking here turns
   * "unknown timezone" into a 400 that names the field, which is the difference
   * between a caller fixing their request and filing a bug.
   */
  private async assertReferencesExist(input: CompanyCoreInput): Promise<void> {
    const [timezone, currency] = await Promise.all([
      this.prisma.timezone.findUnique({ where: { name: input.defaultTimezoneName } }),
      this.prisma.currency.findUnique({ where: { code: input.currencyCode } }),
    ]);

    const issues: Record<string, string> = {};
    if (!timezone) issues.defaultTimezoneName = 'Unknown IANA timezone.';
    if (!currency) issues.currencyCode = 'Unknown or unsupported currency code.';

    if (Object.keys(issues).length > 0) {
      throw new ValidationFailedError(issues);
    }
  }

  /**
   * Report a taken slug as a clean 409 rather than letting the unique index
   * decide.
   *
   * This is a check-then-act, so it is deliberately NOT the only defence: two
   * concurrent provisions of the same slug both pass here and one loses at the
   * index. `provision` maps that to the same 409, so the race and the ordinary
   * case are indistinguishable to the caller. The check exists for the message,
   * the constraint exists for the correctness.
   */
  /**
   * Whether a slug is free, for a form's live check. Advisory only: creation
   * re-checks, and the unique index decides a race.
   *
   * Deleted companies still hold their slug — the column is unique without a
   * `deleted_at` filter — so they count as taken, which is what creation does.
   */
  async isSlugAvailable(slugValue: string): Promise<boolean> {
    const existing = await this.prisma.company.findUnique({
      where: { slug: slugValue },
      select: { id: true },
    });
    return existing === null;
  }

  private async assertSlugAvailable(slugValue: string): Promise<void> {
    const existing = await this.prisma.company.findUnique({
      where: { slug: slugValue },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictError(`The slug "${slugValue}" is already taken.`, { field: 'slug' });
    }
  }

  // ---------------------------------------------------------------------------
  // Transaction steps
  // ---------------------------------------------------------------------------

  /**
   * Start the company's subscription inside the provisioning transaction: a
   * trial of `planKey` (default DEFAULT_TRIAL_PLAN), or ACTIVE straight away
   * for a plan with no trial. An unknown key is a 400; an unseeded catalog is
   * logged and skipped, leaving the company unrestricted as before billing.
   */
  private async startSubscription(
    tx: Prisma.TransactionClient,
    companyId: string,
    planKey?: string,
  ) {
    const key = planKey ?? DEFAULT_TRIAL_PLAN;
    const plan = await tx.plan.findFirst({
      where: { key, deletedAt: null },
      select: { id: true, trialDays: true, interval: true },
    });
    if (!plan) {
      if (planKey) throw new ValidationFailedError({ planKey: 'Unknown plan.' });
      this.logger.warn(
        `Plan catalog not seeded; company ${companyId} provisioned without a subscription.`,
      );
      return;
    }
    const now = new Date();
    const end = plan.trialDays > 0 ? addDays(now, plan.trialDays) : addInterval(now, plan.interval);
    await tx.subscription.create({
      data: {
        companyId,
        planId: plan.id,
        status: plan.trialDays > 0 ? 'TRIAL' : 'ACTIVE',
        trialEndsAt: plan.trialDays > 0 ? end : null,
        currentPeriodStart: now,
        currentPeriodEnd: end,
      },
    });
  }

  private async createSystemRoles(tx: Prisma.TransactionClient, companyId: string) {
    // Every permission the roles reference must already exist in the catalog
    // table — company_role_permission has a foreign key to it. Checking once
    // here turns an unseeded database into a message that says so, instead of a
    // foreign-key violation from thirty rows down.
    const referenced = [
      ...new Set(Object.values(SYSTEM_ROLE_PERMISSIONS).flatMap((keys) => [...keys])),
    ];
    const known = await tx.permission.findMany({
      where: { key: { in: referenced } },
      select: { key: true },
    });
    const missing = referenced.filter((key) => !known.some((k) => k.key === key));

    if (missing.length > 0) {
      throw new Error(
        `The permission catalog is missing ${missing.length} key(s) the system roles ` +
          `reference (${missing.slice(0, 5).join(', ')}). Run \`pnpm db:seed\`.`,
      );
    }

    const roles = [];

    for (const key of Object.values(SYSTEM_ROLES)) {
      const role = await tx.companyRole.create({
        data: {
          companyId,
          key,
          name: SYSTEM_ROLE_NAMES[key] ?? key,
          // Immutable: a tenant must not be able to edit OWNER into granting
          // itself something the platform did not intend. Enforced by the role
          // module; recorded here.
          isSystem: true,
        },
      });

      await tx.companyRolePermission.createMany({
        data: SYSTEM_ROLE_PERMISSIONS[key].map((permissionKey) => ({
          companyId,
          roleId: role.id,
          permissionKey,
        })),
      });

      roles.push(role);
    }

    return roles;
  }

  /**
   * Attach the first owner.
   *
   * The account is found or created by email, because the owner of a new
   * company may already be a member of another one — a consultant running three
   * salons is an ordinary case, not an edge case, and creating a second account
   * for the same address would split their identity permanently.
   *
   * Membership status mirrors whether the person can actually authenticate:
   * an existing ACTIVE account with a password is a member immediately, while a
   * freshly created placeholder is INVITED until they accept and set one. The
   * alternative — marking everyone ACTIVE — would report a company as staffed
   * by someone who cannot sign in.
   */
  private async createOwner(
    tx: Prisma.TransactionClient,
    companyId: string,
    ownerRoleId: string,
    input: { email: string; fullName: string },
  ) {
    const existing = await tx.userAccount.findFirst({
      where: { email: input.email },
      select: {
        id: true,
        email: true,
        fullName: true,
        status: true,
        deletedAt: true,
        emailVerifiedAt: true,
      },
    });

    if (existing?.deletedAt) {
      // Reusing a soft-deleted account would silently resurrect someone who was
      // removed. Refuse and let a human decide.
      throw new ConflictError(
        'That email belongs to a deleted account. Restore it or use another address.',
        { field: 'owner.email' },
      );
    }

    if (existing && existing.status === 'DISABLED') {
      throw new ConflictError('That email belongs to a disabled account.', {
        field: 'owner.email',
      });
    }

    const account =
      existing ??
      (await tx.userAccount.create({
        data: {
          email: input.email,
          fullName: input.fullName,
          // No password. The account exists so the membership has something to
          // point at; it cannot be signed into until an invitation is accepted.
          status: 'INVITED',
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          status: true,
          deletedAt: true,
          emailVerifiedAt: true,
        },
      }));

    // An ACTIVE account is only proof of the person when the address was
    // verified. Accepting an invitation creates an ACTIVE account without
    // verifying anything (the inviter holds the link), so anyone could
    // pre-register an address they do not control and be handed the company
    // the moment an operator provisions it for that address. An unverified
    // account goes through the invitation like a new one; the real holder
    // signs in (or resets the password) to accept it.
    const canAlreadySignIn =
      existing !== null && existing.status === 'ACTIVE' && existing.emailVerifiedAt !== null;

    const membership = await tx.companyUser.create({
      data: {
        companyId,
        userAccountId: account.id,
        // The ONLY place in the codebase that writes true. No DTO reaches it.
        isOwner: true,
        status: canAlreadySignIn ? 'ACTIVE' : 'INVITED',
        joinedAt: canAlreadySignIn ? new Date() : null,
        invitedAt: canAlreadySignIn ? null : new Date(),
      },
      select: { id: true, status: true },
    });

    await tx.companyUserRole.create({
      data: { companyId, companyUserId: membership.id, roleId: ownerRoleId },
    });

    // The owner who cannot sign in yet needs a way in. Without this row the
    // INVITED membership could never be activated: the tenant-side invitation
    // endpoint refuses the address as "already a member".
    let invitation: ProvisionedCompany['owner']['invitation'];
    if (!canAlreadySignIn) {
      const token = this.hashes.generate();
      const expiresAt = new Date(Date.now() + this.config.auth.invitationTtlDays * 86_400_000);
      const row = await tx.companyInvitation.create({
        data: {
          companyId,
          email: account.email,
          tokenHash: this.hashes.hash(token),
          expiresAt,
          invitedByCompanyUserId: null,
          companyUserId: membership.id,
        },
        select: { id: true },
      });
      await tx.companyInvitationRole.create({
        data: { companyId, invitationId: row.id, roleId: ownerRoleId },
      });
      // The plaintext leaves this method only to be emailed (see `provision`).
      invitation = { id: row.id, token, expiresAt };
    }

    return {
      userAccountId: account.id,
      companyUserId: membership.id,
      email: account.email,
      fullName: account.fullName,
      status: membership.status,
      accountCreated: existing === null,
      requiresInvitation: !canAlreadySignIn,
      ...(invitation ? { invitation } : {}),
    };
  }

  /**
   * Make an existing, signed-in account the first owner.
   *
   * Looked up by ID — the one from the verified token — never by an email from
   * a request body. The account must still be usable: a token can outlive a
   * disable or a deletion by up to its lifetime, and neither should be able to
   * found a company in that window.
   */
  private async attachAccountOwner(
    tx: Prisma.TransactionClient,
    companyId: string,
    ownerRoleId: string,
    userAccountId: string,
  ) {
    const account = await tx.userAccount.findFirst({
      where: { id: userAccountId, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, email: true, fullName: true },
    });
    if (!account) {
      throw new ConflictError('Your account cannot own a company in its current state.', {
        field: 'owner',
      });
    }

    const membership = await tx.companyUser.create({
      data: {
        companyId,
        userAccountId: account.id,
        // See `createOwner`: this file is the only writer of `isOwner: true`.
        isOwner: true,
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
      select: { id: true, status: true },
    });

    await tx.companyUserRole.create({
      data: { companyId, companyUserId: membership.id, roleId: ownerRoleId },
    });

    return {
      userAccountId: account.id,
      companyUserId: membership.id,
      email: account.email,
      fullName: account.fullName,
      status: membership.status,
      accountCreated: false,
      requiresInvitation: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Read-back
  // ---------------------------------------------------------------------------

  /**
   * Read a provisioned company back.
   *
   * Exists so the onboarding flow can re-read what it created without holding
   * the provisioning response, and so an operator can confirm a company's state
   * after the fact. Platform connection, so it is not subject to RLS — which is
   * the point: an operator asking about a company they are not a member of is
   * the normal case here.
   */
  async findById(companyId: string) {
    const company = await this.prisma.company.findFirst({
      where: { id: companyId, deletedAt: null },
      select: {
        id: true,
        slug: true,
        legalName: true,
        displayName: true,
        status: true,
        defaultTimezoneName: true,
        currencyCode: true,
        locale: true,
        contactEmail: true,
        createdAt: true,
        suspendedAt: true,
        _count: { select: { users: true, roles: true, branches: true } },
      },
    });

    if (!company) {
      throw new ResourceNotFoundError('Company', companyId);
    }

    return company;
  }
}
