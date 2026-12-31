import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from './fal';

function getImage(contentType: string | null, status = 200) {
  const upstream = new Response(new Uint8Array([1, 2, 3]), { status });
  if (contentType) upstream.headers.set('Content-Type', contentType);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);
  const image = encodeURIComponent('https://v3.fal.media/files/x');
  return handler(new Request(`https://app.example/api/fal?image=${image}`));
}

describe('fal image proxy', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'application/xhtml+xml'])(
    'refuses to relay %s on the app origin',
    async (type) => {
      const res = await getImage(type);
      expect(res.status).toBe(415);
      expect(res.headers.get('Content-Type')).toMatch(/^text\/plain/);
    }
  );

  it.each([
    ['image/png', 'image/png'],
    ['IMAGE/JPEG; charset=binary', 'image/jpeg'],
    [null, 'image/png'],
  ])('relays raster type %s with nosniff', async (type, expected) => {
    const res = await getImage(type);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe(expected);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect((await res.arrayBuffer()).byteLength).toBe(3);
  });

  it('keeps the upstream error status without relaying its body', async () => {
    const res = await getImage('text/html', 404);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('Upstream image request failed.');
  });
});
