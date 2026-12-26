import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { cleanupServerHome, createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

test('manual panning keeps the viewport and restores usable controls on a narrow canvas', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = resolve('web/dist');
  if (!executablePath || !existsSync(join(webDistDir, 'index.html'))) {
    return t.skip('Requires built web/dist and local Chrome');
  }
  const root = await mkdtemp(join(tmpdir(), 'opentv-manual-pan-'));
  const cleanup = cleanupServerHome(t, root, 3);
  const handle = await createServer({
    port: 0, host: '127.0.0.1', webDistDir, enableWatcher: false, writeRuntimeState: false,
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), prismCatalog: { env: 'off' },
  });
  cleanup(() => handle.close());
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox'] });
  cleanup(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({ width: 900, height: 640 });
  const { project, canvas } = await handle.store.createProject({ name: 'Portrait composition' });
  await handle.store.updateCanvas(project.id, canvas.id, {
    nodes: [{ id: 'card', type: 'image', position: { x: 260, y: 160 },
      data: { label: 'Portrait', nodeType: 'image', status: 'idle', aspectRatio: '9:16', prompt: 'A lighthouse at dawn' } }],
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.locator('.react-flow__node').click({ offset: { x: 50, y: 22 } });
  await page.waitForFunction(() => {
    const card = document.querySelector('.react-flow__node.selected')?.getBoundingClientRect();
    const dock = document.querySelector('.otv-param-dock')?.getBoundingClientRect();
    return card && dock && dock.height >= 200 && dock.top >= card.bottom;
  });
  const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
  const card = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().toJSON());
  const x = stage.left + 10;
  const y = stage.top + 48;
  const dx = stage.left + stage.width / 2 - card.left - card.width / 2;
  const dy = stage.bottom - 152 - card.bottom;
  const expectOverlays = async (hidden: boolean) => {
    await page.waitForFunction(hide => ['.otv-param-dock-wrap', '.otv-node-actions'].every(selector => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const style = getComputedStyle(el);
      return style.opacity === (hide ? '0' : '1') && (style.pointerEvents === 'none') === hide;
    }), { timeout: 2500 }, hidden);
  };
  const viewport = () => page.$eval('.react-flow__viewport', el => (el as HTMLElement).style.transform);
  const initial = await viewport();
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await expectOverlays(true);
  await page.mouse.up({ button: 'middle' });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const panned = await viewport();
  assert.notEqual(panned, initial);
  // Wait past the delayed dock correction and React Flow's fit animation.
  await new Promise(resolve => setTimeout(resolve, 400));
  const controls = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const dock = rect('.otv-param-dock');
    const visible = ['.otv-dock-prompt-input', '[data-testid="dock-run-btn"]'].every(selector => {
      const el = document.querySelector(selector)!;
      const box = el.getBoundingClientRect();
      return box.height > 0 && box.top >= dock.top && box.bottom <= dock.bottom &&
        el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    return visible && dock.bottom <= rect('.otv-canvas-bottom-bar').top - 8;
  });
  assert.equal(await viewport(), panned);
  assert.ok(controls);
  await expectOverlays(false);

  // Start a node drag and interrupt it without a pointer release.
  const point = await page.$eval('.react-flow__node.selected', el => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + 40, y: rect.top + 18 };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y - 35, { steps: 4 });
  await expectOverlays(true);
  const other = await browser.newPage();
  await other.bringToFront();
  await page.bringToFront();
  await expectOverlays(false);
  await page.mouse.up();
});
