import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import type { LocalAgentInfo } from '../shared/types.ts';
import type { OpenTvServerHandle } from '../server/index.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';
import { launchBrowser, resolveChromeBinary, type TestBrowser } from './helpers/browser.ts';

function makeDshAgent(reasoning?: string[], modelId = 'model-r'): LocalAgentInfo {
  return {
    id: 'dsh',
    label: 'DeepSeek Harness',
    bin: 'dsh',
    installed: true,
    probeState: 'ready',
    auth: 'ready',
    supportsMcp: true,
    models: [modelId],
    modelItems: [
      {
        id: modelId,
        label: modelId === 'model-r' ? 'Model R' : 'Model B',
        source: 'cli',
        ...(reasoning !== undefined ? { reasoning } : {}),
      },
    ],
  };
}

function makeDshSession(reasoning?: string) {
  return {
    id: 's1',
    projectId: 'p',
    canvasId: 'a',
    agentId: 'dsh',
    modelId: 'model-r',
    ...(reasoning !== undefined ? { reasoning } : {}),
    messages: [],
    state: 'idle' as const,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

test('agentSend aligns outgoing reasoning with refreshed model catalog', async (t) => {
  const { store, api, vite } = await loadUi(t);
  const { saveAgentSelection } = await vite.ssrLoadModule('/src/store/agentSend.ts');
  const sent: Array<Record<string, unknown>> = [];
  api.startAgentTurn = async (_project: string, _sid: string, body: Record<string, unknown>) => {
    sent.push(body);
    return {
      session: {
        ...makeDshSession(typeof body.reasoning === 'string' && body.reasoning ? body.reasoning : undefined),
        updatedAt: '2026-01-01T00:00:01Z',
      },
      queued: false,
    };
  };
  api.createAgentSession = async (_project: string, body: Record<string, unknown>) => {
    sent.push({ kind: 'create', ...body });
    return {
      ...makeDshSession(typeof body.reasoning === 'string' && body.reasoning ? body.reasoning : undefined),
      id: 's-new',
      agentId: typeof body.agentId === 'string' ? body.agentId : 'dsh',
      modelId: typeof body.modelId === 'string' ? body.modelId : 'model-r',
    };
  };

  const reset = (reasoning: string[] | undefined, sessionReasoning?: string) => {
    const agent = makeDshAgent(reasoning);
    store.setState({
      activeProjectId: 'p',
      activeCanvasId: 'a',
      canvases: { 'p:a': canvasFixture('a', 'r1') },
      sessions: { p: sessionReasoning === undefined ? [] : [makeDshSession(sessionReasoning)] },
      activeSessionId: sessionReasoning === undefined ? {} : { 'p:a': 's1' },
      allLocalAgents: [agent],
      localAgents: [agent],
      userSettings: {
        permissionMode: 'auto',
        defaultAgent: { agentId: 'dsh', modelId: 'model-r', reasoning: 'high' },
      },
      pushToast: () => {},
    });
  };

  // Catalog removes selected effort: outgoing turn clears stale session reasoning.
  reset(['low', 'medium'], 'high');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'hi', reasoning: 'high',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, '');
  assert.equal(sent.at(-1)?.agentId, 'dsh');
  assert.equal(sent.at(-1)?.modelId, 'model-r');

  // Direct caller omitting reasoning on a session with stale reasoning still clears it.
  reset(['low', 'medium'], 'high');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'hi',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, '');

  // Catalog removes all configurable efforts: outgoing turn clears reasoning to default.
  reset(undefined, 'high');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'hi', reasoning: 'high',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, '');

  // Catalog retains supported effort: outgoing turn preserves preference.
  reset(['low', 'high'], 'high');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'hi', reasoning: 'high',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, 'high');

  // Catalog maps alias/case: outgoing turn uses the matched catalog value.
  reset(['low', 'xhigh'], 'extra');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'hi', reasoning: 'extra',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, 'xhigh');

  // Consecutive alias round-trip: xhigh -> max -> xhigh preserves equivalent effort.
  reset(['low', 'max'], 'xhigh');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'to max', reasoning: 'xhigh',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, 'max');
  reset(['low', 'xhigh'], 'max');
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'back to xhigh', reasoning: 'max',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, 'xhigh');

  // Missing capability metadata (models only, no modelItems): retains saved preference.
  const bareAgent: LocalAgentInfo = {
    id: 'dsh', label: 'DeepSeek Harness', bin: 'dsh', installed: true,
    probeState: 'ready', auth: 'ready', supportsMcp: true, models: ['model-r'],
  };
  store.setState({
    sessions: { p: [makeDshSession('high')] },
    activeSessionId: { 'p:a': 's1' },
    allLocalAgents: [bareAgent],
    localAgents: [bareAgent],
  });
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'bare catalog', reasoning: 'high',
  }), true);
  assert.equal(sent.at(-1)?.reasoning, 'high');

  // Draft launch with stale defaultAgent.reasoning: omits unsupported effort on create and turn.
  sent.length = 0;
  reset(['low', 'medium']);
  assert.equal(await store.getState().startAgentTurn('p', undefined, {
    canvasId: 'a', content: 'launch',
  }, { launchAgentId: 'dsh', implicitModelId: 'model-r' }), true);
  assert.equal(sent[0]?.kind, 'create');
  assert.equal(sent[0]?.reasoning, undefined);
  assert.equal(sent[1]?.reasoning, undefined);

  // Bound model absent from refreshed catalog: preserves its saved preference.
  const onlyB = makeDshAgent(['low'], 'model-b');
  store.setState({
    sessions: { p: [makeDshSession('high')] },
    activeSessionId: { 'p:a': 's1' },
    allLocalAgents: [onlyB],
    localAgents: [onlyB],
  });
  assert.equal(await store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'while model-r missing', reasoning: 'high',
  }), true);
  assert.equal(sent.at(-1)?.modelId, 'model-r');
  assert.equal(sent.at(-1)?.reasoning, 'high');

  // Catalog refreshes while a picker save is pending: re-check latest catalog before sending.
  reset(['low', 'high'], 'low');
  const patch = Promise.withResolvers<void>();
  const target = { agentId: 'dsh', modelId: 'model-r', reasoning: 'high' };
  const saving = saveAgentSelection('p', 'a', 's1', target, async () => {
    await patch.promise;
    const saved = makeDshSession('high');
    store.setState({ sessions: { p: [saved] } });
    return saved;
  });
  const sending = store.getState().startAgentTurn('p', 's1', {
    canvasId: 'a', content: 'during pending save',
  });
  const lowOnly = makeDshAgent(['low']);
  store.setState({ allLocalAgents: [lowOnly], localAgents: [lowOnly] });
  patch.resolve();
  await saving;
  assert.equal(await sending, true);
  assert.equal(sent.at(-1)?.reasoning, '');

  // Cross-agent default reasoning never leaks into another agent's unconfigured launch.
  sent.length = 0;
  const hermes: LocalAgentInfo = {
    id: 'hermes', label: 'Hermes', bin: 'hermes', installed: true, probeState: 'ready',
    auth: 'ready', supportsMcp: true, models: ['model-h'],
    modelItems: [{ id: 'model-h', label: 'Model H', source: 'cli', reasoning: ['low', 'high'] }],
  };
  store.setState({
    sessions: { p: [] },
    activeSessionId: {},
    allLocalAgents: [makeDshAgent(['low', 'high']), hermes],
    localAgents: [makeDshAgent(['low', 'high']), hermes],
    userSettings: {
      permissionMode: 'auto',
      defaultAgent: { agentId: 'dsh', modelId: 'model-r', reasoning: 'high' },
    },
  });
  assert.equal(await store.getState().startAgentTurn('p', undefined, {
    canvasId: 'a', content: 'hermes launch',
  }, { launchAgentId: 'hermes', implicitModelId: 'model-h' }), true);
  assert.equal(sent[0]?.kind, 'create');
  assert.equal(sent[0]?.reasoning, undefined);
  assert.equal(sent[1]?.reasoning, undefined);
});

