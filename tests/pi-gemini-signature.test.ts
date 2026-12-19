import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { createServer } from './fixtures/server.ts';

const google = 'https://generativelanguage.googleapis.com/v1beta';
const preset = google + '/openai';
const model = 'models/gemini-flash-latest';
const apiKey = 'fixture-only';

async function setup(t: TestContext, providerId: string, baseUrl: string, reply: (url: string, init: RequestInit) => Response) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-gemini-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === baseUrl + '/models') return Response.json({ data: [{ id: model }] });
    return reply(url, init);
  });
  const studio = await createServer({ projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false });
  fixture.trackStudio(studio);
  await studio.providers.upsertProvider({ id: providerId, kind: 'openai-compatible', enabled: true,
    apiKey, baseUrl, defaultTextModel: model });
  const { project } = await studio.store.createProject({ name: 'Offline Gemini' });
  const session = await studio.agentRuntime.createSession(project.id, { modelId: 'byok:' + providerId + ':' + model });
  const send = () => studio.agentRuntime.sendMessage(project.id, session.id, { content: 'List jobs', mode: 'plan' });
  return { studio, session, send };
}

function stream(chunk: unknown) {
  return new Response('data: ' + JSON.stringify(chunk) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

test('official Gemini resumes a bound session and Pi preserves signatures across parallel and sequential calls', async t => {
  const first = Buffer.from('first signature').toString('base64');
  const second = Buffer.from('second signature').toString('base64');
  const jobs = { name: 'opentv_list_jobs', args: {} };
  const replies = [
    [{ functionCall: jobs, thoughtSignature: first }, { functionCall: { name: 'opentv_list_canvases', args: {} } }],
    [{ functionCall: jobs, thoughtSignature: second }],
    [{ text: 'Finished.' }],
  ];
  let count = 0;
  const { studio, session, send } = await setup(t, 'gemini', preset, (url, init) => {
    assert.equal(url, google + '/' + model + ':streamGenerateContent?alt=sse');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-goog-api-key'), apiKey);
    assert.equal(headers.has('authorization'), false);
    const { contents } = JSON.parse(String(init.body));
    assert.deepEqual(contents[1], { role: 'model', parts: [{ text: 'Previous reply' }] });
    for (let step = 0; step < count; step++) {
      const call = contents[3 + step * 2];
      const result = contents[4 + step * 2];
      assert.deepEqual(call, { role: 'model', parts: replies[step] });
      assert.deepEqual(result.parts.map((p: { functionResponse: { name: string } }) => p.functionResponse.name),
        step === 0 ? [jobs.name, 'opentv_list_canvases'] : [jobs.name]);
    }
    return stream({ candidates: [{ content: { role: 'model', parts: replies[count++] }, finishReason: 'STOP' }] });
  });
  assert.ok(session.textTarget);
  const { createdAt, modelId } = session;
  await studio.agentRuntime.saveSession({ ...session, messages: [
    { id: 'old-user', role: 'user', content: 'Previous question', createdAt },
    { id: 'old-answer', role: 'assistant', content: 'Previous reply', modelId, createdAt },
  ] });
  const result = await send();
  assert.equal(result.messages.at(-1)?.content, 'Finished.');
  assert.equal(count, replies.length);
  assert.deepEqual(result.textTarget, session.textTarget);
  assert.equal(result.messages.at(-1)?.modelId, modelId);
  assert.ok(!JSON.stringify(result).includes(first));
  await studio.providers.upsertProvider({ id: 'gemini', baseUrl: 'https://gateway.invalid/v1', apiKey });
  await assert.rejects(send(), /Select the new model/);
  assert.equal(count, replies.length);
});

for (const [provider, base] of [['gemini', 'https://gateway.invalid/v1beta/openai'], ['openrouter', preset]]) {
  test(provider + ' at ' + base + ' keeps OpenAI chat completions', async t => {
    const { send } = await setup(t, provider, base, (url, init) => {
      assert.equal(url, base + '/chat/completions');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + apiKey);
      assert.equal(JSON.parse(String(init.body)).model, model);
      return stream({ choices: [{ index: 0, delta: { content: 'Compatible.' }, finish_reason: 'stop' }] });
    });
    assert.equal((await send()).messages.at(-1)?.content, 'Compatible.');
  });
}
