import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

/** Error envelope every EduSaaS API returns: { error: { code, message, details } }. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Calls an EduSaaS API from the browser with its httpOnly session cookie.
 * Writes carry the CSRF header the APIs require for cookie sessions.
 */
export async function apiRequest<T>(
  baseUrl: string,
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  let res: Response;
  try {
    res = await fetch(new URL(path, baseUrl), {
      method,
      credentials: 'include',
      headers: {
        accept: 'application/json',
        ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'GET' ? {} : { 'x-eds-csrf': '1' }),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch {
    throw new ApiError(
      0,
      'network',
      'The service could not be reached. Check your connection and try again.',
    );
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const e = (
      json as { error?: { code?: string; message?: string; details?: unknown } } | undefined
    )?.error;
    throw new ApiError(
      res.status,
      e?.code ?? 'error',
      e?.message ?? `Request failed (${res.status})`,
      e?.details,
    );
  }
  return json as T;
}

export const passkeysSupported = () => typeof window !== 'undefined' && browserSupportsWebAuthn();

/** Runs the browser's passkey prompt for sign-in. Returns null if the person cancels. */
export async function getPasskey(options: PublicKeyCredentialRequestOptionsJSON) {
  try {
    return await startAuthentication({ optionsJSON: options });
  } catch (e) {
    if (isCancel(e)) return null;
    throw e;
  }
}

/** Runs the browser's passkey prompt to create a new passkey. Returns null if the person cancels. */
export async function createPasskey(options: PublicKeyCredentialCreationOptionsJSON) {
  try {
    return await startRegistration({ optionsJSON: options });
  } catch (e) {
    if (isCancel(e)) return null;
    throw e;
  }
}

function isCancel(e: unknown): boolean {
  const name = (e as { name?: string })?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

/** Reads `#a=1&b=2` and removes it from the address bar, so tokens do not linger in history. */
export function takeHashParams(): URLSearchParams {
  if (typeof window === 'undefined' || !window.location.hash) return new URLSearchParams();
  const params = new URLSearchParams(window.location.hash.slice(1));
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return params;
}

/** Same-app paths only: "/x", never "//host" or a full URL. */
export function safePath(v: string | null | undefined, fallback: string): string {
  if (!v || !v.startsWith('/') || v.startsWith('//') || v.includes('\\')) return fallback;
  return v;
}

export type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON };
