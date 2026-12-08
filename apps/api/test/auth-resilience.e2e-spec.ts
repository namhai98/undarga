/**
 * One in-memory Redis shared by every API instance in this process (see
 * security.e2e-spec.ts). The outage tests below take it away again.
 */
jest.mock('ioredis', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const RedisMock = require('ioredis-mock');
  class ConnectedRedis extends RedisMock {
    constructor(...args: unknown[]) {
      super(...args);
      (this as unknown as { status: string }).status = 'ready';
    }
  }
  return { __esModule: true, default: ConnectedRedis, Redis: ConnectedRedis };
});

import request from 'supertest';
import type { Server } from 'node:http';
import { AuthService } from '../src/auth/auth.service';
import { IdentityRepository } from '../src/auth/identity.repository';
import { LoginAttemptsService } from '../src/auth/login-attempts.service';
import { SessionDenyList } from '../src/auth/session-deny-list';
import { TooManyAttemptsError } from '../src/common/errors';
import { MailerService } from '../src/mail/mailer.service';
import { RedisService } from '../src/redis/redis.service';
import { createTestHarness, type TestHarness } from './support/test-app';
import { seedWorld, TEST_PASSWORD, type SeededWorld } from './support/seed';

/**
 * ===========================================================================
 * SESSION REVOCATION WITHOUT REDIS, AND SIGN-IN LIMITS WITHOUT LOCKOUT
 * ===========================================================================
 *
 * Two properties that used to fail in the unsafe direction:
 *
 *   - With Redis away, a revoked session was honoured ("fail open"). It must
 *     be refused from the session row, and when even that cannot be read the
 *     answer is 503 — never a pass.
 *   - Wrong passwords locked the ACCOUNT, so anyone who knew an email could
 *     keep its owner out. Limits now follow the caller, not the account.
 */
