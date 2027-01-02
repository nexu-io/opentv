import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { ProjectStore } from '../../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { VALID_MP4_BUFFER } from './media.ts';

export const baseUrl = 'https://queue.fal.example.invalid';
export const mediaBaseUrl = 'https://media.fal.example.invalid';
export const modelId = 'fal:studio/video-v1';

export interface MockQueueRecord {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl: string;
  status: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED';
  error?: unknown;
  videoUrl: string;
  videoUrls?: string[];
  body?: Record<string, unknown>;
}

export interface MockFalQueueOptions {
  onPost?: (postNumber: number, record: MockQueueRecord) => Response | 'drop' | undefined | Promise<Response | 'drop' | undefined>;
  onStatus?: (record: MockQueueRecord, callCount: number) => Response | 'drop' | undefined | Promise<Response | 'drop' | undefined>;
  onResult?: (record: MockQueueRecord, callCount: number) => Response | 'drop' | undefined | Promise<Response | 'drop' | undefined>;
  onDownload?: (url: string, callCount: number) => Response | 'drop' | undefined | Promise<Response | 'drop' | undefined>;
}

export function createMockFalQueue(t: TestContext, handlers: MockFalQueueOptions = {}) {
  const realTimeout = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    realTimeout(ms === 2500 ? 0 : ms, value, options));

  const records = new Map<string, MockQueueRecord>();
  const posts: MockQueueRecord[] = [];
  const calls: string[] = [];
  const statusCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  const downloadCounts = new Map<string, number>();

  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${url}`);

    if (method === 'POST' && url === `${baseUrl}/studio/video-v1`) {
      const num = posts.length + 1;
      const requestId = `fal-req-${num}`;
      const taskBase = `${baseUrl}/studio/requests/${requestId}`;
      const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      const record: MockQueueRecord = {
        requestId,
        statusUrl: `${taskBase}/status`,
        responseUrl: taskBase,
        cancelUrl: `${taskBase}/cancel`,
        status: 'COMPLETED',
        videoUrl: `${mediaBaseUrl}/clip-${num}.mp4`,
        body: parsedBody,
      };
      posts.push(record);
      records.set(requestId, record);

      const override = await handlers.onPost?.(num, record);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return Response.json({
        request_id: record.requestId,
        status_url: record.statusUrl,
        response_url: record.responseUrl,
        cancel_url: record.cancelUrl,
      });
    }

    const statusMatch = /^https:\/\/queue\.fal\.example\.invalid\/studio\/requests\/([^/]+)\/status$/.exec(url);
    if (method === 'GET' && statusMatch) {
      const record = records.get(statusMatch[1]);
      if (!record) return new Response('not found', { status: 404 });
      const count = (statusCounts.get(record.requestId) ?? 0) + 1;
      statusCounts.set(record.requestId, count);
      const override = await handlers.onStatus?.(record, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return Response.json({ status: record.status, ...(record.error !== undefined ? { error: record.error } : {}) });
    }

    const resultMatch = /^https:\/\/queue\.fal\.example\.invalid\/studio\/requests\/([^/]+)$/.exec(url);
    if (method === 'GET' && resultMatch) {
      const record = records.get(resultMatch[1]);
      if (!record) return new Response('not found', { status: 404 });
      const count = (resultCounts.get(record.requestId) ?? 0) + 1;
      resultCounts.set(record.requestId, count);
      const override = await handlers.onResult?.(record, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      if (record.videoUrls?.length) {
        return Response.json({ videos: record.videoUrls.map(u => ({ url: u })) });
      }
      return Response.json({ video: { url: record.videoUrl } });
    }

    if (method === 'GET' && url.startsWith(mediaBaseUrl)) {
      const count = (downloadCounts.get(url) ?? 0) + 1;
      downloadCounts.set(url, count);
      const override = await handlers.onDownload?.(url, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return new Response(VALID_MP4_BUFFER, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  return { posts, records, calls };
}

export async function setupFalProject(t: TestContext, batchCount: number, apiKey = 'fal-secret-key', mediaBatches = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-fal-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');

  const createSession = async (overrideKey = apiKey, overrideBaseUrl = baseUrl) => {
    const store = mediaBatches ? new ProjectStore(projectsDir, {}, { OPENTV_MEDIA_BATCHES: '1' }) : new ProjectStore(projectsDir);
    const service = new ProviderService(configPath);
    await service.upsertProvider({
      id: 'fal',
      kind: 'fal',
      name: 'Fal',
      enabled: true,
      apiKey: overrideKey,
      baseUrl: overrideBaseUrl,
    });
    t.mock.method(service, 'resolveModel', async () => ({
      provider: {
        id: 'fal',
        kind: 'fal',
        name: 'Fal',
        enabled: true,
        hasApiKey: true,
        apiKey: overrideKey,
        baseUrl: overrideBaseUrl,
      },
      model: {
        id: modelId,
        name: 'Studio Video',
        providerId: 'fal',
        providerKind: 'fal',
        modality: 'video',
      },
    }));
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    t.after(() => { executor.close(); });
    return { store, service, executor };
  };

  const session = await createSession();
  const { project, canvas } = await session.store.createProject({ name: `Fal Batch ${batchCount}` });
  const { node } = await session.store.addNode(project.id, canvas.id, {
    type: 'video',
    data: {
      label: 'Shot 1',
      providerId: 'fal',
      model: modelId,
      prompt: 'rainy neon alley',
      mode: 'text-to-video',
      batchCount,
    },
  });

  return {
    root,
    projectId: project.id,
    canvasId: canvas.id,
    nodeId: node.id,
    session,
    reopen: createSession,
  };
}
