import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { AppConfig } from '../config';
import { TtlCache } from '../common/cache';
import { SessionUnverifiableError } from '../common/errors';
import { RedisService } from '../redis/redis.service';
import { IdentityRepository } from './identity.repository';
import type { TokenRealm } from './token.types';

/** How long a request waits for Redis before asking the database instead. */
const REDIS_TIMEOUT_MS = 300;
/** How long the database gets before the request is refused with a 503. */
const DATABASE_TIMEOUT_MS = 2_000;
/** How often revocations Redis did not take are offered to it again. */
const RESHARE_INTERVAL_MS = 2_000;
const LOG_EVERY_MS = 30_000;

export interface RevocationCheck {
  /**
   * Confirm against the session row even when Redis answers "not revoked".
   * Set for platform operators and for anything that writes.
   */
  strict?: boolean;
}

/**
 * Sessions revoked before their access token would have expired.
 *
 * Access tokens are stateless and short-lived (15 minutes), so logout, a
 * password change, or refresh-token reuse would otherwise take up to that long
 * to bite. Every authenticated request asks here whether its session is over.
 *
 * ---------------------------------------------------------------------------
 * THE SESSION ROW IS THE TRUTH; REDIS IS THE FAST PATH
 * ---------------------------------------------------------------------------
 *
 * Every revocation is first a `revoked_at` on the session row in PostgreSQL
 * (the callers do that before calling `revoke`). That row survives restarts,
 * Redis outages and any number of replicas. Redis and the in-process map only
 * make the common answer cheap.
 *
 *   1. In-process map says revoked           -> revoked.
 *   2. Redis says revoked                    -> revoked.
 *   3. Redis says not revoked, check is lax  -> live.
 *   4. Redis did not answer in time, or the check is strict
 *                                            -> read the session row.
 *   5. The row cannot be read either         -> 503. Never "live".
 *
 * There is no path on which "could not find out" becomes "not revoked".
 *
 * A revocation Redis did not accept is kept and offered again every couple of
 * seconds until it lands or the token it blocks has expired. Until it lands,
 * another replica answering a lax check from Redis could still honour that
 * token; strict checks (operators, writes, SESSION_REVOCATION_STRICT) cannot.
 */
@Injectable()
export class SessionDenyList implements OnModuleDestroy {
  private readonly logger = new Logger(SessionDenyList.name);
  private readonly revoked: TtlCache<true>;
  private readonly ttlSeconds: number;
  private readonly alwaysStrict: boolean;
  /** Revocations Redis has not accepted yet: session id -> when to give up. */
  private readonly unshared = new Map<string, number>();
  private reshareTimer?: NodeJS.Timeout;
  private lastLoggedAt = 0;
  private readonly counters = { databaseChecks: 0, redisFailures: 0, unverifiable: 0 };

  constructor(
    config: AppConfig,
    private readonly redis: RedisService,
    private readonly identity: IdentityRepository,
  ) {
    // Entries only need to outlive the longest access token.
    this.ttlSeconds = config.auth.jwtAccessTtlSeconds + 60;
    this.revoked = new TtlCache<true>(this.ttlSeconds * 1000, 100_000);
    this.alwaysStrict = config.auth.sessionRevocationStrict;
  }

  onModuleDestroy(): void {
    if (this.reshareTimer) clearInterval(this.reshareTimer);
  }

  /**
   * Record a revocation. The caller has already revoked the session row; this
   * makes it visible to every replica without a database read.
   *
   * Not awaited: callers revoke inside flows that must not fail because the
   * cache did. A write Redis refuses is retried in the background.
   */
  revoke(sessionId: string): void {
    this.revoked.set(sessionId, true);
    void this.share(sessionId);
  }

  async isRevoked(
    sessionId: string,
    realm: TokenRealm,
    check: RevocationCheck = {},
  ): Promise<boolean> {
    if (this.revoked.get(sessionId) === true) return true;

    const shared = await this.readShared(sessionId);
    if (shared === true) {
      this.revoked.set(sessionId, true);
      return true;
    }
    if (shared === false && !check.strict && !this.alwaysStrict) return false;

    this.counters.databaseChecks += 1;
    let live: boolean;
    try {
      live = await bounded(
        this.identity.isSessionLive(realm, sessionId),
        DATABASE_TIMEOUT_MS,
        'session lookup timed out',
      );
    } catch (error) {
      this.counters.unverifiable += 1;
      this.logger.error(
        `Refusing a request: its session could not be verified (${describe(error)})`,
      );
      throw new SessionUnverifiableError();
    }

    if (!live) this.revoked.set(sessionId, true);
    return !live;
  }

  get size(): number {
    return this.revoked.size;
  }

  /** For monitoring: how often the slow path and the refusal were taken. */
  get stats(): { databaseChecks: number; redisFailures: number; unverifiable: number; unshared: number } {
    return { ...this.counters, unshared: this.unshared.size };
  }

  /** `true`/`false` when Redis answered; `null` when it could not be asked. */
  private async readShared(sessionId: string): Promise<boolean | null> {
    if (!this.redis.isReady) {
      this.noteRedisFailure('not connected');
      return null;
    }
    try {
      return await bounded(
        this.redis.exists(this.key(sessionId)),
        REDIS_TIMEOUT_MS,
        'redis timed out',
      );
    } catch (error) {
      this.noteRedisFailure(describe(error));
      return null;
    }
  }

  private async share(sessionId: string): Promise<boolean> {
    try {
      if (!this.redis.isReady) throw new Error('not connected');
      await bounded(
        this.redis.set(this.key(sessionId), '1', this.ttlSeconds),
        DATABASE_TIMEOUT_MS,
        'redis timed out',
      );
      this.unshared.delete(sessionId);
      return true;
    } catch (error) {
      if (!this.unshared.has(sessionId)) {
        this.unshared.set(sessionId, Date.now() + this.ttlSeconds * 1000);
      }
      this.noteRedisFailure(describe(error));
      this.scheduleReshare();
      return false;
    }
  }

  private scheduleReshare(): void {
    if (this.reshareTimer) return;
    this.reshareTimer = setInterval(() => void this.reshare(), RESHARE_INTERVAL_MS);
    this.reshareTimer.unref?.();
  }

  private async reshare(): Promise<void> {
    const now = Date.now();
    for (const [sessionId, giveUpAt] of [...this.unshared]) {
      if (giveUpAt <= now) {
        // The access token it would have blocked has expired by itself.
        this.unshared.delete(sessionId);
        continue;
      }
      // Redis is still away: no point trying the rest this round.
      if (!(await this.share(sessionId))) break;
    }
    if (this.unshared.size === 0 && this.reshareTimer) {
      clearInterval(this.reshareTimer);
      this.reshareTimer = undefined;
      this.logger.log('Redis is back: every pending session revocation has been shared');
    }
  }

  private noteRedisFailure(reason: string): void {
    this.counters.redisFailures += 1;
    const now = Date.now();
    if (now - this.lastLoggedAt < LOG_EVERY_MS) return;
    this.lastLoggedAt = now;
    this.logger.warn(
      `Redis unavailable for session revocation (${reason}); verifying sessions against the ` +
        `database. ${this.unshared.size} revocation(s) waiting to be shared.`,
    );
  }

  private key(sessionId: string): string {
    return this.redis.globalKey('session-revoked', sessionId);
  }
}

function bounded<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
