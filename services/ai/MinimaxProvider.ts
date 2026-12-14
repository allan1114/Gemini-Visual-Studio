import { PROVIDERS } from '../../constants';
import {
  AIProvider,
  ImageEditRequest,
  ImageGenRequest,
  ImageGenResult,
  ImageInpaintRequest,
  ImagePart,
  ResolvedEndpoint,
  TextRequest,
  TextResult,
} from './types';

/**
 * Provider for MiniMax (international edition, https://api.minimax.io). Built
 * with `fetch` so it adds no SDK weight.
 *
 * - Text-to-image with the H3 models (`MiniMax-H3-Image-Highspeed`, the default, and
 *   `MiniMax-H3-Image`) POSTs to `/images/generations` with
 *   `response_format: "b64_json"` and reads `data[0].b64_json`. That endpoint
 *   is NOT idempotent (a retry charges again) and can return HTTP 200 with a
 *   per-image `error`, which we map to SAFETY_BLOCK / Model Refusal. `area` is
 *   capped at 2K: the app downsizes to ~1536px anyway, and a 4K base64 body
 *   would exceed the Vercel proxy's ~4.5 MB response limit.
 * - Legacy models (e.g. `image-01`, still accepted for saved keys) POST to
 *   `/image_generation` with MiniMax's own request shape (`model` / `prompt` / `aspect_ratio` / `response_format`). MiniMax
 *   accepts the app's aspect ratios verbatim (`1:1`, `3:4`, `4:3`, `9:16`,
 *   `16:9`), so no size-string mapping is needed. The response carries an array
 *   of raw base64 strings in `data.image_base64`, which we wrap into a data URL
 *   so the downstream WebP pipeline isn't tripped up.
 * - Text + vision route through the OpenAI-compatible `/text/chatcompletion_v2`
 *   endpoint, whose `model` field selects the LLM (default `MiniMax-Text-01`).
 * - `editImage` is implemented as subject-reference generation: MiniMax's
 *   `subject_reference` field takes a single reference image with a clear
 *   subject and generates a new image that preserves the subject's key
 *   characteristics. That matches exactly how this app uses editImage (whole
 *   image "edit" and avatar synthesis both ask for identity-consistent
 *   variations of an uploaded photo). MiniMax only accepts JPG/JPEG/PNG
 *   references, so WebP sources from the app's pipeline are re-encoded to JPEG
 *   via canvas when running in a browser.
 * - Mask-based inpainting / background removal remain documented stubs
 *   (MiniMax has no mask API); failures are normalized to the shared
 *   SAFETY_BLOCK / Model Refusal contract so the Pro->Flash fallback still holds.
 *
 * CORS: MiniMax does not send CORS headers, so browsers can't call it directly.
 * When the default endpoint is used in a browser, requests are routed through
 * the bundled same-origin `/api/minimax` proxy (see api/minimax.ts), mirroring
 * the fal.ai handling. A custom `baseUrl` is treated as the user's own
 * CORS-enabled proxy and called directly with a Bearer header. (The static
 * GitHub Pages host has no serverless function, so there the Base URL override
 * is the only way to supply a working proxy.)
 */

function clean(base64: string): string {
  return base64.split(',')[1] || base64;
}

/** MiniMax wraps successful HTTP 200 responses in a status envelope. */
interface MinimaxBaseResp {
  status_code?: number;
  status_msg?: string;
}

const MINIMAX_IMAGE_PROMPT_LIMIT = 1499;
/** Model used for the legacy /image_generation endpoint (subject_reference edits). */
const LEGACY_IMAGE_MODEL = 'image-01';
/** H3 per-image error codes for content-safety rejections (prompt / output). */
const SAFETY_CODES = new Set(['1026', '1027']);
/** Leads every subject-reference prompt so the 1499-char cap never cuts it. */
const IDENTITY_ANCHOR =
  'The person in this image is exactly the same person as in the reference image: identical face, facial features, face shape, hairstyle and skin tone.';

function isH3(modelId: string): boolean {
  return /^MiniMax-H3-Image/i.test(modelId);
}

function limitImagePrompt(prompt: string): string {
  return prompt.length > MINIMAX_IMAGE_PROMPT_LIMIT
    ? prompt.slice(0, MINIMAX_IMAGE_PROMPT_LIMIT)
    : prompt;
}

export class MinimaxProvider implements AIProvider {
  readonly type = 'minimax' as const;
  private baseUrl: string;
  private imageModelId: string;
  private textModelId: string;
  private useProxy: boolean;

