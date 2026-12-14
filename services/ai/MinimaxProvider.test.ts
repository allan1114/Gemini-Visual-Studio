import { describe, it, expect, vi, afterEach } from 'vitest';
import { MinimaxProvider } from './MinimaxProvider';
import { PROVIDERS } from '../../constants';
import { ErrorHandler } from '../../utils/errorHandler';

describe('MinimaxProvider.generateImage (legacy image-01)', () => {
  it('defaults to image-01 (cheapest on the Starter Token Plan)', () => {
    expect(PROVIDERS.minimax.defaultImageModel).toBe('image-01');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('POSTs to /image_generation with Bearer auth + aspect_ratio and returns a data URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { image_base64: ['abc123'] }, base_resp: { status_code: 0 } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'mm-key-123',
      imageModelId: 'image-01',
    });
    const result = await provider.generateImage({
      prompt: 'a cat',
      aspectRatio: '16:9',
      imageSize: '1K',
      model: 'flash',
    });

    expect(result.url).toBe('data:image/jpeg;base64,abc123');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${PROVIDERS.minimax.defaultBaseUrl}/image_generation`);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer mm-key-123');
    expect(JSON.parse(init.body)).toMatchObject({
      model: 'image-01',
      aspect_ratio: '16:9',
      response_format: 'base64',
    });
  });

  it('routes through the /api/minimax proxy when running in a browser with the default endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { image_base64: ['abc123'] }, base_resp: { status_code: 0 } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    // Simulate a browser so the provider chooses the same-origin proxy path.
    vi.stubGlobal('window', {} as typeof globalThis);

    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'mm-key-123',
      imageModelId: 'image-01',
    });
    await provider.generateImage({
      prompt: 'a cat',
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/minimax');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-mm-key']).toBe('mm-key-123');
    expect(headers['x-mm-path']).toBe('image_generation');
  });

  it('truncates image prompts to the MiniMax 1500-character limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { image_base64: ['abc123'] }, base_resp: { status_code: 0 } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'k',
      imageModelId: 'image-01',
    });
    await provider.generateImage({
      prompt: 'x'.repeat(2000),
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
    });

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.prompt).toHaveLength(1499);
  });

  it('throws SAFETY_BLOCK on a 400 with content-policy text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => 'request blocked by content policy',
      })
    );
    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'k',
      imageModelId: 'image-01',
    });
    await expect(
      provider.generateImage({ prompt: 'x', aspectRatio: '1:1', imageSize: '1K', model: 'flash' })
    ).rejects.toThrow(/SAFETY_BLOCK/);
  });

  it('treats a non-zero base_resp.status_code as a Model Refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ base_resp: { status_code: 1004, status_msg: 'invalid api key' } }),
      })
    );
    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'k',
      imageModelId: 'image-01',
    });
    await expect(
      provider.generateImage({ prompt: 'x', aspectRatio: '1:1', imageSize: '1K', model: 'flash' })
    ).rejects.toThrow(/Model Refusal/);
  });

  it('throws EMPTY_RESPONSE when no image is returned', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { image_base64: [] }, base_resp: { status_code: 0 } }),
      })
    );
    const provider = new MinimaxProvider({
      type: 'minimax',
      apiKey: 'k',
      imageModelId: 'image-01',
    });
    await expect(
      provider.generateImage({ prompt: 'x', aspectRatio: '1:1', imageSize: '1K', model: 'flash' })
    ).rejects.toThrow(/EMPTY_RESPONSE/);
  });
});

describe('MinimaxProvider.generateImage (H3 opt-in)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const H3 = 'MiniMax-H3-Image';
  const gen = (provider: MinimaxProvider, imageSize: '1K' | '2K' | '4K' = '4K') =>
    provider.generateImage({ prompt: 'a cat', aspectRatio: '16:9', imageSize, model: 'pro' });

  it('sends MiniMax-H3-Image to /images/generations with b64_json, capping 4K to 2K', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ b64_json: 'h3img', size: '2720x1536' }],
        usage: { input_tokens: 10, output_tokens: 20 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await gen(
      new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 })
    );

    expect(result).toEqual({
      url: 'data:image/jpeg;base64,h3img',
      inputTokens: 10,
      outputTokens: 20,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${PROVIDERS.minimax.defaultBaseUrl}/images/generations`);
    expect(JSON.parse(init.body)).toEqual({
      model: 'MiniMax-H3-Image',
      prompt: 'a cat',
      n: 1,
      aspect_ratio: '16:9',
      area: '2K',
      response_format: 'b64_json',
    });
  });

  it('routes H3 through the proxy with the images/generations path', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ b64_json: 'x' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {} as typeof globalThis);

    await gen(new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 }), '1K');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/minimax');
    expect((init.headers as Record<string, string>)['x-mm-path']).toBe('images/generations');
    expect(JSON.parse(init.body).area).toBe('1K');
  });

  it('maps a per-image safety error (HTTP 200) to SAFETY_BLOCK', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ error: { code: '1027', message: 'safety' } }] }),
      })
    );
    await expect(
      gen(new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 }))
    ).rejects.toThrow('SAFETY_BLOCK');
  });

  it('maps other per-image errors to Model Refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ error: { code: '1000', message: 'generation failed' } }] }),
      })
    );
    await expect(
      gen(new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 }))
    ).rejects.toThrow(/Model Refusal: generation failed/);
  });

  it('maps a 422 to SAFETY_BLOCK', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 422, text: async () => '{}' })
    );
    await expect(
      gen(new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 }))
    ).rejects.toThrow('SAFETY_BLOCK');
  });

  it('maps a 504 to BILLED_TIMEOUT and is sent exactly once under withRetry (no double-billing)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 504, text: async () => 'timeout' });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 });
    const err = await ErrorHandler.withRetry(() => gen(provider), 2, 0).catch((e) => e);
    expect(err.message).toMatch(/^BILLED_TIMEOUT/);
    expect(err.message).not.toMatch(/REFUSAL/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not truncate H3 prompts to the legacy 1500-char limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ b64_json: 'x' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await new MinimaxProvider({ type: 'minimax', apiKey: 'k', imageModelId: H3 }).generateImage({
      prompt: 'x'.repeat(3000),
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).prompt).toHaveLength(3000);
  });
});

describe('MinimaxProvider.editImage (subject-reference generation)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const okResponse = () => ({
    ok: true,
    json: async () => ({ data: { image_base64: ['ref123'] }, base_resp: { status_code: 0 } }),
  });

  it('POSTs to /image_generation with a single character subject_reference', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'mm-key-123' });
    const result = await provider.editImage({
      prompt: 'the same girl by a library window',
      aspectRatio: '16:9',
      imageSize: '1K',
      model: 'flash',
      image: { base64: 'aGVsbG8=', mimeType: 'image/png' },
    });

    expect(result.url).toBe('data:image/jpeg;base64,ref123');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${PROVIDERS.minimax.defaultBaseUrl}/image_generation`);
    const body = JSON.parse(init.body);
    expect(body.subject_reference).toEqual([
      { type: 'character', image_file: 'data:image/png;base64,aGVsbG8=' },
    ]);
    // The H3 default has no subject_reference, so edits use the legacy model.
    expect(body).toMatchObject({
      model: 'image-01',
      aspect_ratio: '16:9',
      response_format: 'base64',
    });
  });

  it('strips an existing data-URL prefix instead of double-wrapping it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'k' });
    await provider.editImage({
      prompt: 'p',
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
      image: { base64: 'data:image/jpeg;base64,Zm9v', mimeType: 'image/jpeg' },
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.subject_reference[0].image_file).toBe('data:image/jpeg;base64,Zm9v');
  });

  it('leads with an identity anchor and drops the text description + Avoid list', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'k' });
    await provider.editImage({
      prompt: 'Task: beach portrait. Logic: smiling. Avoid: 臉部扭曲, 五官錯位',
      systemInstruction: 'Features to maintain: blonde hair, blue eyes',
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
      image: { base64: 'Zm9v', mimeType: 'image/png' },
    });

    const { prompt } = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(prompt).toMatch(/^The person in this image is exactly the same person/);
    expect(prompt).toMatch(/Task: beach portrait\. Logic: smiling\.$/);
    expect(prompt).not.toMatch(/Avoid|blonde/);
  });

  it('passes a WebP reference through unchanged outside the browser (no canvas)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'k' });
    await provider.editImage({
      prompt: 'p',
      aspectRatio: '1:1',
      imageSize: '1K',
      model: 'flash',
      image: { base64: 'd2VicA==', mimeType: 'image/webp' },
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.subject_reference[0].image_file).toBe('data:image/webp;base64,d2VicA==');
  });
});

describe('MinimaxProvider.testKey', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns true on a successful chat ping', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'pong' } }] }),
      })
    );
    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'valid' });
    await expect(provider.testKey()).resolves.toBe(true);
  });

  it('returns false when the request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'unauthorized' })
    );
    const provider = new MinimaxProvider({ type: 'minimax', apiKey: 'bad' });
    await expect(provider.testKey()).resolves.toBe(false);
  });
});
