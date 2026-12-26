import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { buildTextNodeDataFromContent } from '../shared/asset-drop.ts';
import type { ScriptShot } from '../shared/types.ts';
import { upstreamTextParts } from '../shared/canvas-inputs.ts';
import { editShot, manualScript } from '../web/src/components/canvas/nodes/scriptShotEdit.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

const original = 'A conductor in a copper coat. A red tram at dusk.';
const frame = 'Close-up of the ticket.';
const shots: ScriptShot[] = ['Arrival', 'Departure', 'Return'].map((title, index) => ({
  id: String(index), index: index + 1, title, durationSec: 5,
  scene: 'Platform ' + index, dialogue: 'Caption ' + index, visualPrompt: 'A distinct angle ' + index,
}));

async function storyboard(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'manual-script-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  const ids = [project.id, canvas.id] as const;
  const { node: script } = await store.addNode(...ids, {
    type: 'script', data: { mode: 'manual', prompt: original, scriptShots: shots },
  });
  const { node: image } = await store.addNode(...ids, { type: 'image', data: { prompt: frame } });
  await store.connectNodes(...ids, { source: script.id, sourceHandle: 'out_text', target: image.id, targetHandle: 'prompt' });
  const prompts: string[] = [];
  const unexpected = async () => assert.fail('Only the image provider should be called');
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected, generateAudio: unexpected, generateVideo: unexpected,
    async generateImage(input) {
      prompts.push(input.prompt);
      return { model: 'image', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
    },
  });
  return {
    update: (data: Partial<typeof script.data>) => store.updateNode(...ids, script.id, { data }),
    runScript: () => executor.runNode(...ids, script.id),
    async render() {
      const count = prompts.length;
      await executor.runNode(...ids, image.id);
      assert.equal(prompts.length, count + 1);
      return prompts[count];
    },
  };
}

test('editing or clearing a caption keeps the independent visual brief in the outgoing image prompt', async t => {
  const { update, render } = await storyboard(t);
  const first = await render();
  assert.ok(first.includes(original) && first.includes(frame));
  for (const dialogue of ['Updated caption', '']) {
    const edited = editShot(shots[1], { ...shots[1], dialogue })!;
    const patch = manualScript(shots.with(1, edited));
    const { node: source } = await update(patch);
    assert.equal(source.data.scriptShots?.[1].dialogue, dialogue);
    assert.deepEqual(upstreamTextParts([{ source }]), [patch.outputText]);
    assert.equal(await render(), first);
  }
});

test('an executed storyboard uses the saved visual brief on the next image run', async t => {
  const { update, runScript, render } = await storyboard(t);
  await runScript();
  const revised = 'A pilot in a silver jacket. A blue airport lounge.';
  await update({ prompt: revised });
  const next = await render();
  assert.ok(next.includes(frame) && next.includes(revised), next);
  assert.ok(!next.includes(original));
  await runScript();
  assert.equal(await render(), next);
  await update({ prompt: '' });
  const cleared = await render();
  assert.ok(!cleared.includes(original) && !cleared.includes(revised));
});

test('a shots-only manual script still passes edited shots to images', async t => {
  const { update, render } = await storyboard(t);
  const patch = manualScript(shots);
  await update({ ...patch, prompt: '' });
  assert.ok((await render()).includes(patch.outputText));
});

test('the original shot list from a JSON import cannot override edits to those shots', async t => {
  const { update, render } = await storyboard(t);
  const imported = buildTextNodeDataFromContent(JSON.stringify(shots), 'shots.json');
  const rows = imported.scriptShots!;
  const edited = editShot(rows[1], { ...rows[1], scene: 'New platform', dialogue: '' })!;
  const patch = manualScript(rows.with(1, edited));
  await update({ prompt: imported.prompt, ...patch });
  const prompt = await render();
  assert.ok(prompt.includes(patch.outputText), prompt);
  assert.doesNotMatch(prompt, /Caption 1/);
});

test('other sources and non-image consumers retain the selected take', async t => {
  const { update, render } = await storyboard(t);
  const { node: source } = await update({ outputText: 'Selected take' });
  const input = [{ source }];
  for (const target of ['text', 'video', 'audio', 'editor'] as const) {
    assert.deepEqual(upstreamTextParts(input, undefined, target), ['Selected take']);
  }
  await update({ mode: 'chat' });
  assert.equal(await render(), frame + '\n\nSelected take');
});
