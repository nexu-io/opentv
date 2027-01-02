import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProviderService } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

const SaveVideo = { input: { required: { video: ['VIDEO'] } } };
const shared = { first_frame: ['IMAGE'], reference_image: ['IMAGE'] };
const builtIn = 'local/minimax-h3-ref2va';
const aliases = ['local-h3-ref', 'local/h3-ref2va'];
const generator = (required: object) => ({ output: ['VIDEO'], input: { required } });

async function fixture(t: TestContext, engine: string, nodes: object, customIds: string[] = [],
  rejectGenerator?: string) {
  isolateLocalWorkflows(t);
  const dir = await mkdtemp(join(tmpdir(), 'shared-ref2va-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = join(dir, 'frame.png');
  await writeFile(image, makeValidPng());
  const providerId = 'local-minimax-h3';
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({
    id: providerId, name: 'Test', kind: 'local-video', enabled: true,
    baseUrl: 'http://localhost:8188', notes: 'engine=' + engine,
    customModels: customIds.map(id => ({ id, name: id, displayName: id, modality: 'video', providerId,
      providerKind: 'local-video', categories: [], costTier: 'standard' })),
  });
  const calls: string[] = [];
  const prompts: Record<string, { class_type: string; inputs: Record<string, unknown> }>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json({ LoadImage: {}, SaveVideo, ...nodes });
    if (route === '/upload/image') return Response.json({ name: 'frame.png' });
    if (route === '/prompt') {
      const prompt = JSON.parse(String(init.body)).prompt as typeof prompts[number];
      prompts.push(prompt);
      if (Object.values(prompt).some(node => node.class_type === rejectGenerator &&
        ('first_frame' in node.inputs || 'reference_image' in node.inputs))) {
        return Response.json({ error: { message: 'Undeclared image input' } }, { status: 400 });
      }
      return Response.json({ prompt_id: 'job' });
    }
    if (route === '/history/job') return Response.json({ job: { outputs: { save: { videos: [{ filename: 'clip.mp4' }] } } } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail('Unexpected route ' + route);
  });
  const run = (model: string) => service.generateVideo({
    model, providerId, mode: 'image-to-video', prompt: 'test', image, referenceImages: [image],
    beforeDispatch: async () => { calls.push('dispatch'); },
  });
  return { run, calls, prompts };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const [excluded, fallback] of [
    [[['MiniMax-H3-FL2VA']], { model: ['STRING'] }],
    [['COMBO', { options: ['other'] }], {}],
  ] as const) {
    const field = 'model' in fallback ? 'free-text' : 'default';
    test(engine + ' keeps a compatible ' + field + ' checkpoint after a single-input Ref2VA mismatch', async t => {
      const { run, calls, prompts } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: excluded }),
        FreeVideoMiniMaxH3: generator({ ...shared, ...fallback }),
      });
      const result = await run('local-h3-ref');
      assert.equal(result.modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }

  const wrongModel = { FreeVideoGenerate: generator({ ...shared, model: [['MiniMax-H3-FL2VA']] }) };
  const promptOnly = { FreeVideoMiniMaxH3: generator({ prompt: ['STRING'] }) };
  for (const reversed of [false, true]) {
    const nodes = reversed ? { ...promptOnly, ...wrongModel } : { ...wrongModel, ...promptOnly };
    const order = reversed ? 'prompt-only first' : 'checkpoint first';
    test(engine + ' rejects a prompt-only Ref2VA fallback with ' + order, async t => {
      const { run, calls } = await fixture(t, engine, nodes, [], 'FreeVideoMiniMaxH3');
      const code = reversed ? 'local_video_invalid_request' : 'local_video_engine_not_ready';
      await assert.rejects(run(builtIn), { code });
      assert.deepEqual(calls, ['/object_info']);
    });

    for (const slot of ['first_frame', 'reference_image']) {
      test(engine + ' keeps a later Ref2VA ' + slot + ' fallback with ' + order, async t => {
        const { run, calls, prompts } = await fixture(t, engine, {
          ...nodes, MiniMaxH3Generate: generator({ [slot]: ['IMAGE'], model: ['STRING'] }),
        });
        await run(builtIn);
        assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
        const node = Object.values(prompts[0]).find(n => n.class_type === 'MiniMaxH3Generate');
        assert.ok(node);
        assert.equal(node.inputs.model, builtIn);
        assert.deepEqual(node.inputs[slot], ['1', 0]);
        assert.equal(Object.hasOwn(node.inputs, slot === 'first_frame' ? 'reference_image' : 'first_frame'), false);
      });
    }
  }

  test(engine + ' stops before upload when the only shared-image dropdown excludes Ref2VA', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ reference_image: ['IMAGE'], model: [['other']] }),
    });
    await assert.rejects(run(builtIn), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const choices of [['', 'other'], ['other', '']]) {
    const order = choices[0] === '' ? 'blank first' : 'blank last';
    test(engine + ' stops before upload when a shared-image dropdown excludes Ref2VA with a ' + order, async t => {
      const { run, calls } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ ...shared, model: [choices] }),
      }, [], 'FreeVideoGenerate');
      await assert.rejects(run(builtIn), { code: 'local_video_engine_not_ready' });
      assert.deepEqual(calls, ['/object_info']);
    });
  }

  test(engine + ' keeps a listed Ref2VA checkpoint when the dropdown also has a blank entry', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ ...shared, model: [['', 'MiniMax-H3-Ref2VA']] }),
    });
    assert.equal((await run(builtIn)).modelId, builtIn);
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoGenerate');
    assert.ok(node);
    assert.equal(node.inputs.model, 'MiniMax-H3-Ref2VA');
  });

  test(engine + ' keeps a compatible fallback when another dropdown excludes Ref2VA with a blank entry', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ ...shared, model: [['', 'other']] }),
      FreeVideoMiniMaxH3: generator({ ...shared, model: ['STRING'] }),
    });
    assert.equal((await run(builtIn)).modelId, builtIn);
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
    assert.ok(node);
    assert.equal(node.inputs.model, builtIn);
  });

  for (const reversed of [false, true]) {
    const blank = { FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['']] }) };
    const stringFallback = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: ['STRING'] }) };
    const nodes = reversed ? { ...stringFallback, ...blank } : { ...blank, ...stringFallback };
    const order = reversed ? 'fallback first' : 'blank dropdown first';
    test(engine + ' keeps a non-shared STRING fallback when a blank dropdown is listed, ' + order, async t => {
      const { run, calls, prompts } = await fixture(t, engine, nodes);
      assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
    });
  }

  test(engine + ' stops before upload when a non-shared dropdown lists no checkpoint', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['']] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const reversed of [false, true]) {
    const mixed = { FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['', 'other']] }) };
    const stringFallback = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: ['STRING'] }) };
    const nodes = reversed ? { ...stringFallback, ...mixed } : { ...mixed, ...stringFallback };
    const order = reversed ? 'fallback first' : 'mixed dropdown first';
    test(engine + ' keeps a non-shared STRING fallback beside a mixed dropdown, ' + order, async t => {
      const { run, calls, prompts } = await fixture(t, engine, nodes);
      assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
    });
  }

  for (const reversed of [false, true]) {
    const excluded = { FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['', 'MiniMax-H3-Ref2VA']] }) };
    const stringFallback = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: ['STRING'] }) };
    const nodes = reversed ? { ...stringFallback, ...excluded } : { ...excluded, ...stringFallback };
    const order = reversed ? 'fallback first' : 'excluded dropdown first';
    test(engine + ' keeps a non-shared STRING fallback beside a Ref2VA-only dropdown, ' + order, async t => {
      const { run, calls, prompts } = await fixture(t, engine, nodes);
      assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
    });
  }

  test(engine + ' keeps a standard STRING loader after a Ref2VA-only dropdown', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['', 'MiniMax-H3-Ref2VA']] }),
      MiniMaxH3Loader: { input: { required: { model_name: ['STRING'] } } },
      MiniMaxH3Sampler: generator({ first_frame: ['IMAGE'] }),
    });
    assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'MiniMaxH3Sampler');
    assert.ok(node);
  });

  test(engine + ' stops before upload when an empty dropdown is followed by an excluded dropdown', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [[]] }),
      FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: [['other']] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const reversed of [false, true]) {
    const excluded = { FreeVideoGenerate: generator({ model: [['', 'MiniMax-H3-Ref2VA']] }) };
    const fallback = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'] }) };
    const nodes = reversed ? { ...fallback, ...excluded } : { ...excluded, ...fallback };
    const order = reversed ? 'fallback first' : 'excluded dropdown first';
    test(engine + ' keeps a default-model fallback after a Ref2VA-only dropdown, ' + order, async t => {
      const { run, calls, prompts } = await fixture(t, engine, nodes);
      assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
    });
  }

  test(engine + ' stops before upload when the only fallback declares a prompt and no image input', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['MiniMax-H3-Ref2VA']] }),
      FreeVideoMiniMaxH3: generator({ prompt: ['STRING'] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  test(engine + ' stops before upload when a STRING fallback declares a prompt and no image input', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['MiniMax-H3-Ref2VA']] }),
      FreeVideoMiniMaxH3: generator({ prompt: ['STRING'], model: ['STRING'] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  test(engine + ' stops before upload when a blank dropdown is followed by a prompt-only fallback', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['']] }),
      FreeVideoMiniMaxH3: generator({ prompt: ['STRING'] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  test(engine + ' stops before upload when an empty dropdown is followed by a malformed dropdown', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [[]] }),
      FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: [[null, 'other']] }),
    });
    await assert.rejects(run('local/minimax-h3-fl2va'), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  test(engine + ' keeps a default-model fallback after a malformed dropdown', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [[null, 'other']] }),
      FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'] }),
    });
    assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
    assert.ok(node);
    assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
  });

  test(engine + ' keeps a legacy checkpoint fallback that omits prompt metadata', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [['MiniMax-H3-Ref2VA']] }),
      FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { required: { model: [['MiniMax-H3-FL2VA']] } } },
    });
    assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
    assert.ok(node);
    assert.equal(node.inputs.model, 'MiniMax-H3-FL2VA');
  });

  test(engine + ' keeps an excluded dropdown when the empty dropdown comes later', async t => {
    const { run, calls, prompts } = await fixture(t, engine, {
      FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: [['other']] }),
      FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: [[]] }),
    });
    assert.equal((await run('local/minimax-h3-fl2va')).modelId, 'local/minimax-h3-fl2va');
    assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
    const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
    assert.ok(node);
    assert.equal(node.inputs.model, 'local/minimax-h3-fl2va');
  });

  for (const choices of [[''], ['  ']]) {
    const label = choices[0] === '' ? 'blank' : 'whitespace';
    test(engine + ' stops before upload when the only shared-image dropdown is ' + label, async t => {
      const { run, calls } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ ...shared, model: [choices] }),
      });
      await assert.rejects(run(builtIn), { code: 'local_video_engine_not_ready' });
      assert.deepEqual(calls, ['/object_info']);
    });
  }

  for (const reversed of [false, true]) {
    const incompleteExcluded = { MiniMaxH3Generate: { output: ['VIDEO'], input: { required: { model: [['other']] } } } };
    const promptNode = { FreeVideoGenerate: generator({ model: [['MiniMax-H3-Ref2VA']], prompt: ['STRING'] }) };
    const nodes = reversed ? { ...promptNode, ...incompleteExcluded } : { ...incompleteExcluded, ...promptNode };
    test(engine + ' rejects an incomplete excluded dropdown beside a prompt-only generator' + (reversed ? ' (reversed)' : ''), async t => {
      const { run, calls } = await fixture(t, engine, nodes, [], 'FreeVideoGenerate');
      await assert.rejects(run(builtIn), { code: 'local_video_invalid_request' });
      assert.deepEqual(calls, ['/object_info']);
    });
  }

  for (const id of aliases) {
    test(engine + ' requires both sockets for a registered ' + id + ' model', async t => {
      const { run, calls } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: ['STRING'] }),
      }, [id]);
      await assert.rejects(run(id), /reference_image/);
      assert.deepEqual(calls, ['/object_info']);
    });
  }
}

