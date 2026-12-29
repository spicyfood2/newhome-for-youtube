import { expect, it, vi } from 'vitest';
import { openShield } from '../../src/platform/open-shield';

const id = 'Ab_c-567890';
const options = { url: 'https://www.youtube.com/watch?v=' + id, incognito: true };
it.each([
  [{ incognito: true }, true, true],
  [{ incognito: true }, false, true],
  [null, false, true],
  [null, true, false],
  [undefined, false, false],
  [{ incognito: false }, false, false],
] as const)('handles window %j with access %s', async (win, access, ok) => {
  const create = vi.fn(async () => win);
  const allowed = vi.fn(async () => access);
  expect(await openShield(id, { create, allowed })).toEqual(
    ok ? { ok: true } : { ok: false, reason: 'failed' },
  );
  expect(create.mock.calls).toEqual([[options]]);
  expect(allowed).toHaveBeenCalledTimes(win === null ? 1 : 0);
});
it.each([
  ['Incognito mode is disabled.', 'policy_blocked'],
  ['Blocked by policy', 'policy_blocked'],
  ['Incognito access not allowed', 'incognito_not_allowed'],
  ['Extension is not allowed in incognito mode', 'incognito_not_allowed'],
  ['Window failed <img src=x>', 'failed'],
])('classifies %s without retrying or leaking errors', async (error, reason) => {
  const create = vi.fn().mockRejectedValue(new Error(error));
  const allowed = vi.fn();
  expect(await openShield(id, { create, allowed })).toEqual({ ok: false, reason });
  expect(create.mock.calls).toEqual([[options]]);
  expect(allowed).not.toHaveBeenCalled();
});
it('rejects invalid input before any API and fails closed if access cannot be confirmed', async () => {
  const api = {
    create: vi.fn(async () => null),
    allowed: vi.fn().mockRejectedValue(new Error('unavailable')),
  };
  expect(await openShield('bad/url', api)).toEqual({ ok: false, reason: 'failed' });
  expect(api.create).not.toHaveBeenCalled();
  expect(await openShield(id, api)).toEqual({ ok: false, reason: 'failed' });
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.allowed).toHaveBeenCalledOnce();
});
