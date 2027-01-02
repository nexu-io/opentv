import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { currentTextTarget } from '../server/agents/text-target.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const sse = () => new Response(
  'data: ' + JSON.stringify({
    id: 'chat', model: 'model',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  }) + '\n\ndata: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } },
);

async function fixture(t: TestContext, options: { bModels?: string[] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'otv-service-switch-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  manageOpenDesignFixture(t, dir).setEnvironment({ HOME: dir, USERPROFILE: dir });
  const config = path.join(dir, 'config.json');
  const writeConfig = (options: { enabled?: boolean; keyB?: string } = {}) => writeFile(config, JSON.stringify({
    providers: [
      { id: 'customA', kind: 'openai-compatible', enabled: options.enabled ?? true, baseUrl: 'http://localhost/a/v1', apiKey: 'key-a' },
      { id: 'customB', kind: 'openai-compatible', enabled: true, baseUrl: 'http://localhost/b/v1', apiKey: options.keyB ?? 'key-b' },
    ],
  }));
  await writeConfig();
  const providers = new ProviderService(config);
  const store = new ProjectStore(path.join(dir, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'continue-here' });
  const runtime = new AgentRuntime({ projectStore: store, providers });
  const calls: { path: string; messages: { role: string; content: string }[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (init?.method !== 'POST') {
      const id = url.pathname.startsWith('/a/') ? 'model-a' : url.pathname.startsWith('/b/') ? 'model-b' : 'unused';
      const data = url.pathname.startsWith('/b/') && options.bModels
        ? options.bModels.map(modelId => ({ id: modelId })) : [{ id }];
      return Response.json({ data });
    }
    const body = JSON.parse(String(init.body));
    calls.push({ path: url.pathname, messages: body.messages });
    return sse();
  });
  return { config, writeConfig, providers, store, project, canvas, runtime, calls };
}

test('explicit consent rebinds a native conversation to a new service and keeps its history', async t => {
  const { providers, project, canvas, runtime, calls } = await fixture(t);
  const firstModel = 'byok:customA:model-a';
  const secondModel = 'byok:customB:model-b';
  const session = await runtime.createSession(project.id, { modelId: firstModel, canvasId: canvas.id });
  assert.ok(session.textTarget);
  const targetA = await currentTextTarget(providers, 'customA');
  const targetB = await currentTextTarget(providers, 'customB');
  assert.ok(targetA && targetB);
  assert.notEqual(targetA.id, targetB.id);
  assert.deepEqual(session.textTarget, targetA);

  // Without consent a provider change is still refused.
  await assert.rejects(
    runtime.updateSession(project.id, session.id, { modelId: secondModel }),
    /Select the new model/,
  );
  assert.deepEqual((await runtime.getSession(project.id, session.id))?.textTarget, targetA);

  // Build history on the original recipient, then rebind in place.
  const first = await runtime.sendMessage(project.id, session.id, { content: 'original history' });
  assert.equal(first.messages.at(-1)?.content, 'ok');
  assert.equal(calls[0].path, '/a/v1/chat/completions');

  const rebound = await runtime.updateSession(project.id, session.id, {
    modelId: secondModel, confirmServiceSwitch: targetB.id,
  });
  assert.equal(rebound?.modelId, secondModel);
  assert.deepEqual(rebound?.textTarget, targetB);
  assert.equal(rebound?.messages.length, first.messages.length);

  // The saved conversation continues on the new recipient with its history.
  const second = await runtime.sendMessage(project.id, session.id, { content: 'continue here' });
  assert.equal(second.messages.at(-1)?.content, 'ok');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, '/b/v1/chat/completions');
  assert.ok(calls[1].messages.some(m => m.content === 'original history'));
});

test('a paused native conversation can be resumed with an explicit rebind', async t => {
  const { providers, project, canvas, runtime, calls } = await fixture(t);
  const modelId = 'byok:customA:model-a';
  const session = await runtime.createSession(project.id, { modelId, canvasId: canvas.id });
  const targetA = await currentTextTarget(providers, 'customA');
  assert.ok(targetA);
  await runtime.sendMessage(project.id, session.id, { content: 'before pause' });

  // Simulate a service/account change: the recipient id no longer matches.
  await t.mock.method(providers, 'getAgentProviderApiKey', async () => 'rotated-key');
  const rotated = await currentTextTarget(providers, 'customA');
  assert.ok(rotated);
  assert.notEqual(rotated.id, targetA.id);
  await assert.rejects(
    runtime.sendMessage(project.id, session.id, { content: 'silently leaked' }),
    /Select the new model/,
  );
  assert.equal(calls.length, 1);

  const resumed = await runtime.updateSession(project.id, session.id, { confirmServiceSwitch: rotated.id });
  assert.deepEqual(resumed?.textTarget, rotated);
  assert.equal(resumed?.modelId, modelId);
  const sent = await runtime.sendMessage(project.id, session.id, { content: 'resumed' });
  assert.equal(sent.messages.at(-1)?.content, 'ok');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].messages.some(m => m.content === 'before pause'));
});

