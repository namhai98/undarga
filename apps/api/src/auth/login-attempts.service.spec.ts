import { TooManyAttemptsError } from '../common/errors';
import type { RedisService } from '../redis/redis.service';
import { LoginAttemptsService } from './login-attempts.service';

/** No Redis: the service counts in-process, which is what is under test. */
const offline = {
  isReady: false,
  globalKey: (...parts: string[]) => parts.join(':'),
} as unknown as RedisService;

describe('LoginAttemptsService', () => {
  let service: LoginAttemptsService;
  const IP = '198.51.100.1';
  const EMAIL = 'someone@example.test';

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    service = new LoginAttemptsService(offline);
  });
  afterEach(() => jest.useRealTimers());

  const waitFor = async (): Promise<number> => {
    try {
      await service.assertAllowed('staff', EMAIL, IP);
      return 0;
    } catch (error) {
      expect(error).toBeInstanceOf(TooManyAttemptsError);
      return (error as TooManyAttemptsError).details?.retryAfterSeconds as number;
    }
  };

  it('allows the free tries, then doubles the wait with every further failure', async () => {
    for (let i = 0; i < 4; i += 1) await service.recordFailure('staff', EMAIL, IP);
    expect(await waitFor()).toBe(0);

    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      await service.recordFailure('staff', EMAIL, IP);
      const wait = await waitFor();
      waits.push(wait);
      jest.advanceTimersByTime(wait * 1000);
      expect(await waitFor()).toBe(0);
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900]);
  });

  it('ignores case and spacing in the email, so variants share one count', async () => {
    for (let i = 0; i < 5; i += 1) await service.recordFailure('staff', EMAIL, IP);
    await expect(service.assertAllowed('staff', `  ${EMAIL.toUpperCase()} `, IP)).rejects.toBeInstanceOf(
      TooManyAttemptsError,
    );
  });

  it('keeps realms and addresses apart', async () => {
    for (let i = 0; i < 5; i += 1) await service.recordFailure('staff', EMAIL, IP);
    await expect(service.assertAllowed('platform', EMAIL, IP)).resolves.toBeUndefined();
    await expect(service.assertAllowed('staff', EMAIL, '198.51.100.2')).resolves.toBeUndefined();
  });

  it('a success clears the caller’s own delay but not the email-wide count', async () => {
    for (let i = 0; i < 5; i += 1) await service.recordFailure('staff', EMAIL, IP);
    await service.recordSuccess('staff', EMAIL, IP);
    expect(await waitFor()).toBe(0);

    for (let i = 0; i < 20; i += 1) await service.recordFailure('staff', EMAIL, `192.0.2.${i}`);
    // Known address: past the ceiling. A stranger: held off.
    await expect(service.assertAllowed('staff', EMAIL, IP)).resolves.toBeUndefined();
    await expect(service.assertAllowed('staff', EMAIL, '192.0.2.250')).rejects.toBeInstanceOf(
      TooManyAttemptsError,
    );
  });

  it('forgets everything after the window, so nothing is permanent', async () => {
    for (let i = 0; i < 25; i += 1) await service.recordFailure('staff', EMAIL, `192.0.2.${i}`);
    await expect(service.assertAllowed('staff', EMAIL, '192.0.2.250')).rejects.toBeInstanceOf(
      TooManyAttemptsError,
    );
    jest.advanceTimersByTime(61 * 60 * 1000);
    await expect(service.assertAllowed('staff', EMAIL, '192.0.2.250')).resolves.toBeUndefined();
  });
});