test('AgentRuntime normalizes empty reasoning on session creation and update', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-reasoning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectStore = new ProjectStore(dir);
  const { project } = await projectStore.createProject({ name: 'Reasoning Fixture' });
  const runtime = new AgentRuntime({
    projectStore,
    providers: new ProviderService(path.join(dir, 'config.json')),
  });

  const created = await runtime.createSession(project.id, {
    agentId: 'dsh',
    modelId: 'model-r',
    reasoning: '',
  });
  assert.equal(created.reasoning, undefined);

  const setHigh = await runtime.updateSession(project.id, created.id, { reasoning: 'high' });
  assert.equal(setHigh?.reasoning, 'high');

  const cleared = await runtime.updateSession(project.id, created.id, { reasoning: '' });
  assert.equal(cleared?.reasoning, undefined);
});

test('browser picker and Send stay consistent after catalog refresh removes reasoning effort', {
  timeout: 45_000,
}, async (t) => {
  const chrome = resolveChromeBinary();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!chrome || !existsSync(chrome) || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and a built web UI');
  }
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'opentv-reasoning-browser-'));

  let handle: OpenTvServerHandle | undefined;
  let browser: TestBrowser | undefined;
  t.after(async () => {
    await browser?.close();
    await handle?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const { createServer } = await import('../server/index.ts');
  handle = await createServer({
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'),
    jobLimits: { tempRoot: home },
    enableWatcher: false,
    webDistDir,
  });
  const { project } = await handle.store.createProject({ name: 'Reasoning Test' });
  const canvasId = project.activeCanvasId ?? project.canvases[0].id;
  const crossCanvas = await handle.store.createCanvas(project.id, { name: 'Cross Agent' });
  await handle.agentRuntime.createSession(project.id, {
    canvasId: crossCanvas.id, agentId: 'hermes', modelId: 'model-h',
  });
  const { url } = await handle.listen(0, '127.0.0.1');

  browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(10_000);
  await page.setRequestInterception(true);

  let catalogLevels: string[] | undefined = ['low', 'medium', 'high'];
  let catalogModelId = 'model-r';
  let opencodeInstalled = true;
  const turns: Array<Record<string, unknown>> = [];
  const makeHermes = (): LocalAgentInfo => ({
    id: 'hermes', label: 'Hermes', bin: 'hermes', installed: true, probeState: 'ready',
    auth: 'ready', supportsMcp: true, models: ['model-h'],
    modelItems: [{ id: 'model-h', label: 'Model H', source: 'cli', reasoning: ['low', 'high'] }],
  });
  const makeOpencode = (): LocalAgentInfo => ({
    id: 'opencode', label: 'OpenCode', bin: 'opencode', installed: opencodeInstalled,
    probeState: opencodeInstalled ? 'ready' : undefined,
    auth: 'ready', supportsMcp: true, models: opencodeInstalled ? ['model-o'] : [],
    modelItems: opencodeInstalled ? [{ id: 'model-o', label: 'Model O', source: 'cli', reasoning: ['low'] }] : [],
  });

  page.on('request', (req) => {
    const parsed = new URL(req.url());
    if (parsed.origin !== url) return void req.abort();
    if (parsed.pathname === '/api/agents' && req.method() === 'GET') {
      return void req.respond({
        contentType: 'application/json',
        body: JSON.stringify({ agents: [makeDshAgent(catalogLevels, catalogModelId), makeHermes(), makeOpencode()] }),
      });
    }
    if (parsed.pathname.endsWith('/turn') && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}') as Record<string, unknown>;
      turns.push(body);
      const nextReasoning = typeof body.reasoning === 'string' && body.reasoning ? body.reasoning : undefined;
      return void req.respond({
        contentType: 'application/json',
        body: JSON.stringify({
          queued: false,
          session: {
            id: parsed.pathname.split('/').at(-2),
            projectId: project.id,
            canvasId: typeof body.canvasId === 'string' ? body.canvasId : canvasId,
            agentId: typeof body.agentId === 'string' ? body.agentId : 'dsh',
            modelId: typeof body.modelId === 'string' ? body.modelId : 'model-r',
            ...(nextReasoning ? { reasoning: nextReasoning } : {}),
            messages: [],
            state: 'idle',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: new Date().toISOString(),
          },
        }),
      });
    }
    return void req.continue();
  });

  await page.goto(`${url}/projects/${project.id}/canvas/${canvasId}`, { waitUntil: 'domcontentloaded' });

  const picker = '[data-testid="agent-composer-model-picker"]';
  const composer = '.otv-agent-composer textarea';
  const selectEffort = async (level: string) => {
    await page.waitForSelector(picker);
    await page.click(picker);
    await page.waitForSelector('.otv-picker-popover [data-picker-agent="dsh"]', { visible: true });
    await page.click('.otv-picker-popover [data-picker-agent="dsh"]');
    await page.waitForSelector('.otv-picker-popover [data-picker-model="model-r"]', { visible: true });
    if (!(await page.$(`.otv-picker-popover [data-picker-thinking="${level}"]`))) {
      await page.click('.otv-picker-popover [data-picker-model="model-r"]');
    }
    await page.waitForSelector(`.otv-picker-popover [data-picker-thinking="${level}"]`, { visible: true });
    await page.click(`.otv-picker-popover [data-picker-thinking="${level}"]`);
    await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="${level}"]`);
  };
  const refreshCatalog = async (levels: string[] | undefined, nextModelId = 'model-r') => {
    catalogLevels = levels;
    catalogModelId = nextModelId;
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/agents');
    await page.click(picker);
    await response;
    await page.keyboard.press('Escape');
  };
  const sendMessage = async (text: string) => {
    const before = turns.length;
    await page.click(composer);
    await page.type(composer, text);
    await page.keyboard.press('Enter');
    await page.waitForFunction((expected) => document.querySelectorAll('.otv-agent-composer textarea').length >= 1 && expected, {}, true);
    const deadline = Date.now() + 8_000;
    while (turns.length === before && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(turns.length, before + 1);
    return turns.at(-1)!;
  };

  // 1. Select model-r + high, then refresh with high removed.
  await selectEffort('high');
  await refreshCatalog(['low', 'medium']);
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="default"]`);
  assert.equal(await page.$eval(picker, (el) => /High|高/.test(el.textContent ?? '')), false);
  const removedEffortTurn = await sendMessage('after removing high');
  assert.equal(removedEffortTurn.agentId, 'dsh');
  assert.equal(removedEffortTurn.modelId, 'model-r');
  assert.equal(removedEffortTurn.reasoning, '');

  // 2. Restore and select high, then refresh with no configurable efforts left.
  await refreshCatalog(['low', 'medium', 'high']);
  await selectEffort('high');
  await refreshCatalog(undefined);
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="default"]`);
  assert.equal(await page.$eval(picker, (el) => /High|高/.test(el.textContent ?? '')), false);
  const noEffortTurn = await sendMessage('after removing all efforts');
  assert.equal(noEffortTurn.agentId, 'dsh');
  assert.equal(noEffortTurn.modelId, 'model-r');
  assert.equal(noEffortTurn.reasoning, '');

  // 3. Valid preference is retained when refreshed catalog still supports it.
  await refreshCatalog(['low', 'medium', 'high']);
  await selectEffort('high');
  await refreshCatalog(['low', 'high']);
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="high"]`);
  assert.equal(await page.$eval(picker, (el) => /High|高/.test(el.textContent ?? '')), true);
  const retainedTurn = await sendMessage('while high still supported');
  assert.equal(retainedTurn.agentId, 'dsh');
  assert.equal(retainedTurn.modelId, 'model-r');
  assert.equal(retainedTurn.reasoning, 'high');

  // 4. Bound model disappears (only model-b with low remains): preserves model-r's high preference when it returns.
  await refreshCatalog(['low'], 'model-b');
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="high"]`);
  const missingModelTurn = await sendMessage('while model-r absent');
  assert.equal(missingModelTurn.agentId, 'dsh');
  assert.equal(missingModelTurn.modelId, 'model-r');
  assert.equal(missingModelTurn.reasoning, 'high');
  await refreshCatalog(['low', 'high'], 'model-r');
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="high"]`);

  // 5. Consecutive alias refresh round-trip: xhigh -> max -> send -> xhigh -> send.
  await refreshCatalog(['low', 'xhigh']);
  await selectEffort('xhigh');
  await refreshCatalog(['low', 'max']);
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="max"]`);
  const toMaxTurn = await sendMessage('to max');
  assert.equal(toMaxTurn.reasoning, 'max');
  await refreshCatalog(['low', 'xhigh']);
  await page.waitForSelector(`${picker}[data-agent="dsh"][data-value="model-r"][data-reasoning="xhigh"]`);
  const backToXhighTurn = await sendMessage('back to xhigh');
  assert.equal(backToXhighTurn.reasoning, 'xhigh');

  // 6. AgentPanel cross-agent guard: hermes session without stored reasoning ignores dsh's default high.
  await fetch(`${url}/api/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultAgent: { agentId: 'dsh', modelId: 'model-r', reasoning: 'high' } }),
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${crossCanvas.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`${picker}[data-agent="hermes"][data-value="model-h"][data-reasoning="default"]`);
  const crossTurn = await sendMessage('hermes without reasoning');
  assert.equal(crossTurn.agentId, 'hermes');
  assert.equal(crossTurn.modelId, 'model-h');
  assert.equal(crossTurn.reasoning, undefined);

  // 7. HomeView default-agent fallback: falling back from unavailable draft agent shows and keeps default reasoning.
  await fetch(`${url}/api/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultAgent: { agentId: 'opentv-native', reasoning: 'high' } }),
  });
  await page.goto(`${url}/`, { waitUntil: 'domcontentloaded' });
  const homePicker = '[data-testid="home-agent-picker"]';
  await page.waitForSelector(homePicker);
  await page.click(homePicker);
  await page.waitForSelector('.otv-picker-popover [data-picker-agent="opencode"]', { visible: true });
  await page.click('.otv-picker-popover [data-picker-agent="opencode"]');
  await page.waitForSelector('.otv-picker-popover [data-picker-model="model-o"]', { visible: true });
  await page.click('.otv-picker-popover [data-picker-model="model-o"]');
  await page.waitForSelector('.otv-picker-popover [data-picker-thinking="low"]', { visible: true });
  await page.click('.otv-picker-popover [data-picker-thinking="low"]');
  await page.waitForSelector(`${homePicker}[data-agent="opencode"][data-value="model-o"][data-reasoning="low"]`);
  opencodeInstalled = false;
  const homeRefresh = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/agents');
  await page.click(homePicker);
  await homeRefresh;
  await page.keyboard.press('Escape');
  await page.waitForSelector(`${homePicker}[data-agent="opentv-native"][data-reasoning="high"]`);
});