test('consent for a recipient that changed after the preview is rejected', async t => {
  const { writeConfig, providers, project, canvas, runtime, calls } = await fixture(t);
  const firstModel = 'byok:customA:model-a';
  const secondModel = 'byok:customB:model-b';
  const session = await runtime.createSession(project.id, { modelId: firstModel, canvasId: canvas.id });
  const targetA = await currentTextTarget(providers, 'customA');
  const previewed = await currentTextTarget(providers, 'customB');
  assert.ok(targetA && previewed);
  assert.deepEqual(session.textTarget, targetA);

  // Another settings change rotates the account behind the previewed service.
  await writeConfig({ keyB: 'key-b-rotated' });
  const rotated = await currentTextTarget(providers, 'customB');
  assert.ok(rotated);
  assert.notEqual(rotated.id, previewed.id);

  await assert.rejects(
    runtime.updateSession(project.id, session.id, { modelId: secondModel, confirmServiceSwitch: previewed.id }),
    /Select the new model/,
  );
  const preserved = await runtime.getSession(project.id, session.id);
  assert.equal(preserved?.modelId, firstModel);
  assert.deepEqual(preserved?.textTarget, targetA);
  assert.equal(calls.length, 0);

  // Fresh consent bound to the recipient now shown succeeds.
  const rebound = await runtime.updateSession(project.id, session.id, {
    modelId: secondModel, confirmServiceSwitch: rotated.id,
  });
  assert.equal(rebound?.modelId, secondModel);
  assert.deepEqual(rebound?.textTarget, rotated);
});

test('rebind needs a resolvable recipient and never applies to a text-only chat', async t => {
  const { writeConfig, project, canvas, runtime } = await fixture(t);
  const modelId = 'byok:customA:model-a';
  const session = await runtime.createSession(project.id, { modelId, canvasId: canvas.id });
  assert.ok(session.textTarget);
  const textOnly = await runtime.createSession(project.id, {
    modelId, textOnlyTarget: session.textTarget.id,
  });
  await assert.rejects(
    runtime.updateSession(project.id, textOnly.id, { confirmServiceSwitch: session.textTarget.id }),
    /Select the new model/,
  );
  await writeConfig({ enabled: false });
  await assert.rejects(
    runtime.updateSession(project.id, session.id, { confirmServiceSwitch: session.textTarget.id }),
    /Select the new model/,
  );
  assert.deepEqual((await runtime.getSession(project.id, session.id))?.textTarget, session.textTarget);
});

test('edits saved while a switch awaits catalog validation survive the rebind', async t => {
  const { providers, store, project, canvas, runtime } = await fixture(t);
  const firstModel = 'byok:customA:model-a';
  const secondModel = 'byok:customB:model-b';
  const session = await runtime.createSession(project.id, { modelId: firstModel, canvasId: canvas.id });
  const targetB = await currentTextTarget(providers, 'customB');
  assert.ok(targetB);
  const original = providers.listModels.bind(providers);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(providers, 'listModels', async (opts?: Parameters<typeof providers.listModels>[0]) => {
    if (opts?.providerId === 'customB') {
      started.resolve();
      await release.promise;
    }
    return original(opts);
  });

  const pending = runtime.updateSession(project.id, session.id, { modelId: secondModel, confirmServiceSwitch: targetB.id });
  await started.promise;
  const draft = 'x'.repeat(50_000);
  const saved = await runtime.updateSession(project.id, session.id, {
    title: 'Saved during switch', pinned: true, localDraft: { content: draft },
  });
  assert.equal(saved?.title, 'Saved during switch');
  assert.equal(saved?.pinned, true);
  release.resolve();
  const rebound = await pending;
  assert.equal(rebound?.modelId, secondModel);

  const fresh = new AgentRuntime({ projectStore: store, providers });
  const reopened = await fresh.getSession(project.id, session.id);
  assert.equal(reopened?.modelId, secondModel);
  assert.deepEqual(reopened?.textTarget, targetB);
  assert.equal(reopened?.title, 'Saved during switch');
  assert.equal(reopened?.pinned, true);
  assert.equal(reopened?.localDraft?.content, draft);
});

test('a conversation deleted while a switch awaits validation is not recreated', async t => {
  const { providers, store, project, canvas, runtime } = await fixture(t);
  const session = await runtime.createSession(project.id, {
    modelId: 'byok:customA:model-a', canvasId: canvas.id,
  });
  const targetB = await currentTextTarget(providers, 'customB');
  assert.ok(targetB);
  const original = providers.listModels.bind(providers);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(providers, 'listModels', async (opts?: Parameters<typeof providers.listModels>[0]) => {
    if (opts?.providerId === 'customB') {
      started.resolve();
      await release.promise;
    }
    return original(opts);
  });

  const pending = runtime.updateSession(project.id, session.id, {
    modelId: 'byok:customB:model-b', confirmServiceSwitch: targetB.id,
  });
  await started.promise;
  assert.equal(await runtime.deleteSession(project.id, session.id), true);
  release.resolve();
  assert.equal(await pending, null);
  const fresh = new AgentRuntime({ projectStore: store, providers });
  assert.equal(await fresh.getSession(project.id, session.id), null);
});

test('a replacement is validated against the model id used for sending', async t => {
  const secondModel = 'byok:customB:model-b';
  const { providers, project, canvas, runtime } = await fixture(t, { bModels: [secondModel] });
  const session = await runtime.createSession(project.id, {
    modelId: 'byok:customA:model-a', canvasId: canvas.id,
  });
  const targetB = await currentTextTarget(providers, 'customB');
  assert.ok(targetB);
  await assert.rejects(
    runtime.updateSession(project.id, session.id, { modelId: secondModel, confirmServiceSwitch: targetB.id }),
    /Select the new model/,
  );
  const kept = await runtime.getSession(project.id, session.id);
  assert.equal(kept?.modelId, 'byok:customA:model-a');
  assert.deepEqual(kept?.textTarget, session.textTarget);
});