for (const engine of ['comfyui', 'freevideo']) {
  const checkpoint = 'MiniMax-H3-Ref2VA';
  const model = [[checkpoint]];
  const promptOnly = generator({ model, prompt: ['STRING'] });

  for (const sampler of [false, true]) {
    const name = sampler ? 'MiniMaxH3Sampler' : 'FreeVideoGenerate';
    test(engine + ' rejects a matching prompt-only ' + name + ' before upload', async t => {
      const nodes = sampler ? {
        MiniMaxH3Loader: { input: { required: { model_name: model } } },
        MiniMaxH3Sampler: generator({ model: ['H3_MODEL'], prompt: ['STRING'] }),
      } : { FreeVideoGenerate: promptOnly };
      const { run, calls } = await fixture(t, engine, nodes, [], name);
      await assert.rejects(run(builtIn), { code: 'local_video_invalid_request' });
      assert.deepEqual(calls, ['/object_info']);
    });
  }

  test(engine + ' rejects a matching generator with an optional prompt before upload', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model }, optional: { prompt: ['STRING'] } } },
    }, [], 'FreeVideoGenerate');
    await assert.rejects(run(builtIn), { code: 'local_video_invalid_request' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const reversed of [false, true]) {
    test(engine + ' selects an image-capable alternative to a matching prompt-only generator' +
      (reversed ? ' (reversed)' : ''), async t => {
      const incompatible = { FreeVideoGenerate: promptOnly };
      const compatible = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: ['STRING'] }) };
      const nodes = reversed ? { ...compatible, ...incompatible } : { ...incompatible, ...compatible };
      const { run, calls, prompts } = await fixture(t, engine, nodes, [], 'FreeVideoGenerate');
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.equal(Object.hasOwn(node.inputs, 'reference_image'), false);
    });
  }

  for (const input of [undefined, { required: { model } }]) {
    test(engine + ' preserves a legacy catalog ' + (input ? 'with only a checkpoint' : 'without inputs'), async t => {
      const { run, calls, prompts } = await fixture(t, engine, {
        FreeVideoGenerate: { output: ['VIDEO'], input },
      });
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoGenerate');
      assert.ok(node);
      assert.equal(node.inputs.model, input ? checkpoint : builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }

  const entries: [string, object][] = [
    ['MiniMaxH3Generate', generator({ ...shared, model: [['other']] })],
    ['FreeVideoGenerate', promptOnly],
    ['FreeVideoMiniMaxH3', generator(shared)],
  ];
  const orderings = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ];
  for (const order of orderings) {
    const label = order.map(i => entries[i][0]).join(' -> ');
    test(engine + ' selects default image-capable generator over excluded checkpoint (' + label + ')', async t => {
      const nodes = Object.fromEntries(order.map(i => entries[i]));
      const { run, calls, prompts } = await fixture(t, engine, nodes, [], 'FreeVideoGenerate');
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }
}
