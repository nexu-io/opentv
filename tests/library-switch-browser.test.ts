import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { libraryPage } from '../desktop/src/libraryPage.ts';
import text from '../shared/library-text.json' with { type: 'json' };
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { createServer } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('desktop Settings, private paths, confirmation, return shortcut and offline recovery', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath) return t.skip('Requires Chrome');
  const home = await mkdtemp(join(tmpdir(), 'library-ui-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: join(home, 'projects'), configPath: join(home, 'config.json'), webDistDir: resolve('web/dist'),
    prismCatalog: { env: 'off' }, enableWatcher: false, writeRuntimeState: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const current = 'C:\\Studio\\OpenTVProjects';
  const target = 'D:\\Studio Projects\\作品';
  const button = '[data-testid="library-change"]';
  const confirm = '[data-testid="library-confirm"]';
  const web = await browser.newPage();
  await web.goto(url + '/settings/general');
  await web.waitForSelector('[data-testid="settings-modal"]');
  assert.equal(await web.$(button), null);
  await web.close();
  for (const locale of ['en-US', 'zh-CN'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      const labels = text[locale];
      await studio.providers.updateUserSettings({ locale, theme });
      const page = await browser.newPage();
      page.setDefaultTimeout(12000);
      await page.setViewport({ width: 1280, height: 860 });
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      await page.evaluateOnNewDocument((from, to) => {
        Object.assign(window, { __OPENTV_DESKTOP__: {
          platform: 'win32',
          async storage() {
            return ['projects', 'models', 'templates', 'vision'].map((group, i) => ({
              group, bytes: (i ? 1 : 18) * 2 ** 30, available: true, partial: false, reclaimable: 0,
            }));
          },
          library: { async manage(command: { action: string; id?: string }) {
            const { action, id } = command;
            if (action === 'info') {
              if (location.pathname === '/projects') return { info: { dir: to, previous: from, source: 'config' } };
              return { info: { dir: from, source: location.search.includes('override') ? 'env' : 'default', free: 85 * 2 ** 30 } };
            }
            if (action === 'choose' || action === 'back') return { plan: {
              id: '00000000-0000-4000-8000-000000000000', from: action === 'choose' ? from : to,
              to: action === 'choose' ? to : from, projects: action === 'choose' ? 12 : 0, links: action === 'choose' ? 3 : 0,
            } };
            document.body.dataset.libraryAction = action + '/' + id;
            return action === 'commit' ? { error: 'tools', tools: ['CLI'] } : {};
          } },
        } });
      }, current, target);
      const shot = async (state: string) => {
        if (!browserTestConfig.screenshots) return;
        await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations === 1)
            .map(a => a.finished.catch(() => 'cancelled')));
        });
        await page.screenshot({ path: join(browserTestConfig.screenshots, [locale, theme, state].join('-') + '.png') });
      };
      await page.goto(url + '/settings/privacy');
      await page.locator('[data-testid="library-settings"]').click();
      await page.waitForSelector(button + ':enabled');
      await page.$eval(button, el => el.scrollIntoView({ block: 'center' }));
      const panel = await page.$eval('[data-testid="storage-panel"]', el => el.textContent);
      for (const value of [current, labels.change, labels.default, '18 GiB', '85 GiB']) assert.ok(panel.includes(value), value);
      await shot('settings');
      await page.click(button);
      await page.waitForSelector(confirm);
      const body = await page.$eval(confirm, el => el.textContent);
      for (const value of [current, target, labels.warning, '12', '3']) assert.ok(body.includes(value), value);
      await shot('confirmation');
      await page.locator('[data-testid="library-confirm-cancel"]').click();
      await page.waitForFunction(() => document.body.dataset.libraryAction?.startsWith('cancel/'));
      await page.goto(url + '/settings/general?override=1');
      await page.waitForFunction(() => document.body.innerText.includes('OPENTV_PROJECTS_DIR'));
      assert.ok(await page.$(button + ':disabled'));
      await page.goto(url + '/projects');
      await page.waitForSelector('[data-testid="library-back"]');
      assert.ok((await page.$eval('[data-testid="library-empty"]', el => el.textContent)).includes(target));
      await shot('empty');
      await page.locator('[data-testid="library-back"]').click();
      await page.locator('[data-testid="library-confirm-confirm"]').click();
      await page.waitForSelector('[data-testid="library-empty"] [role="alert"]');
      assert.ok((await page.evaluate(() => document.body.innerText)).includes('CLI'));
      await page.setViewport({ width: 670, height: 440 });
      await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(libraryPage(locale, target, current, { error: 'replaced' })));
      assert.deepEqual(await page.$$eval('a', nodes => nodes.map(el => el.textContent)), [labels.retry, labels.locate, labels.back]);
      await shot('recovery');
      await page.close();
    }
  }
});
