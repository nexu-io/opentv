import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCompatibleImage } from '../server/providers/compatible.ts';
import { compatibleImageSpec } from '../shared/ark-image.ts';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { makeValidPng } from './fixtures/media.ts';

const relay = { providerId: 'relay', baseUrl: 'https://relay.invalid/v1' };
const model = 'gemini-2.5-flash-image';
const png = makeValidPng(1, 2, 3, 32, 32);
const request = { ...relay, model, prompt: 'private prompt', aspectRatio: '16:9' as const };

for (const [id, resolution] of [
  ['seedream-4.5', '1K'], ['seedream-4.5', '1080p'], [model, '1080p'], ['seedream-3-0-t2i', ''],
]) {
  test(`restored ${id} 21:9 ${resolution} still dispatches without size`, async t => {
    const [descriptor] = compatibleCatalog(relay, readCompatibleCatalog([{ id }]));
    const params = { aspectRatio: '21:9' as const, resolution };
    assert.deepEqual(reconcileNodeParamsForModel('image', params, descriptor), {});
    assert.deepEqual(compatibleImageSpec(relay.providerId, relay.baseUrl, descriptor, params, 0), {});
    const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      assert.equal('size' in JSON.parse(String(init.body)), false);
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    });
    await generateCompatibleImage({ ...request, model: id, descriptor, ...params });
    assert.equal(fetch.mock.callCount(), 1);
  });
}

for (const protocol of ['images', 'openai-images-edit', 'openai-images-edit-json'] as const) {
  const editing = protocol !== 'images';
  const [entry] = compatibleCatalog(relay, readCompatibleCatalog([{ id: model }]));
  const descriptor = editing ? compatibleCatalog({ ...relay, customModels: [{
    ...entry, supportsReferenceImages: true, supportedModes: ['image-to-image'],
    compatible: { source: 'manual', protocol, declared: { protocol } }, capabilities: { maxInputImages: 1 },
  }] }, new Map())[0] : entry;
  const opts = { ...request, descriptor, referenceImages: editing ? [png] : [] };

  test(`${protocol} retries one explicit size rejection within the same dispatch`, async t => {
    const warning = t.mock.method(console, 'warn', () => {});
    const beforeDispatch = t.mock.fn(async () => {});
    const calls: Request[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      calls.push(new Request(url, init));
      if (calls.length > 1) return Response.json({ data: [{ b64_json: png.toString('base64') }] });
      if (!editing) return new Response('unsupported size', { status: 400 });
      const error = protocol === 'openai-images-edit' ? { param: 'size', message: 'Invalid value' } : { message: "Unknown field: 'size'" };
      return Response.json({ error }, { status: 422 });
    });
    const [result] = await generateCompatibleImage({ ...opts, beforeDispatch });
    assert.deepEqual(result.buffer, png);
    assert.equal(beforeDispatch.mock.callCount(), 1);
    assert.equal(warning.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(warning.mock.calls[0].arguments), /private prompt|relay.invalid/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, calls[1].url);
    const [first, second] = await Promise.all(calls.map(async call => {
      if (protocol !== 'openai-images-edit') return call.json();
      const form = await call.formData();
      assert.deepEqual(Buffer.from(await (form.get('image') as File).arrayBuffer()), png);
      form.delete('image');
      return Object.fromEntries(form);
    }));
    assert.equal(first.size, '1280x720');
    delete first.size;
    assert.deepEqual(second, first);
  });

  test(`${protocol} never retries ambiguous, unrelated, billing or transport failures`, async t => {
    let fail: () => Response;
    const fetch = t.mock.method(globalThis, 'fetch', async () => fail());
    const failures = [
      ...[401, 402, 429, 500, 503].map(status => () => new Response('unsupported size', { status })),
      ...['invalid prompt', 'bad request', 'file size is invalid', 'content_policy_violation', 'insufficient_balance'].map(message =>
        () => Response.json({ error: { message, ...(message.includes('_') && { param: 'size' }) } }, { status: 400 })),
      () => { throw new DOMException('timeout', 'TimeoutError'); },
      () => { throw new TypeError('disconnected'); },
    ];
    for (fail of failures) {
      const count = fetch.mock.callCount();
      await assert.rejects(generateCompatibleImage(opts));
      assert.equal(fetch.mock.callCount(), count + 1);
    }
  });
}

test('size fallback is bounded and honors cancellation and existing strict senders', async t => {
  const controller = new AbortController();
  let cancel = false;
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (cancel) controller.abort();
    return new Response('unsupported size', { status: 400 });
  });
  await assert.rejects(generateCompatibleImage(request), /HTTP 400/);
  assert.equal(fetch.mock.callCount(), 2);
  for (const options of [
    { model: 'gpt-image-2' }, { model: 'gpt-image-2.5-flare' }, { aspectRatio: 'auto' as const },
    { providerId: 'volcengine-ark', baseUrl: 'https://ark.invalid/v3', model: 'doubao-seedream-4-5' },
  ]) {
    const count = fetch.mock.callCount();
    await assert.rejects(generateCompatibleImage({ ...request, ...options }), /HTTP 400/);
    assert.equal(fetch.mock.callCount(), count + 1);
  }
  cancel = true;
  const count = fetch.mock.callCount();
  await assert.rejects(generateCompatibleImage({ ...request, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), count + 1);
});
