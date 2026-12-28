import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import modelHubCopy from '../shared/modelhub-copy.json' with { type: 'json' };
import {
  generateModelHubMedia,
  listModelHubModels,
  modelHubBaseUrl,
  prepareModelHubRequest,
} from '../server/providers/modelhub.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { classifyNodeError } from '../web/src/utils/monetization.ts';
import { makeValidPng } from './fixtures/media.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const SAMPLE_MODELS = {
  data: [
    {
      id: 'seedance-2.6',
      display_name: 'Seedance 2.6 自动路由',
      media_type: 'video',
      provider: 'router',
      description: 'Seedance 2.6 multi-reference video model.',
      pricing: { kind: 'per_second_range', unit: 'second', resolutions: { '720p': { min: 39, max: 39 } } },
      parameters: [
        { name: 'model', type: 'string', required: true },
        { name: 'prompt', type: 'string', required: true },
        { name: 'ratio', type: 'string', default: '9:16', accepted_values: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] },
        { name: 'resolution', type: 'string', default: '720p', accepted_values: ['720p', '1080p', '4k'] },
        { name: 'duration', type: 'number', default: '5', accepted_values: ['4', '5', '10', '15', '30'] },
        { name: 'functionMode', type: 'string', default: 'omni_reference', accepted_values: ['first_last_frames', 'omni_reference'] },
        { name: 'generate_audio', type: 'boolean', default: 'true' },
      ],
    },
    {
      id: 'seedance-2.6-flash',
      display_name: 'Seedance 2.6 Flash 自动路由',
      media_type: 'video',
      provider: 'router',
      parameters: [
        { name: 'resolution', accepted_values: ['480p', '720p', '1080p'] },
        { name: 'duration', accepted_values: ['4', '5', '10', '30'] },
        { name: 'functionMode', accepted_values: ['first_last_frames', 'omni_reference'] },
      ],
    },
    {
      id: 'kling-4.5-preview',
      display_name: 'Kling 4.5 Preview 自动路由',
      media_type: 'video',
      provider: 'router',
      parameters: [
        { name: 'resolution', accepted_values: ['480p', '1080p'] },
        { name: 'functionMode', accepted_values: ['first_last_frames'] },
      ],
    },
    {
      id: 'gpt-image-2.6-flare',
      display_name: 'GPT Image 2.6 Flare 自动路由',
      media_type: 'image',
      provider: 'router',
      parameters: [
        { name: 'ratio', accepted_values: ['1:1', '16:9', '9:16'] },
        { name: 'resolution', accepted_values: ['1k', '2k', '4k'] },
        { name: 'quality', accepted_values: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { name: 'images' },
      ],
    },
    {
      id: 'seed-audio-1.5',
      display_name: 'Seed Audio 1.5 自动路由',
      media_type: 'audio',
      provider: 'router',
      pricing: { kind: 'per_second_by_mode', unit: 'second', modes: { tts: 0.5, omni_dubbing_audio: 0.5 } },
      parameters: [{ name: 'mode', accepted_values: ['omni_dubbing', 'tts'] }],
    },
  ],
};

