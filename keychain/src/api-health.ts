/**
 * One yes or no answer of the API's `/health/api`. Only the API saying `false` counts as no: a
 * failed or slow lookup, or an API from before the field, counts as yes, and what the page then
 * sends is refused with its own message.
 */
export async function healthSays(
  field: 'wallet' | 'sponsor_without_credential',
  apiUrl: string,
  get: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await get(`${apiUrl}/health/api`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return true;
    const body = (await response.json()) as Record<string, unknown> | null;
    return body?.[field] !== false;
  } catch {
    return true;
  }
}
