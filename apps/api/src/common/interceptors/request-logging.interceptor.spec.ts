import { loggablePath } from './request-logging.interceptor';

describe('loggablePath', () => {
  it('keeps the route of a signed download and drops its token', () => {
    expect(loggablePath('/api/v1/files/signed/eyJrIjoiYSJ9.c2lnbmF0dXJl')).toBe(
      '/api/v1/files/signed/[redacted]',
    );
  });

  it('leaves every other path as it is', () => {
    expect(loggablePath('/api/v1/companies/abc/files/123')).toBe('/api/v1/companies/abc/files/123');
    expect(loggablePath('/api/v1/health')).toBe('/api/v1/health');
  });
});
