/** A request either produced data or says why not, so a failure never renders as an empty page. */
export type Loaded<T> = { ok: true; data: T } | { ok: false; status: number | null; message: string };

export const OFFLINE_MESSAGE = "Couldn't reach Cortex. Check your connection and try again.";

/** The API's `error` text. Validation failures put an object there, which cannot be rendered. */
export function errorMessage(body: unknown, fallback: string): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error ? error : fallback;
}

/** `pick` returns undefined when the body is not what was asked for. */
export async function load<T>(request: () => Promise<Response>, pick: (body: unknown) => T | undefined): Promise<Loaded<T>> {
  let res: Response;
  try {
    res = await request();
  } catch {
    return { ok: false, status: null, message: OFFLINE_MESSAGE };
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    return { ok: false, status: res.status, message: errorMessage(body, `The server answered with status ${res.status}.`) };
  }
  const data = pick(body);
  return data === undefined
    ? { ok: false, status: res.status, message: 'The server sent a response that could not be read.' }
    : { ok: true, data };
}

export function listOf<T>(key: string) {
  return (body: unknown): T[] | undefined => {
    const list = (body as Record<string, unknown> | null)?.[key];
    return Array.isArray(list) ? (list as T[]) : undefined;
  };
}