  constructor(private endpoint: ResolvedEndpoint) {
    this.baseUrl = (endpoint.baseUrl || PROVIDERS.minimax.defaultBaseUrl).replace(/\/$/, '');
    this.imageModelId = endpoint.imageModelId || PROVIDERS.minimax.defaultImageModel;
    this.textModelId = endpoint.textModelId || PROVIDERS.minimax.defaultTextModel;
    // Browsers can't call api.minimax.io directly (no CORS). When using the
    // default endpoint in a browser, route through the bundled /api/minimax
    // proxy. A custom baseUrl is treated as the user's own CORS-enabled proxy
    // and called directly with an Authorization header.
    this.useProxy =
      typeof window !== 'undefined' && this.baseUrl === PROVIDERS.minimax.defaultBaseUrl;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.endpoint.apiKey}`,
    };
  }

  private async post(path: string, body: unknown): Promise<any> {
    const res = this.useProxy
      ? await fetch('/api/minimax', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-mm-key': this.endpoint.apiKey,
            'x-mm-path': path.replace(/^\//, ''),
          },
          body: JSON.stringify(body),
        })
      : await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
        });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // H3 returns 422 for prompt/output safety rejections.
      if (res.status === 422) throw new Error('SAFETY_BLOCK');
      // Proxy/gateway timeout: MiniMax may still finish and bill the image.
      // BILLED_TIMEOUT is non-retryable in ErrorHandler.withRetry and isn't a
      // REFUSAL, so neither the facade nor the hook re-sends (double-billing).
      if (res.status === 504) {
        throw new Error(
          'BILLED_TIMEOUT: MiniMax took too long to respond. The image may still be charged — check your MiniMax usage before retrying.'
        );
      }
      // Normalize content-policy rejections to the shared safety contract.
      if (res.status === 400 && /content[_ ]?policy|safety|moderation|sensitive/i.test(text)) {
        throw new Error('SAFETY_BLOCK');
      }
      throw new Error(`Model Refusal: ${text.slice(0, 120)}...`);
    }
    const json = await res.json();
    // MiniMax returns HTTP 200 even for logical failures; the real status is in
    // base_resp (status_code 0 = success).
    const base: MinimaxBaseResp | undefined = json?.base_resp;
    if (base && base.status_code != null && base.status_code !== 0) {
      const msg = base.status_msg || '';
      if (/safety|sensitive|content[_ ]?policy|moderation/i.test(msg)) {
        throw new Error('SAFETY_BLOCK');
      }
      throw new Error(`Model Refusal: ${msg.slice(0, 120)}`);
    }
    return json;
  }

  /** Shared /image_generation call: folds the system instruction into the
   *  prompt (MiniMax has no system field), posts, and unwraps the base64 result. */
  private async imageGeneration(
    req: ImageGenRequest,
    extra: Record<string, unknown> = {}
  ): Promise<ImageGenResult> {
    const rawPrompt = req.systemInstruction
      ? `${req.systemInstruction}\n\n${req.prompt}`
      : req.prompt;
    const json = await this.post('/image_generation', {
      model: isH3(this.imageModelId) ? LEGACY_IMAGE_MODEL : this.imageModelId,
      prompt: limitImagePrompt(rawPrompt),
      aspect_ratio: req.aspectRatio,
      response_format: 'base64',
      n: 1,
      ...extra,
    });
    const b64 = json?.data?.image_base64?.[0];
    if (!b64) throw new Error('EMPTY_RESPONSE: No image data was returned.');
    // MiniMax returns raw base64 (JPEG); inline as a data URL. No token usage reported.
    return { url: `data:image/jpeg;base64,${clean(b64)}`, inputTokens: 0, outputTokens: 0 };
  }

  /**
   * MiniMax `subject_reference` only accepts JPG/JPEG/PNG. The app's storage
   * pipeline re-encodes everything to WebP, so convert to JPEG via canvas when
   * a DOM is available; otherwise pass the original data URL through and let
   * the API report the failure.
   */
  private async toReferenceDataUrl(img: ImagePart): Promise<string> {
    const dataUrl = `data:${img.mimeType};base64,${clean(img.base64)}`;
    if (/jpe?g|png/i.test(img.mimeType) || typeof document === 'undefined') return dataUrl;
    try {
      const el = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = dataUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = el.naturalWidth;
      canvas.height = el.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return dataUrl;
      ctx.drawImage(el, 0, 0);
      return canvas.toDataURL('image/jpeg', 0.92);
    } catch {
      return dataUrl;
    }
  }

  /** H3 text-to-image via /images/generations (OpenAI-style shape). */
  private async h3Generation(req: ImageGenRequest): Promise<ImageGenResult> {
    const prompt = req.systemInstruction ? `${req.systemInstruction}\n\n${req.prompt}` : req.prompt;
    const json = await this.post('/images/generations', {
      model: this.imageModelId,
      prompt,
      n: 1,
      aspect_ratio: req.aspectRatio,
      // ponytail: 4K capped to 2K (proxy body limit); lift if the proxy streams URLs instead.
      area: req.imageSize === '1K' ? '1K' : '2K',
      response_format: 'b64_json',
    });
    const item = json?.data?.[0];
    if (item?.error) {
      if (SAFETY_CODES.has(String(item.error.code))) throw new Error('SAFETY_BLOCK');
      throw new Error(
        `Model Refusal: ${String(item.error.message || item.error.code).slice(0, 120)}`
      );
    }
    if (!item?.b64_json) throw new Error('EMPTY_RESPONSE: No image data was returned.');
    return {
      url: `data:image/jpeg;base64,${clean(item.b64_json)}`,
      inputTokens: json?.usage?.input_tokens || 0,
      outputTokens: json?.usage?.output_tokens || 0,
    };
  }

  async generateImage(req: ImageGenRequest): Promise<ImageGenResult> {
    return isH3(this.imageModelId) ? this.h3Generation(req) : this.imageGeneration(req);
  }

  /**
   * Generation with a reference image: the source image goes into MiniMax's
   * `subject_reference` (single image, `type: "character"`), and the model
   * produces a new image that preserves the subject's key characteristics —
   * the identity-consistent variation the edit/avatar flows ask for.
   */
  async editImage(req: ImageEditRequest): Promise<ImageGenResult> {
    // Identity comes from subject_reference; text must not compete with it.
    // - The facade's systemInstruction carries a text "identity description"
    //   produced by MiniMax-Text-01, which can't reliably see images, so it
    //   often describes a different person — drop it.
    // - MiniMax has no negative prompt: an "Avoid: 臉部扭曲、五官錯位…" tail
    //   is read as positive tokens and drifts the face — drop it.
    // ponytail: strips the facade's "Avoid:" suffix by pattern; add a
    // negativePrompt field to ImageGenRequest if another provider needs it.
    const userPrompt = req.prompt.replace(/\s*Avoid:[\s\S]*$/, '');
    const prompt = `${IDENTITY_ANCHOR}\n\n${userPrompt}`;
    return this.imageGeneration(
      { ...req, prompt, systemInstruction: undefined },
      {
        subject_reference: [
          { type: 'character', image_file: await this.toReferenceDataUrl(req.image) },
        ],
      }
    );
  }

  async inpaintImage(_req: ImageInpaintRequest): Promise<ImageGenResult> {
    throw new Error('NOT_SUPPORTED: Inpainting is not yet implemented for MiniMax.');
  }

  async removeBackground(_req: ImageEditRequest): Promise<ImageGenResult> {
    throw new Error('NOT_SUPPORTED: Background removal is not yet implemented for MiniMax.');
  }

  private buildMessages(req: TextRequest) {
    const content: any[] = [{ type: 'text', text: req.prompt }];
    for (const img of req.images || []) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:${img.mimeType};base64,${clean(img.base64)}` },
      });
    }
    const messages: any[] = [];
    if (req.systemInstruction) messages.push({ role: 'system', content: req.systemInstruction });
    messages.push({ role: 'user', content });
    return messages;
  }

  async generateText(req: TextRequest): Promise<TextResult> {
    const json = await this.post('/text/chatcompletion_v2', {
      model: this.textModelId,
      messages: this.buildMessages(req),
      ...(req.temperature != null ? { temperature: req.temperature } : {}),
      ...(req.maxOutputTokens ? { max_tokens: req.maxOutputTokens } : {}),
    });
    return {
      text: json?.choices?.[0]?.message?.content || '',
      inputTokens: json?.usage?.prompt_tokens || 0,
      outputTokens: json?.usage?.completion_tokens || 0,
    };
  }

  async generateJson<T>(
    req: TextRequest
  ): Promise<{ data: T; inputTokens: number; outputTokens: number }> {
    // MiniMax v2 chat may not honor response_format reliably — steer to JSON and
    // parse defensively.
    const steer = `${req.prompt}\n\nReturn ONLY valid JSON with no commentary or code fences.`;
    const json = await this.post('/text/chatcompletion_v2', {
      model: this.textModelId,
      messages: this.buildMessages({ ...req, prompt: steer }),
      ...(req.temperature != null ? { temperature: req.temperature } : {}),
    });
    const raw = json?.choices?.[0]?.message?.content || '';
    const match = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    return {
      data: JSON.parse(match ? match[0] : raw) as T,
      inputTokens: json?.usage?.prompt_tokens || 0,
      outputTokens: json?.usage?.completion_tokens || 0,
    };
  }

  async testKey(): Promise<boolean> {
    try {
      await this.post('/text/chatcompletion_v2', {
        model: this.textModelId,
        messages: [{ role: 'user', content: 'ping' }],
      });
      return true;
    } catch {
      return false;
    }
  }
}
