const IDENTITY = 'https://account.onesa.eu/register';
export const REGISTERED = 'onesaai://account/registered';

type OpenBrowser = (url: string, callback: string) => Promise<{ type: string; url?: string }>;

/** Opens the shared Onesa registration. True only when it returned to this app at the exact callback. */
export async function registerWithOnesa(open: OpenBrowser, platform: string, audience: 'user' | 'admin'): Promise<boolean> {
  if (!['ios', 'android'].includes(platform) || !['user', 'admin'].includes(audience)) throw new Error('Unsupported registration entry.');
  const result = await open(`${IDENTITY}?audience=${audience}&product=ai&platform=${platform}`, REGISTERED);
  if (result.type !== 'success') return false;
  if (result.url !== REGISTERED) throw new Error('Registration did not return to this app.');
  return true;
}
