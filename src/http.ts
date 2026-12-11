export function platformRequest(
  base: string,
  path: string,
  token: string,
  options: RequestInit,
  params?: URLSearchParams,
): Promise<Response> {
  const url = new URL(base + path);
  if (!path.startsWith('/') || path.startsWith('//') || url.origin !== new URL(base).origin) {
    throw new Error('invalid platform relay path');
  }
  url.searchParams.set('token', token);
  params?.forEach((value, key) => url.searchParams.set(key, value));
  return fetch(url, { ...options, signal: AbortSignal.timeout(60_000), redirect: 'error' });
}