describe('auth resilience', () => {
  let harness: TestHarness;
  let second: TestHarness;
  let http: Server;
  let other: Server;
  let world: SeededWorld;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const login = async (email = world.userAB.email) =>
    (await request(http).post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD })).body
      .data.accessToken as string;
  const me = (server: Server, token: string) =>
    request(server).get('/api/v1/me/context').set(auth(token));

  /** Take Redis away from one instance, the way a dropped connection looks. */
  const redisDown = (h: TestHarness) =>
    jest.spyOn(h.app.get(RedisService), 'isReady', 'get').mockReturnValue(false);

  beforeAll(async () => {
    harness = await createTestHarness();
    second = await createTestHarness();
    http = harness.app.getHttpServer() as Server;
    other = second.app.getHttpServer() as Server;
    world = await seedWorld(harness.prisma);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await second.close();
    await harness.close();
  });

  // ===========================================================================
  // Session revocation
  // ===========================================================================

  describe('session revocation when Redis is unavailable', () => {
    it('refuses a signed-out session on another instance that cannot reach Redis', async () => {
      const token = await login();
      const live = await login();
      expect((await me(other, token)).status).toBe(200);

      redisDown(harness);
      redisDown(second);
      expect((await request(http).post('/api/v1/auth/logout').set(auth(token))).status).toBe(204);

      // The second instance never heard about it: no shared key, nothing in
      // its own memory. Only the session row can say so.
      const res = await me(other, token);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_REVOKED');

      // And an outage does not sign everyone else out.
      expect((await me(other, live)).status).toBe(200);
    });

    it('refuses it when Redis errors instead of being disconnected', async () => {
      const token = await login();
      redisDown(harness);
      await request(http).post('/api/v1/auth/logout').set(auth(token)).expect(204);

      jest.spyOn(second.app.get(RedisService), 'exists').mockRejectedValue(new Error('READONLY'));
      expect((await me(other, token)).status).toBe(401);
    });

    it('does not wait on a Redis that never answers', async () => {
      const token = await login();
      redisDown(harness);
      await request(http).post('/api/v1/auth/logout').set(auth(token)).expect(204);

      jest
        .spyOn(second.app.get(RedisService), 'exists')
        .mockReturnValue(new Promise<boolean>(() => undefined));
      const started = Date.now();
      expect((await me(other, token)).status).toBe(401);
      expect(Date.now() - started).toBeLessThan(1_500);
    });

    it('answers 503, not 200, when neither Redis nor the database can say', async () => {
      const token = await login();
      redisDown(second);
      jest
        .spyOn(second.app.get(IdentityRepository), 'isSessionLive')
        .mockRejectedValue(new Error('connection terminated'));

      const res = await me(other, token);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(second.app.get(SessionDenyList).stats.unverifiable).toBeGreaterThan(0);
    });

    it('refuses every one of a burst of requests on a revoked session', async () => {
      const token = await login();
      redisDown(harness);
      redisDown(second);
      await request(http).post('/api/v1/auth/logout').set(auth(token)).expect(204);

      const results = await Promise.all(Array.from({ length: 20 }, () => me(other, token)));
      expect(results.map((r) => r.status)).toEqual(Array(20).fill(401));
    });

    it('shares a revocation with Redis once it is back', async () => {
      const token = await login();
      const down = redisDown(harness);
      await request(http).post('/api/v1/auth/logout').set(auth(token)).expect(204);
      const denyList = harness.app.get(SessionDenyList);
      expect(denyList.stats.unshared).toBeGreaterThan(0);

      down.mockRestore();
      await (denyList as unknown as { reshare(): Promise<void> }).reshare();
      expect(denyList.stats.unshared).toBe(0);

      // The other instance now learns it from Redis alone.
      const lookup = jest.spyOn(second.app.get(IdentityRepository), 'isSessionLive');
      expect((await me(other, token)).status).toBe(401);
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  describe('strict checks', () => {
    it('confirms an operator against the session row even when Redis says nothing', async () => {
      const token = await harness.platformToken(world.platformAdmin.email);
      const list = () => request(other).get('/api/v1/platform/companies').set(auth(token));
      expect((await list()).status).toBe(200);

      // Revoked in the database only — as if the revoking replica died before
      // it could tell Redis.
      await harness.prisma.platformSession.updateMany({ data: { revokedAt: new Date() } });
      expect((await list()).status).toBe(401);
    });

    it('confirms a staff write against the session row too', async () => {
      const token = await harness.staffTokenForCompany(world.userA.email, world.companyA.id);
      await harness.prisma.userSession.updateMany({
        where: { userAccountId: world.userA.id },
        data: { revokedAt: new Date() },
      });

      const res = await request(other)
        .post(`/api/v1/companies/${world.companyA.id}/customers`)
        .set(auth(token))
        .send({ firstName: 'Should', lastName: 'Not', phone: '+97699110000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_REVOKED');
    });
  });

  // ===========================================================================
  // Sign-in limits
  // ===========================================================================

  describe('sign-in limits follow the caller, not the account', () => {
    const OWNER_IP = '203.0.113.10';
    const attempt = (email: string, password: string, ipAddress: string) =>
      harness.app.get(AuthService).loginStaff(email, password, { ipAddress });

    it('one address guessing is slowed; the owner elsewhere is not locked out', async () => {
      const email = world.userA.email;
      for (let i = 0; i < 5; i += 1) {
        await expect(attempt(email, 'wrong-password-123', '198.51.100.7')).rejects.toMatchObject({
          code: 'INVALID_CREDENTIALS',
        });
      }
      // The guesser now waits, even with the right password.
      const slowed = await attempt(email, TEST_PASSWORD, '198.51.100.7').catch((e: unknown) => e);
      expect(slowed).toBeInstanceOf(TooManyAttemptsError);
      expect((slowed as TooManyAttemptsError).details?.retryAfterSeconds).toBeGreaterThan(0);

      // The owner, from their own address, signs in straight away.
      await expect(attempt(email, TEST_PASSWORD, OWNER_IP)).resolves.toMatchObject({
        accessToken: expect.any(String),
      });
      const row = await harness.prisma.userAccount.findUniqueOrThrow({ where: { id: world.userA.id } });
      expect(row.lockedUntil).toBeNull();
    });

    it('a distributed attack holds off strangers but not an address the owner has used', async () => {
      const email = world.userB.email;
      await attempt(email, TEST_PASSWORD, OWNER_IP);

      // Twenty-five machines, one guess each: no single address ever trips.
      for (let i = 0; i < 25; i += 1) {
        await attempt(email, 'wrong-password-123', `192.0.2.${i + 1}`).catch(() => undefined);
      }

      // A machine nobody has seen is refused before the password is looked at.
      await expect(attempt(email, 'wrong-password-123', '192.0.2.200')).rejects.toBeInstanceOf(
        TooManyAttemptsError,
      );
      // The owner's known address still works, and nothing is locked.
      await expect(attempt(email, TEST_PASSWORD, OWNER_IP)).resolves.toBeDefined();
      const row = await harness.prisma.userAccount.findUniqueOrThrow({ where: { id: world.userB.id } });
      expect(row.lockedUntil).toBeNull();
    });

    it('lets the owner back in from a new address after a password reset', async () => {
      const email = world.userAB.email;
      for (let i = 0; i < 25; i += 1) {
        await attempt(email, 'wrong-password-123', `192.0.2.${i + 1}`).catch(() => undefined);
      }
      const NEW_IP = '203.0.113.77';
      await expect(attempt(email, TEST_PASSWORD, NEW_IP)).rejects.toBeInstanceOf(TooManyAttemptsError);

      // Proving the mailbox (the reset link) is the way through — the limiter
      // is told by the reset flow, here directly.
      const sent: Array<{ link: string }> = [];
      jest
        .spyOn(harness.app.get(MailerService), 'sendAccountLink')
        .mockImplementation(async (mail) => void sent.push(mail as { link: string }));
      await request(http).post('/api/v1/auth/forgot-password').send({ email }).expect(202);
      const resetToken = new URL(sent[0]!.link).searchParams.get('token')!;
      await request(http)
        .post('/api/v1/auth/reset-password')
        .send({ token: resetToken, newPassword: TEST_PASSWORD })
        .expect(204);

      // supertest arrives from the loopback address, so that is what was trusted.
      const res = await request(http).post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
      expect(res.status).toBe(200);
      // A stranger is still held off: the reset opened one door, not all of them.
      await expect(attempt(email, TEST_PASSWORD, '192.0.2.201')).rejects.toBeInstanceOf(
        TooManyAttemptsError,
      );
    });

    it('treats an email with no account exactly like one with', async () => {
      const ghost = 'nobody-here@example.test';
      const outcomes: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const error = (await attempt(ghost, 'wrong-password-123', '198.51.100.9').catch(
          (e: unknown) => e,
        )) as { code: string };
        outcomes.push(error.code);
      }
      expect(outcomes).toEqual([...Array(5).fill('INVALID_CREDENTIALS'), 'TOO_MANY_ATTEMPTS']);
    });

    it('stops one address spraying many emails', async () => {
      const limiter = harness.app.get(LoginAttemptsService);
      for (let i = 0; i < 40; i += 1) {
        await limiter.recordFailure('staff', `spray-${i}@example.test`, '198.51.100.50');
      }
      await expect(
        limiter.assertAllowed('staff', 'someone-new@example.test', '198.51.100.50'),
      ).rejects.toBeInstanceOf(TooManyAttemptsError);
      await expect(
        limiter.assertAllowed('staff', 'someone-new@example.test', '198.51.100.51'),
      ).resolves.toBeUndefined();
    });

    it('answers 429 with Retry-After over HTTP, and counts across instances', async () => {
      const email = 'http-guess@example.test';
      for (let i = 0; i < 5; i += 1) {
        // Alternate instances: the count is shared, not per replica.
        await request(i % 2 ? other : http)
          .post('/api/v1/auth/login')
          .send({ email, password: 'wrong-password-123' })
          .expect(401);
      }
      const res = await request(other)
        .post('/api/v1/auth/login')
        .send({ email, password: 'wrong-password-123' });
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    });
  });

  describe('platform sign-in', () => {
    const attempt = (email: string, password: string, ipAddress: string) =>
      harness.app.get(AuthService).loginPlatform(email, password, { ipAddress });

    it('slows a guesser after three tries and never locks the operator', async () => {
      const email = world.weakOperator.email;
      for (let i = 0; i < 3; i += 1) {
        await expect(attempt(email, 'wrong-password-123', '198.51.100.20')).rejects.toMatchObject({
          code: 'INVALID_CREDENTIALS',
        });
      }
      await expect(attempt(email, TEST_PASSWORD, '198.51.100.20')).rejects.toBeInstanceOf(
        TooManyAttemptsError,
      );
      await expect(attempt(email, TEST_PASSWORD, '203.0.113.30')).resolves.toMatchObject({
        accessToken: expect.any(String),
      });
      const row = await harness.prisma.platformUser.findUniqueOrThrow({
        where: { id: world.weakOperator.id },
      });
      expect(row.lockedUntil).toBeNull();
      expect(row.failedLoginCount).toBe(0);
    });
  });
});
