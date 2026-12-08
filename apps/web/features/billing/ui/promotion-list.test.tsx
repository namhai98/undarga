import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, sessionWith } from '@/test/render';
import { PromotionList } from './promotion-list';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/promotions',
}));

const envelope = (data: unknown) => ({ data, meta: { requestId: 'r' } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const session = sessionWith({
  activeCompanyId: 'co-1',
  permissions: new Set(['promotion:read', 'promotion:write']),
  user: { id: 'u-1', email: 'a@example.com', displayName: 'A' },
});

/** Every list is empty; a created promotion is echoed back. */
function api() {
  const created: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (init?.method === 'POST' && url.pathname.endsWith('/promotions')) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        created.push(body);
        return Promise.resolve(json(envelope({ id: 'p-1', ...body }), 201));
      }
      if (url.pathname.endsWith('/companies/co-1')) {
        return Promise.resolve(
          json(
            envelope({
              id: 'co-1',
              name: 'Lotus',
              currencyCode: 'MNT',
              defaultTimezoneName: 'Asia/Ulaanbaatar',
            }),
          ),
        );
      }
      return Promise.resolve(json(envelope({ items: [], total: 0, limit: 25, offset: 0 })));
    }),
  );
  return created;
}

afterEach(() => vi.unstubAllGlobals());

describe('PromotionList — combining promotions', () => {
  it('creates a promotion that is used alone unless the switch is turned on', async () => {
    const created = api();
    const user = userEvent.setup();
    renderWithProviders(<PromotionList />, { session });

    await user.click(await screen.findByRole('button', { name: 'Add promotion' }));
    await user.type(screen.getByLabelText('Name'), 'Spring');
    const combine = screen.getByLabelText('Can be combined with other promotions');
    expect(combine).not.toBeChecked();
    await user.type(screen.getByLabelText(/Percent/), '10');
    await user.click(screen.getByRole('button', { name: 'Create promotion' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ name: 'Spring', isStackable: false });
  });

  it('sends the choice when the owner allows combining', async () => {
    const created = api();
    const user = userEvent.setup();
    renderWithProviders(<PromotionList />, { session });

    await user.click(await screen.findByRole('button', { name: 'Add promotion' }));
    await user.type(screen.getByLabelText('Name'), 'Loyalty');
    await user.type(screen.getByLabelText(/Percent/), '5');
    await user.click(screen.getByLabelText('Can be combined with other promotions'));
    await user.click(screen.getByRole('button', { name: 'Create promotion' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ name: 'Loyalty', isStackable: true });
  });
});