const SAMPLE_PRICING = {
  schema_version: '1.0',
  service: 'ModelHub',
  currency: { international: { currency: 'USD', credits_per_unit: 600 } },
  models: [
    {
      slug: 'seedance-2.6',
      name: 'Seedance 2.6',
      modality: 'video',
      unit: 'second',
      pricing: { tiers: [{ resolution: '720p', credits_min: 39, usd_min: 0.065 }] },
      specs: {
        resolutions: ['720p', '1080p', '4k'],
        durations: [4, 5, 10, 15, 30],
        ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
        modes: ['first_last_frames', 'omni_reference'],
        supports_generate_audio: true,
      },
    },
    {
      slug: 'seedance-2.6-flash',
      name: 'Seedance 2.6 Flash',
      modality: 'video',
      unit: 'second',
      pricing: { tiers: [{ resolution: '720p', credits_min: 18, usd_min: 0.03 }] },
      specs: {
        resolutions: ['480p', '720p', '1080p'],
        durations: [4, 5, 10, 30],
        ratios: ['16:9', '9:16', '1:1'],
        modes: ['first_last_frames', 'omni_reference'],
        supports_generate_audio: true,
      },
    },
    {
      slug: 'kling-4.5-preview',
      name: 'Kling 4.5 Preview',
      modality: 'video',
      unit: 'second',
      pricing: { tiers: [{ resolution: '480p', credits_min: 28, usd_min: 0.0467 }] },
      specs: {
        resolutions: ['480p', '1080p'],
        durations: [4, 5, 10],
        ratios: ['16:9', '9:16'],
        modes: ['first_last_frames'],
        supports_generate_audio: true,
      },
    },
    {
      slug: 'gpt-image-2.6-flare',
      name: 'GPT Image 2.6 Flare',
      modality: 'image',
      unit: 'image',
      pricing: { tiers: [{ spec: '1k-low', credits_min: 12, usd_min: 0.02 }] },
      specs: {
        resolutions: ['1k', '2k', '4k'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max'],
        ratios: ['1:1', '16:9', '9:16'],
        supports_reference_image: true,
      },
    },
  ],
};

describe('ModelHub provider', () => {
  it('normalizes base URLs with or without trailing slash or /v1', () => {
    assert.equal(modelHubBaseUrl(undefined), 'https://modelhub.cc');
    assert.equal(modelHubBaseUrl('https://modelhub.cc/'), 'https://modelhub.cc');
    assert.equal(modelHubBaseUrl('https://modelhub.cc/v1'), 'https://modelhub.cc');
    assert.equal(modelHubBaseUrl('https://api.modelhub.cc/v1/'), 'https://api.modelhub.cc');
  });

  it('discovers models and live pricing without an API key and falls back if /api/pricing fails', async () => {
    const seen: string[] = [];
    const fetcher = (async (url: string) => {
      seen.push(url);
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      if (url.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const models = await listModelHubModels({ baseUrl: 'https://mh-discovery.example', forceRefresh: true, fetcher });
    assert.equal(models.length, 5);
    assert.ok(seen.includes('https://mh-discovery.example/v1/models'));
    assert.ok(seen.includes('https://mh-discovery.example/api/pricing'));

    const sd26 = models.find((m) => m.id === 'modelhub:seedance-2.6');
    assert.ok(sd26);
    assert.equal(sd26.displayName, 'Seedance 2.6');
    assert.equal(sd26.providerKind, 'modelhub');
    assert.equal(sd26.priceUsd, 0.065);
    assert.equal(sd26.priceLabel, 'ModelHub · from $0.065/s');
    assert.deepEqual(sd26.capabilities?.resolutions, ['720p', '1080p', '4k']);
    assert.equal(sd26.supportsAudioOutput, true);
    assert.equal(sd26.supportsFirstLastFrame, true);
    assert.equal(sd26.supportsReferenceImages, true);

    const kling = models.find((m) => m.id === 'modelhub:kling-4.5-preview');
    assert.equal(kling?.supportsFirstLastFrame, true);
    assert.equal(kling?.supportsReferenceImages, false);

    const img = models.find((m) => m.id === 'modelhub:gpt-image-2.6-flare');
    assert.equal(img?.priceLabel, 'ModelHub · from $0.020/img');
    assert.equal(img?.supportsReferenceImages, true);

    // Pricing endpoint outage still returns a valid catalog from /v1/models.
    const noPricingFetcher = (async (url: string) => {
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;
    const fallback = await listModelHubModels({
      baseUrl: 'https://mh-fallback.example',
      forceRefresh: true,
      fetcher: noPricingFetcher,
    });
    assert.equal(fallback.length, 5);
    assert.equal(fallback[0].displayName, 'Seedance 2.6');
    assert.equal(fallback[0].priceUsd, 0.065);
  });

  it('caches per origin, honors forceRefresh and preview isolation', async () => {
    let calls = 0;
    const fetcher = (async (url: string) => {
      if (url.endsWith('/v1/models')) {
        calls += 1;
        return jsonResponse(SAMPLE_MODELS);
      }
      return jsonResponse(SAMPLE_PRICING);
    }) as typeof fetch;

    await listModelHubModels({ baseUrl: 'https://mh-cache.example', preview: true, fetcher });
    assert.equal(calls, 1);
    // Preview did not populate the cache.
    await listModelHubModels({ baseUrl: 'https://mh-cache.example', fetcher });
    assert.equal(calls, 2);
    // Cache hit.
    await listModelHubModels({ baseUrl: 'https://mh-cache.example', fetcher });
    assert.equal(calls, 2);
    // Force refresh bypasses cache.
    await listModelHubModels({ baseUrl: 'https://mh-cache.example', forceRefresh: true, fetcher });
    assert.equal(calls, 3);
  });

  it('submits omni_reference and first_last_frames video jobs, polls through transient errors, and blocks invalid inputs', async () => {
    const calls: Array<{ url: string; method?: string; body?: any }> = [];
    let polls = 0;
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      if (url.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
      if (url.endsWith('/v1/videos/generations')) {
        calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
        return jsonResponse({ task_id: 'vid_task_123', status: 'queued' }, 202);
      }
      if (url.endsWith('/v1/videos/tasks/vid_task_123')) {
        polls += 1;
        if (polls === 1) return new Response('busy', { status: 429 });
        if (polls === 2) return jsonResponse({ task_id: 'vid_task_123', status: 'processing' });
        return jsonResponse({ task_id: 'vid_task_123', status: 'completed', video_url: 'https://cdn.example/out.mp4' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const baseUrl = 'https://mh-video.example';
    await listModelHubModels({ baseUrl, forceRefresh: true, fetcher });

    const res = await generateModelHubMedia({
      apiKey: 'pk_test_key',
      baseUrl,
      model: 'modelhub:seedance-2.6',
      modality: 'video',
      prompt: 'Camera pushes forward around @image_file_1 following @video_file_1',
      image: 'https://cdn.example/char.png',
      images: ['https://cdn.example/char.png', 'https://cdn.example/prop.png'],
      video: 'https://cdn.example/motion.mp4',
      audio: 'https://cdn.example/bgm.mp3',
      aspectRatio: '16:9',
      resolution: '1080P',
      duration: 5,
      generateAudio: true,
      pollMs: 1,
      fetcher,
    });
    assert.deepEqual(res, { urls: ['https://cdn.example/out.mp4'], predictionId: 'vid_task_123' });
    assert.deepEqual(calls[0].body, {
      model: 'seedance-2.6',
      prompt: 'Camera pushes forward around @image_file_1 following @video_file_1',
      ratio: '16:9',
      resolution: '1080p',
      duration: 5,
      functionMode: 'omni_reference',
      generate_audio: true,
      image_file_1: 'https://cdn.example/char.png',
      image_file_2: 'https://cdn.example/prop.png',
      video_file_1: 'https://cdn.example/motion.mp4',
      audio_file_1: 'https://cdn.example/bgm.mp3',
    });

    // first_last_frames payload with first + last frames.
    const flf = await prepareModelHubRequest({
      apiKey: 'pk_test_key',
      baseUrl,
      model: 'modelhub:seedance-2.6-flash',
      modality: 'video',
      prompt: 'Smooth transition',
      image: 'https://cdn.example/first.png',
      lastImage: 'https://cdn.example/last.png',
      aspectRatio: '16:9',
      resolution: '720p',
      duration: 4,
      fetcher,
    });
    assert.deepEqual(JSON.parse(String(flf.body)), {
      model: 'seedance-2.6-flash',
      prompt: 'Smooth transition',
      ratio: '16:9',
      resolution: '720p',
      duration: 4,
      functionMode: 'first_last_frames',
      image_file_1: 'https://cdn.example/first.png',
      image_file_2: 'https://cdn.example/last.png',
    });

    // kling-4.5-preview only supports first_last_frames; video references fail before dispatch.
    let dispatched = 0;
    await assert.rejects(
      generateModelHubMedia({
        apiKey: 'pk_test_key',
        baseUrl,
        model: 'modelhub:kling-4.5-preview',
        modality: 'video',
        prompt: 'Motion transfer',
        video: 'https://cdn.example/ref.mp4',
        beforeDispatch: async () => { dispatched += 1; },
        fetcher,
      }),
      /does not accept video or audio references; nothing was submitted/,
    );
    assert.equal(dispatched, 0);
  });

  it('uploads local files and buffers via multipart/form-data for video and image compositions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'opentv-mh-local-'));
    try {
      const localImage = join(dir, 'frame.png');
      await writeFile(localImage, makeValidPng());
      const baseUrl = 'https://mh-multipart.example';
      const fetcher = (async (url: string) => {
        if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
        return jsonResponse(SAMPLE_PRICING);
      }) as typeof fetch;
      await listModelHubModels({ baseUrl, forceRefresh: true, fetcher });

      const videoReq = await prepareModelHubRequest({
        apiKey: 'pk_local',
        baseUrl,
        model: 'modelhub:seedance-2.6',
        modality: 'video',
        prompt: 'Animate @image_file_1',
        image: localImage,
        fetcher,
      });
      assert.ok(videoReq.body instanceof FormData);
      assert.equal(videoReq.body.get('model'), 'seedance-2.6');
      assert.equal(videoReq.body.get('functionMode'), 'omni_reference');
      assert.ok(videoReq.body.get('image_file_1') instanceof Blob);

      const imageReq = await prepareModelHubRequest({
        apiKey: 'pk_local',
        baseUrl,
        model: 'modelhub:gpt-image-2.6-flare',
        modality: 'image',
        prompt: 'Restyle',
        images: [makeValidPng()],
        resolution: '2K',
        extraParams: { quality: 'high' },
        fetcher,
      });
      assert.ok(imageReq.endpoint.endsWith('/v1/images/compositions'));
      assert.ok(imageReq.body instanceof FormData);
      assert.equal(imageReq.body.get('resolution'), '2k');
      assert.equal(imageReq.body.get('quality'), 'high');
      assert.ok(imageReq.body.get('image_file_1') instanceof Blob);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('handles image generations (url and b64_json) and audio omni_dubbing / tts tasks', async () => {
    const seen: Array<{ url: string; body?: any }> = [];
    const pngBase64 = makeValidPng().toString('base64');
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      if (url.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
      const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      seen.push({ url, body });
      if (url.endsWith('/v1/images/generations')) {
        return jsonResponse({ data: [{ b64_json: pngBase64 }] });
      }
      if (url.endsWith('/v1/audio/generations')) {
        return jsonResponse({ task_id: 'aud_task_1', status: 'queued' }, 202);
      }
      if (url.endsWith('/v1/audio/tasks/aud_task_1')) {
        return jsonResponse({ task_id: 'aud_task_1', status: 'completed', outputs: { audio_urls: ['https://cdn.example/out.mp3'] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const baseUrl = 'https://mh-media.example';
    const img = await generateModelHubMedia({
      apiKey: 'pk_img',
      baseUrl,
      model: 'modelhub:gpt-image-2.6-flare',
      modality: 'image',
      prompt: 'Studio ceramic vase',
      aspectRatio: '1:1',
      resolution: '1k',
      fetcher,
    });
    assert.equal(img.outputs?.length, 1);
    assert.equal(img.outputs?.[0].mimeType, 'image/png');

    const tts = await generateModelHubMedia({
      apiKey: 'pk_aud',
      baseUrl,
      model: 'modelhub:seed-audio-1.5',
      modality: 'audio',
      prompt: 'Hello world',
      voice: 'voice_narrator_01',
      duration: 12,
      pollMs: 1,
      fetcher,
    });
    assert.deepEqual(tts.urls, ['https://cdn.example/out.mp3']);
    const audioSubmit = seen.find((c) => c.url.endsWith('/v1/audio/generations'));
    assert.deepEqual(audioSubmit?.body, {
      model: 'seed-audio-1.5',
      mode: 'tts',
      voice_id: 'voice_narrator_01',
      text: 'Hello world',
      max_duration_seconds: 12,
    });
  });

  it('verifies auth on testProvider, supports keyless catalogOnly sync, recovers videos, and loads older configs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-modelhub-'));
    try {
      const configPath = join(root, 'config.json');
      await writeFile(configPath, JSON.stringify({
        providers: [
          { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: false, baseUrl: 'https://queue.fal.run' },
        ],
      }));
      const service = new ProviderService(configPath, null as any);
      const providers = await service.listProviders();
      const mh = providers.find((p) => p.id === 'modelhub');
      assert.ok(mh, 'default ModelHub provider appears for older configs');
      assert.equal(mh.baseUrl, 'https://modelhub.cc');
      assert.equal(mh.enabled, false);

      // Text is rejected before dispatch.
      let dispatched = 0;
      await assert.rejects(
        service.generateText({
          model: 'modelhub:seedance-2.6',
          providerId: 'modelhub',
          messages: [{ role: 'user', content: 'hi' }],
          beforeDispatch: async () => { dispatched += 1; },
        }),
        /does not support text/i,
      );
      assert.equal(dispatched, 0);

      // Keyless catalogOnly sync works against public /v1/models + /api/pricing.
      globalThis.fetch = (async (url: any) => {
        const href = String(url);
        if (href.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
        if (href.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
        return jsonResponse({ error: { message: 'invalid api key' } }, 401);
      }) as typeof fetch;

      const synced = await service.testProvider('modelhub', { catalogOnly: true });
      assert.equal(synced.ok, true);
      assert.equal(synced.modelCount, 5);

      // Invalid API key fails testProvider with 401 instead of falsely succeeding on public /v1/models.
      const badAuth = await service.testProvider('modelhub', { apiKey: 'pk_bad_secret' });
      assert.equal(badAuth.ok, false);
      assert.match(badAuth.message, /401/);
      assert.doesNotMatch(badAuth.message, /pk_bad_secret/);

      // Valid key (non-401 on task probe) succeeds.
      globalThis.fetch = (async (url: any, init: any) => {
        const href = String(url);
        if (href.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
        if (href.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
        if (href.includes('/v1/videos/tasks/00000000-0000-0000-0000-000000000000')) {
          assert.equal(init.headers.Authorization, 'Bearer pk_valid_key');
          return jsonResponse({ error: { message: 'Task not found' } }, 404);
        }
        throw new Error(`Unexpected URL: ${href}`);
      }) as typeof fetch;

      const goodAuth = await service.testProvider('modelhub', { apiKey: 'pk_valid_key' });
      assert.equal(goodAuth.ok, true);
      assert.equal(goodAuth.modelCount, 5);

      // Enable provider and verify video receipt + recovery without resubmission.
      await service.upsertProvider({ id: 'modelhub', enabled: true, apiKey: 'pk_valid_key' });
      let videoPosts = 0;
      let downloads = 0;
      globalThis.fetch = (async (url: any, init: any) => {
        const href = String(url);
        if (href.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
        if (href.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
        if (href.endsWith('/v1/videos/generations')) {
          videoPosts += 1;
          assert.equal(init.redirect, 'error');
          return jsonResponse({ task_id: 'vid_rec_1', status: 'queued' }, 202);
        }
        if (href.endsWith('/v1/videos/tasks/vid_rec_1')) {
          return jsonResponse({ task_id: 'vid_rec_1', status: 'completed', video_url: 'https://cdn.example/rec.mp4?token=secret' });
        }
        downloads += 1;
        return downloads === 1
          ? jsonResponse({ message: 'failed Bearer pk_valid_key https://cdn.example/rec.mp4?token=secret' }, 500)
          : new Response(new Uint8Array([0, 0, 0, 24]), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }) as typeof fetch;

      const receipts: any[] = [];
      const req = {
        model: 'modelhub:seedance-2.6-flash',
        providerId: 'modelhub',
        prompt: 'Rain on glass',
        idempotencyKey: 'mh-vid-rec-1',
        onReceipt: async (r: any) => { receipts.push(r); },
      };
      await assert.rejects(service.generateVideo(req), (error: Error) => {
        assert.match(error.message, /download failed \(HTTP 500\)/);
        assert.doesNotMatch(error.message, /pk_valid_key|token=secret/);
        return true;
      });
      const completed = await service.generateVideo(req);
      assert.equal(completed.outputs.length, 1);
      assert.equal(videoPosts, 1);
      const receipt = receipts.find((r) => r.status === 'succeeded');
      assert.equal(receipt?.compatible?.protocol, 'modelhub-video');

      const updates: string[] = [];
      const recovered = await service.recoverVideo({
        id: 'order-mh-1',
        taskId: receipt.taskId,
        accountHash: receipt.accountHash,
        compatible: receipt.compatible,
        status: 'pending',
        canvasId: 'canvas-1',
        nodeId: 'node-1',
        take: { modelId: 'modelhub:seedance-2.6-flash', providerId: 'modelhub' },
      } as any, async (status: string) => { updates.push(status); });
      assert.ok(recovered && recovered.length > 0);
      assert.deepEqual(updates, ['succeeded']);
      assert.equal(videoPosts, 1);

      // Workflow preflight rejects ModelHub text nodes.
      const adapter = createWorkflowProviderAdapter(service);
      await assert.rejects(adapter.validateMediaBindings([{
        id: 'txt',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: 'Script', nodeType: 'text', status: 'idle', mode: 'llm', model: 'modelhub:seedance-2.6', providerId: 'modelhub' },
      } as any]), /does not support text/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('separates definite rejection from ambiguous submission outcomes', async () => {
    const baseUrl = 'https://mh-idem.example';
    let posts = 0;
    let rejected = 0;
    const definite = (async (url: string) => {
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      if (url.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
      if (url.endsWith('/v1/images/generations')) {
        posts += 1;
        return posts === 1
          ? jsonResponse({ error: { message: 'insufficient_balance Bearer secret-key' } }, 402)
          : jsonResponse({ data: [{ b64_json: makeValidPng().toString('base64') }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const opts = {
      apiKey: 'secret-key',
      baseUrl,
      model: 'modelhub:gpt-image-2.6-flare',
      modality: 'image' as const,
      prompt: 'test',
      providerId: 'modelhub',
      idempotencyKey: 'mh-img-definite-1',
      fetcher: definite,
      onDispatchRejected: () => { rejected += 1; },
    };
    await assert.rejects(generateModelHubMedia(opts), (error: Error) => {
      assert.match(error.message, /ModelHub submit error \(402\)/);
      assert.doesNotMatch(error.message, /secret-key/);
      return true;
    });
    assert.equal(rejected, 1);
    const ok = await generateModelHubMedia(opts);
    assert.equal(ok.outputs?.length, 1);
    assert.equal(posts, 2);

    // 503 is ambiguous: do not release dispatch and refuse duplicate submit.
    let ambigPosts = 0;
    let ambigRejected = 0;
    const ambiguous = (async (url: string) => {
      if (url.endsWith('/v1/models')) return jsonResponse(SAMPLE_MODELS);
      if (url.endsWith('/api/pricing')) return jsonResponse(SAMPLE_PRICING);
      ambigPosts += 1;
      return jsonResponse({ error: { message: 'gateway timeout' } }, 503);
    }) as typeof fetch;
    const ambigOpts = {
      apiKey: 'secret-key-2',
      baseUrl,
      model: 'modelhub:gpt-image-2.6-flare',
      modality: 'image' as const,
      prompt: 'test',
      providerId: 'modelhub',
      idempotencyKey: 'mh-img-ambig-1',
      fetcher: ambiguous,
      onDispatchRejected: () => { ambigRejected += 1; },
    };
    await assert.rejects(generateModelHubMedia(ambigOpts), /submission result is unknown/);
    await assert.rejects(generateModelHubMedia(ambigOpts), /outcome unknown/);
    assert.equal(ambigPosts, 1);
    assert.equal(ambigRejected, 0);
  });

  it('attributes ModelHub balance and ambiguous order errors separately from OpenDesign credits', () => {
    const raw = 'ModelHub submit error (402): insufficient_balance';
    assert.equal(classifyNodeError(raw), undefined);
    assert.equal(formatUserError(raw, 'en-US'), 'Insufficient balance on ModelHub. Top up there or switch models.');
    assert.match(formatUserError(raw, 'zh-CN'), /ModelHub/);
    assert.doesNotMatch(formatUserError(raw, 'en-US'), /OpenDesign/);

    const pollLookup = 'ModelHub poll HTTP 402 for generation vid_1. Retrying this node checks the same generation; it does not submit a new one.';
    assert.equal(classifyNodeError(pollLookup), undefined);
    assert.match(formatUserError(pollLookup, 'en-US'), /checks the same generation on ModelHub/);
  });

  it('honors selected ModelHub connection in canvas availability and includes required UTM params in key links', () => {
    const builtIn = { id: 'modelhub', kind: 'modelhub', name: 'ModelHub', enabled: false, hasApiKey: false };
    const custom = { id: 'custom-mh', kind: 'modelhub', name: 'Custom ModelHub', enabled: true, hasApiKey: true };
    const account = { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true };
    const node = {
      id: 'vid',
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        label: 'Clip',
        nodeType: 'video',
        status: 'idle',
        model: 'modelhub:seedance-2.6',
        providerId: 'custom-mh',
        mode: 'text-to-video',
      },
    } as any;
    for (const providers of [[account, builtIn, custom], [account, custom, builtIn]]) {
      const result = evaluateCanvasNodeAvailability({
        node,
        models: [],
        providers: providers as any,
        accountStatus: { signedIn: true } as any,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: false,
      });
      assert.equal(result.ready, true);
    }

    assert.equal(
      modelHubCopy.getApiKey['en-US'].url,
      'https://modelhub.cc/en/quick-start?utm_source=opentv&utm_medium=oss_plugin',
    );
    assert.equal(
      modelHubCopy.getApiKey['zh-CN'].url,
      'https://modelhub.cc/quick-start?utm_source=opentv&utm_medium=oss_plugin',
    );
  });
});
