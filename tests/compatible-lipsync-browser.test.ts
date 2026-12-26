import { makeValidWav } from './fixtures/media.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { getGenerationModeLabel } from '../web/src/i18n/generation-modes.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { createServer } from '../server/index.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { answerAppConfirmation } from './helpers/app-confirmation.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('Sync settings and send prompts use the canvas mode name in every locale', () => {
  for (const locale of locales) {
    const { lipSync, modelDeclaration } = getTranslations(locale);
    const mode = getGenerationModeLabel('lipsync', locale === 'zh-CN');
    for (const label of [lipSync.service, lipSync.confirm, lipSync.unavailable, modelDeclaration.protocols['sync-lipsync']]) {
      assert.ok(label.includes(mode), locale + ' should use ' + mode + ' in ' + label);
    }
  }
});

for (const [scenario, model, mode] of [
  ['Explicit', 'sync-3', 'lipsync'], ['Inferred', 'sync-3', undefined],
  ['Mismatched', 'sync-3', 'text-to-video'], ['Alias', 'studio-dub', undefined],
] as const) for (const [locale, serviceName, question] of [
  ['zh-CN', '唇形同步服务', '服务可能收费。确认发送这两份素材进行唇形同步？'],
  ['en-US', 'Lip-Sync service', 'The service may charge for this task. Send both files for Lip-Sync?'],
] as const) test(scenario + ' Sync dock in ' + locale, async t => {
  const implicit = scenario === 'Inferred';
  const mismatch = scenario === 'Mismatched' || scenario === 'Alias';
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg);
  const home = await mkdtemp(path.join(os.tmpdir(), 'sync-dock-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0', TMPDIR: home });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  await studio.providers.updateUserSettings({ locale });
  await studio.providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await studio.providers.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'fixture' });
  const providerId = 'studio';
  await studio.providers.upsertProvider({ id: providerId, name: 'Studio', baseUrl: 'https://studio.invalid/v2', apiKey: 'fixture',
    customModels: [{ id: model, name: model, displayName: model, providerId, providerKind: 'openai-compatible',
      modality: 'video', costTier: 'standard', categories: [],
      compatible: { source: 'manual', protocol: 'sync-lipsync', declared: { protocol: 'sync-lipsync' } } }] });
  if (!implicit) await studio.providers.upsertProvider({ id: 'direct', name: 'Sync', baseUrl: 'https://api.sync.so', apiKey: 'fixture' });
  if (scenario === 'Explicit') await studio.providers.upsertProvider({
    id: 'replicate', name: 'Replicate', baseUrl: 'https://api.replicate.com/v1', apiKey: 'fixture',
  });
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') posts++;
    if (String(_url).includes('api.sync.so')) return Response.json([{ name: model }]);
    return Response.json({ data: [] });
  });
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Studio' });
  const video = await store.saveAssetBuffer(project.id, { filename: 'clip.mp4', kind: 'video', buffer:
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:d=2', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']) });
  const audio = await store.saveAssetBuffer(project.id, { filename: 'voice.wav', kind: 'audio', buffer:
    makeValidWav(1) });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', position: { x: 160, y: 100 }, data: { label: 'Studio', model,
      ...(!implicit && { providerId, mode }),
      inputAssets: mismatch ? [] : [video, audio] },
  });
  const { node: legacy } = await store.addNode(project.id, canvas.id, {
    type: 'video', position: { x: 570, y: 100 }, data: { label: 'Legacy', mode: 'lipsync', model: 'veed/lipsync' },
  });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.setViewport({ width: 1280, height: 860 });
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
  const selector = '.react-flow__node[data-id="' + node.id + '"]';
  await page.waitForSelector(selector);
  await page.$eval(selector, el => (el as HTMLElement).click());
  await page.waitForSelector('.otv-param-dock');
  if (mismatch) {
    if (screenshots) await page.screenshot({ path: path.join(screenshots, locale + '-' + scenario + '.png') });
    assert.equal(await page.$eval('[data-testid="dock-modes-btn"]', el => el.textContent?.trim()),
      getGenerationModeLabel('text-to-video', locale === 'zh-CN'));
    assert.equal(await page.$('[data-testid="lip-service"]'), null);
    const editor = await page.$('.otv-param-dock .otv-dock-prompt-area [contenteditable="true"]');
    assert.ok(editor && await editor.isVisible(), 'The prompt editor must remain visible');
    await page.click('[data-testid="dock-modes-btn"]');
    const menu = await page.waitForSelector('[data-testid="dock-modes-popover"]', { visible: true });
    const labels = await menu!.$$eval('button', buttons => buttons.map(button => button.textContent?.trim()));
    assert.ok(labels.includes(getGenerationModeLabel('lipsync', locale === 'zh-CN')));
    assert.equal(posts, 0);
    return;
  }
  const prefix = locale + (implicit ? '-inferred' : '');
  if (screenshots) await page.screenshot({ path: path.join(screenshots, prefix + '-dock.png') });
  assert.equal(await page.$eval('[data-testid="dock-modes-btn"]', el => el.textContent?.trim()),
    getGenerationModeLabel('lipsync', locale === 'zh-CN'));
  const banner = await page.$eval('[data-testid="lip-service"]', el => el.textContent ?? '');
  assert.match(banner, /studio.invalid/);
  assert.match(banner, /素材库|asset library/);
  assert.match(banner, /较短|shorter/);
  const service = await page.$eval('[data-testid="lip-service-picker"]', el => el.getAttribute('aria-label'));
  assert.equal(service, serviceName);
  await page.click('[data-testid="dock-run-btn"]');
  await page.waitForSelector('[data-testid="app-confirmation"]');
  if (screenshots) await page.screenshot({ path: path.join(screenshots, prefix + '-confirm.png') });
  const disclosure = await answerAppConfirmation(page, 'cancel');
  assert.match(disclosure, /Studio · studio.invalid · sync-3/);
  assert.match(disclosure, /素材库|asset library/);
  assert.match(disclosure, /较短|shorter/);
  assert.ok(disclosure.includes(question));
  assert.equal(posts, 0);
  if (implicit) return;
  await page.setViewport({ width: 940, height: 780 });
  await page.click('[data-testid="lip-service-picker"]');
  const direct = '[data-testid="lip-service-picker-option-direct"]';
  await page.waitForSelector(direct);
  await page.click(direct);
  await page.waitForFunction(() => document.querySelector('[data-testid="lip-service"]')?.textContent?.includes('api.sync.so'));
  await page.click('[data-testid="dock-run-btn"]');
  const updated = await answerAppConfirmation(page, 'cancel');
  assert.match(updated, /Sync · api.sync.so · sync-3/);
  assert.doesNotMatch(updated, /studio.invalid/);
  assert.equal(posts, 0);
  await page.click('[data-testid="lip-service-picker"]');
  const replicate = '[data-testid="lip-service-picker-option-replicate"]';
  await page.waitForSelector(replicate);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, locale + '-replicate-choice.png') });
  await page.click(replicate);
  await page.waitForFunction(() => document.querySelector('[data-testid="lip-service"]')?.textContent?.includes('api.replicate.com'));
  const destination = await page.$eval('[data-testid="lip-service"]', el => el.textContent ?? '');
  assert.match(destination, /MP4.*WAV.*24/);
  assert.doesNotMatch(destination, /素材库|asset library/);
  await page.click('[data-testid="dock-run-btn"]');
  await page.waitForSelector('[data-testid="app-confirmation"]');
  if (screenshots) await page.screenshot({ path: path.join(screenshots, locale + '-replicate-confirm.png') });
  const consent = await answerAppConfirmation(page, 'cancel');
  assert.match(consent, /Replicate · api.replicate.com · sync\/lipsync-2/);
  assert.match(consent, /MP4.*WAV.*24/);
  assert.ok(consent.includes(question));
  assert.equal(posts, 0);
  await page.setViewport({ width: 1280, height: 860 });
  await page.$eval('.react-flow__node[data-id="' + legacy.id + '"]', el => (el as HTMLElement).click());
  await page.waitForFunction(() => document.querySelector('.otv-param-dock')?.textContent?.includes('VEED'));
  if (screenshots) await page.screenshot({ path: path.join(screenshots, locale + '-legacy.png') });
  assert.match(await page.$eval('[data-testid="lip-service-picker"]', el => el.textContent ?? ''), /AtlasCloud/i);
});
