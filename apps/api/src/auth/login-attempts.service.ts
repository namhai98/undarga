import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { TooManyAttemptsError } from '../common/errors';
import { RedisService } from '../redis/redis.service';

export type LoginRealm = 'staff' | 'platform' | 'customer';

interface Limits {
  /** Failures by one address against one email before delays start. */
  pairFree: number;
  /** Failures against one email, from anywhere, before strangers are held off. */
  emailMax: number;
  /** Failures by one address, against anyone, before it is held off. */
  ipMax: number;
}

const LIMITS: Record<LoginRealm, Limits> = {
  staff: { pairFree: 5, emailMax: 20, ipMax: 40 },
  // Stricter: these accounts can reach every company.
  platform: { pairFree: 3, emailMax: 10, ipMax: 20 },
  customer: { pairFree: 5, emailMax: 15, ipMax: 40 },
};

const WINDOW_SECONDS = 60 * 60;
const FIRST_DELAY_SECONDS = 30;
const MAX_DELAY_SECONDS = 15 * 60;
const TRUST_SECONDS = 30 * 24 * 60 * 60;

/**
 * Brute-force protection for sign-in that an attacker cannot turn into a
 * lockout of someone else.
 *
 * ---------------------------------------------------------------------------
 * WHY NOT LOCK THE ACCOUNT
 * ---------------------------------------------------------------------------
 *
 * Locking an account after N wrong passwords hands anyone who knows an email
 * address a way to keep its owner out, for as long as they care to keep typing.
 * Here every limit is keyed on what the CALLER presented (their address, the
 * email they typed), never on a flag on the account, so one caller's failures
 * cost only that caller:
 *
 *   address + email   progressive delay: free tries, then 30 s, 1 min, 2 min …
 *                     up to 15 min. Stops one machine guessing one account.
 *   email             a ceiling on failures from everywhere in an hour. Past
 *                     it, addresses that have never signed in to this email
 *                     are held off; an address the owner has used before, or
 *                     one that just completed a password reset, is not. Stops
 *                     a botnet without stopping the owner.
 *   address           a ceiling on failures against any email. Stops
 *                     credential stuffing from one machine.
 *
 * The keys depend only on the request, so a refusal says nothing about whether
 * the email belongs to an account. None of this replaces the password or MFA:
 * a "trusted" address only skips the email ceiling, and still has to present
 * both.
 *
 * Counters live in Redis so replicas share them; without Redis they fall back
 * to this process (production refuses to start without Redis).
 */
@Injectable()
export class LoginAttemptsService {
  private readonly logger = new Logger(LoginAttemptsService.name);
  private readonly local = new Map<string, { value: number; expiresAt: number }>();
  private warnedAt = 0;

  constructor(private readonly redis: RedisService) {}

  /** Refuse (429) when this caller has to wait. Call before checking anything. */
  async assertAllowed(realm: LoginRealm, email: string, ip: string | undefined): Promise<void> {
    const keys = this.keys(realm, email, ip);
    const limits = LIMITS[realm];

    const pairWait = await this.ttl(keys.pairBlock);
    if (pairWait > 0) throw new TooManyAttemptsError(pairWait);

    if ((await this.read(keys.ip)) >= limits.ipMax) {
      throw new TooManyAttemptsError(await this.remaining(keys.ip));
    }

    if ((await this.read(keys.email)) >= limits.emailMax && (await this.read(keys.trust)) === 0) {
      throw new TooManyAttemptsError(await this.remaining(keys.email));
    }
  }

  /** A wrong password, wrong code or unknown email. Returns nothing on purpose. */
  async recordFailure(realm: LoginRealm, email: string, ip: string | undefined): Promise<void> {
    const keys = this.keys(realm, email, ip);
    const limits = LIMITS[realm];

    const [pair] = await Promise.all([
      this.increment(keys.pair, WINDOW_SECONDS),
      this.increment(keys.email, WINDOW_SECONDS),
      this.increment(keys.ip, WINDOW_SECONDS),
    ]);

    if (pair >= limits.pairFree) {
      const delay = Math.min(
        FIRST_DELAY_SECONDS * 2 ** Math.min(pair - limits.pairFree, 10),
        MAX_DELAY_SECONDS,
      );
      await this.put(keys.pairBlock, 1, delay);
    }
  }

