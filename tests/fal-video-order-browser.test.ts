import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

const offer = '[data-testid="video-order-switched"]';
const check = '[data-testid="check-original-video-order"]';
const reorder = '[data-testid="confirm-new-video-order"]';
const dialog = '[data-testid="app-confirmation"]';
const cancel = '[data-testid="app-confirmation-cancel"]';
const confirm = '[data-testid="app-confirmation-confirm"]';
const run = '[data-testid="dock-run-btn"]';

test('Studio offers one confirmed replacement for a completed Fal video that is gone, and still recovers a refreshed one', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { runtime, studio, url } = await createTv104Fixture(t, await resolveMediaBinaries());
  const { store, providers } = studio;
  const queueUrl = 'https://queue.fal.example.invalid';
  const mediaUrl = 'https://media.fal.example.invalid';
  const wait = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) => wait(ms === 2500 ? 0 : ms, value, options));

  let failure: 'result-410' | 'empty-output' | 'download-410' | undefined;
  let posts = 0;
  let broken = 0;
  let misses = 0; // Times Fal answered that the broken video is gone.
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin === mediaUrl) {
      if (failure === 'download-410' && target.pathname === `/clip-${broken}.mp4`) {
        misses++;
        return new Response('expired', { status: 410 });
      }
      return new Response(VALID_MP4_BUFFER, { headers: { 'content-type': 'video/mp4' } });
    }
    if (target.origin !== queueUrl) return original(input, init);
    if (target.pathname === '/v1/models') {
      return Response.json({ models: [{ endpoint_id: 'studio/video-v1', metadata: { display_name: 'Studio Video', category: 'text-to-video' } }] });
    }
    const id = /\/requests\/(\d+)/.exec(target.pathname)?.[1];
    if (init?.method === 'POST') {
      assert.equal(target.pathname, '/studio/video-v1');
      const task = `${queueUrl}/studio/requests/${++posts}`;
      return Response.json({ request_id: String(posts), status_url: task + '/status', response_url: task });
    }
    if (target.pathname.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
    if (Number(id) === broken && (failure === 'result-410' || failure === 'empty-output')) {
      misses++;
      return failure === 'result-410' ? new Response('gone', { status: 410 }) : Response.json({ videos: [] });
    }
    return Response.json({ video: { url: `${mediaUrl}/clip-${id}.mp4` } });
  });
  await providers.upsertProvider({ id: 'fal', kind: 'fal', name: 'Fal', enabled: true, baseUrl: queueUrl, apiKey: 'offline' });
  await providers.updateUserSettings({ locale: 'en-US' });
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const screenshots = browserTestConfig.screenshots;
  if (screenshots) await mkdir(screenshots, { recursive: true });

  for (const scenario of [
    { fault: 'download-410', batchCount: 1, item: 1, changed: false, refreshed: true },
    { fault: 'download-410', batchCount: 2, item: 2, changed: false, refreshed: false },
    { fault: 'result-410', batchCount: 1, item: 1, changed: true, refreshed: false },
    { fault: 'empty-output', batchCount: 2, item: 1, changed: true, refreshed: false },
  ] as const) {
    const label = JSON.stringify(scenario);
    const { project, canvas } = await store.createProject({ name: 'Neon' });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      label: 'Neon', providerId: 'fal', model: 'fal:studio/video-v1', prompt: 'rainy neon alley', mode: 'text-to-video',
      durationSec: 5, batchCount: scenario.batchCount,
    } });
    const orders = async () => (await store.getProject(project.id)).videoOrders ?? [];
    const takes = async () => (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)?.data.takeHistory ?? [];
    failure = scenario.fault;
    const before = posts;
    broken = before + scenario.item;

    const page = await browser.newPage();
    let runs = 0;
    page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith(`/nodes/${node.id}/run`)) runs++; });
    await page.setViewport({ width: 1280, height: 860 });
    const open = async () => {
      await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'networkidle2' });
      await page.waitForSelector(`.react-flow__node[data-id="${node.id}"]`);
    };
    // Run from the parameter dock, accepting the ordinary reminder about existing orders, until the run fails again.
    const ordinaryRun = async () => {
      const count = runs;
      const missed = misses;
      await page.$eval(`.react-flow__node[data-id="${node.id}"]`, element => (element as HTMLElement).click());
      await page.locator(run).click();
      await t.waitFor(async () => {
        if (runs === count && await page.$(confirm)) await page.click(confirm);
        assert.equal(runs, count + 1, label);
        assert.equal(misses, missed + 1, label);
        const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id);
        assert.equal(saved?.data.status, 'error', label);
      }, { timeout: 15_000, interval: 100 });
    };

    if (scenario.changed) {
      // Failed before this session, then the settings changed.
      await assert.rejects(studio.executor.runNode(project.id, canvas.id, node.id));
      await store.updateNode(project.id, canvas.id, node.id, { data: { durationSec: 8 } });
    } else {
      await open();
      await ordinaryRun();
      await page.waitForSelector(offer);
    }
    assert.equal(posts, before + scenario.item, label);
    await open();
    await page.waitForSelector(offer);
    assert.match(await page.$eval(offer, el => el.textContent ?? ''), /no longer has the video/);
    if (screenshots) await page.screenshot({ path: join(screenshots, `fal-${scenario.fault}-offer.png`) });

    // Ordinary retries and checks never pay again.
    await ordinaryRun();
    const checked = page.waitForResponse(res => res.url().endsWith('/recover'));
    await page.locator(check).click();
    assert.equal((await checked).ok(), false);
    await open();
    assert.equal(posts, before + scenario.item, label);
    const [stuck] = (await orders()).slice(-1);
    assert.equal(stuck.status, 'succeeded');
    assert.equal(stuck.supersededBy, undefined);

    if (scenario.refreshed) {
      failure = undefined;
      const recovered = page.waitForResponse(res => res.url().endsWith('/recover'));
      await page.locator(check).click();
      assert.equal((await recovered).ok(), true);
      await page.waitForSelector(offer, { hidden: true });
      assert.equal((await orders()).at(-1)?.status, 'saved');
      assert.deepEqual((await takes()).map(take => take.id), [stuck.take.id]);
      assert.equal(posts, before + scenario.item, label);
      await page.close();
      continue;
    }

    const attempts = runs;
    await page.locator(reorder).click();
    await page.waitForSelector(dialog, { visible: true });
    assert.match(await page.$eval(dialog, el => el.textContent ?? ''), /no longer has the video.*charged separately/);
    if (screenshots) await page.screenshot({ path: join(screenshots, `fal-${scenario.fault}-confirm.png`) });
    await page.click(cancel);
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal(runs, attempts);
    assert.equal(posts, before + scenario.item, label);

    await page.waitForSelector(reorder + ':enabled');
    await page.click(reorder, { count: 2 });
    await page.waitForSelector(confirm, { visible: true });
    await page.click(confirm, { count: 2 });
    await t.waitFor(async () => assert.equal((await orders()).at(-1)?.status, 'saved', label), { timeout: 15_000 });
    await page.waitForSelector(offer, { hidden: true });
    await open();
    assert.equal(await page.$(offer), null);
    assert.equal(runs, attempts + 1, label);
    assert.equal(posts, before + scenario.item + 1, 'one confirmation pays for one video ' + label);
    const [replacement] = (await orders()).slice(-1);
    assert.equal((await orders()).find(o => o.id === stuck.id)?.supersededBy, replacement.jobId);
    assert.equal((await takes()).at(-1)?.id, replacement.take.id);
    assert.equal((await takes()).length, scenario.item);
    await page.close();
  }
});
