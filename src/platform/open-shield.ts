import { buildShieldWatchUrl, type ShieldResult } from './messages';

interface WindowsApi {
  create: (options: {
    url: string;
    incognito: true;
  }) => Promise<{ incognito: boolean } | null | undefined>;
  allowed: () => Promise<boolean>;
}

export async function openShield(videoId: string, api: WindowsApi): Promise<ShieldResult> {
  try {
    const url = buildShieldWatchUrl(videoId);
    const win = await api.create({ url, incognito: true });
    // Chrome hides the new window from extensions without private access.
    // Only an error-free null with access confirmed OFF is equivalent to success.
    if (win?.incognito === true || (win === null && (await api.allowed()) === false))
      return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/policy|administrator|incognito (?:mode )?is disabled/i.test(message))
      return { ok: false, reason: 'policy_blocked' };
    if (
      /incognito.*(?:not allowed|denied|permission)|(?:not allowed|denied|permission).*incognito/i.test(
        message,
      )
    )
      return { ok: false, reason: 'incognito_not_allowed' };
  }
  return { ok: false, reason: 'failed' };
}