  /** Signed in: this address is now known for this email, and its slate is clean. */
  async recordSuccess(realm: LoginRealm, email: string, ip: string | undefined): Promise<void> {
    const keys = this.keys(realm, email, ip);
    await Promise.all([
      this.remove(keys.pair),
      this.remove(keys.pairBlock),
      this.put(keys.trust, 1, TRUST_SECONDS),
    ]);
  }

  /**
   * The caller proved they own the mailbox (completed a password reset). Lets
   * the real owner back in from this address while their email is under attack.
   */
  async trust(realm: LoginRealm, email: string, ip: string | undefined): Promise<void> {
    const keys = this.keys(realm, email, ip);
    await Promise.all([
      this.remove(keys.pair),
      this.remove(keys.pairBlock),
      this.put(keys.trust, 1, TRUST_SECONDS),
    ]);
  }

  /**
   * A plain fixed-window allowance for anything else worth capping (code
   * requests, for one). `false` once `max` has been used in the window.
   */
  async take(namespace: string, who: string, max: number, windowSeconds: number): Promise<boolean> {
    const key = this.redis.globalKey('allowance', namespace, digest(who));
    return (await this.increment(key, windowSeconds)) <= max;
  }

  // ---------------------------------------------------------------------------

  private keys(realm: LoginRealm, email: string, ip: string | undefined) {
    // Hashed: an email address is personal data and has no business in a key.
    const e = digest(email.trim().toLowerCase());
    const a = digest(ip ?? 'unknown');
    return {
      pair: this.redis.globalKey('login-pair', realm, e, a),
      pairBlock: this.redis.globalKey('login-wait', realm, e, a),
      email: this.redis.globalKey('login-email', realm, e),
      ip: this.redis.globalKey('login-ip', realm, a),
      trust: this.redis.globalKey('login-known', realm, e, a),
    };
  }

  private async read(key: string): Promise<number> {
    if (this.redis.isReady) {
      try {
        return Number((await this.redis.get(key)) ?? 0);
      } catch (error) {
        this.degraded(error);
      }
    } else this.degraded();
    return this.localGet(key)?.value ?? 0;
  }

  /** Seconds a key has left; 0 when absent. */
  private async ttl(key: string): Promise<number> {
    if (this.redis.isReady) {
      try {
        // `raw` still applies the configured key prefix.
        const seconds = await this.redis.raw.ttl(key);
        return seconds > 0 ? seconds : 0;
      } catch (error) {
        this.degraded(error);
      }
    } else this.degraded();
    const hit = this.localGet(key);
    return hit ? Math.max(1, Math.ceil((hit.expiresAt - Date.now()) / 1000)) : 0;
  }

  private async remaining(key: string): Promise<number> {
    return (await this.ttl(key)) || WINDOW_SECONDS;
  }

  private async increment(key: string, ttlSeconds: number): Promise<number> {
    if (this.redis.isReady) {
      try {
        return await this.redis.incr(key, ttlSeconds);
      } catch (error) {
        this.degraded(error);
      }
    } else this.degraded();
    const hit = this.localGet(key);
    if (hit) {
      hit.value += 1;
      return hit.value;
    }
    this.localSet(key, 1, ttlSeconds);
    return 1;
  }

  private async put(key: string, value: number, ttlSeconds: number): Promise<void> {
    if (this.redis.isReady) {
      try {
        await this.redis.set(key, String(value), ttlSeconds);
        return;
      } catch (error) {
        this.degraded(error);
      }
    } else this.degraded();
    this.localSet(key, value, ttlSeconds);
  }

  private async remove(key: string): Promise<void> {
    this.local.delete(key);
    if (!this.redis.isReady) return;
    try {
      await this.redis.del(key);
    } catch (error) {
      this.degraded(error);
    }
  }

  private localGet(key: string) {
    const hit = this.local.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.local.delete(key);
      return undefined;
    }
    return hit;
  }

  private localSet(key: string, value: number, ttlSeconds: number): void {
    if (this.local.size >= 50_000) {
      const now = Date.now();
      for (const [k, v] of this.local) if (v.expiresAt <= now) this.local.delete(k);
      if (this.local.size >= 50_000) this.local.clear();
    }
    this.local.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  private degraded(error?: unknown): void {
    const now = Date.now();
    if (now - this.warnedAt < 60_000) return;
    this.warnedAt = now;
    const why = error instanceof Error ? error.message : 'not connected';
    this.logger.warn(`Redis unavailable (${why}): sign-in limits are counted on this replica only`);
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
