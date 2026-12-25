import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiRequest, safePath } from '../src/index';

afterEach(() => vi.unstubAllGlobals());

describe('apiRequest', () => {
  it('sends cookies, JSON and the CSRF header on writes', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest('http://api.test', '/v1/x', { body: { a: 1 } })).resolves.toEqual({
      ok: true,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('http://api.test/v1/x');
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', body: '{"a":1}' });
    expect(init.headers).toMatchObject({ 'x-eds-csrf': '1', 'content-type': 'application/json' });
  });

  it('turns the error envelope into an ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ error: { code: 'invalid_credentials', message: 'Nope' } }), {
          status: 401,
        }),
    );
    const e = await apiRequest('http://api.test', '/v1/x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 401, code: 'invalid_credentials', message: 'Nope' });
  });

  it('reports network failures plainly', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(apiRequest('http://api.test', '/v1/x')).rejects.toMatchObject({
      status: 0,
      code: 'network',
    });
  });
});

describe('safePath', () => {
  it('allows same-app paths only', () => {
    expect(safePath('/home', '/')).toBe('/home');
    expect(safePath('//evil.test', '/')).toBe('/');
    expect(safePath('https://evil.test', '/')).toBe('/');
    expect(safePath('/\\evil', '/')).toBe('/');
    expect(safePath(null, '/switch')).toBe('/switch');
  });
});
