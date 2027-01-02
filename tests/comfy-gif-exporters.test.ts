import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProviderService } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

const red = Buffer.from('R0lGODlhAQABAIAAAAAAAP8AACwAAAAAAQABAAACAUwAOw==', 'base64');
const blue = Buffer.from(red);
blue[16] = 0;
blue[18] = 255;

for (const engine of ['comfyui', 'freevideo']) for (const temporary of [false, true]) {
  for (const mode of ['text', 'frames']) {
    test([engine, mode, temporary ? 'temporary' : 'saved', 'GIF exporters preserve take order'].join(' '), async t => {
      const env = isolateLocalWorkflows(t);
      const dir = await mkdtemp(join(tmpdir(), 'gif-export-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const image = join(dir, 'first.png'), lastImage = join(dir, 'last.png');
      await writeFile(image, makeValidPng(255, 0, 0));
      await writeFile(lastImage, makeValidPng(0, 0, 255));
      const service = new ProviderService(join(dir, 'config.json'));
      const providerId = 'local-minimax-h3';
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188' });
      const paths = ['take.mp4', 'take-2.gif', 'take-3.gif'].map(name => join(dir, name));
      const generate = (saveToPath?: string) => service.generateVideo({ providerId, prompt: 'shot', saveToPath,
        ...(mode === 'text' ? { model: 'local-h3' } :
          { model: 'local/minimax-h3-fl2va', mode: 'first-last-frame' as const, image, lastImage }) });
      const save = () => generate(paths[0]);
      const source = mode === 'text' ? 'sampler' : 'pair';
      const saver = (format: unknown, id = source, class_type = 'VHS_VideoCombine') =>
        ({ class_type, inputs: { images: [id, 0], format, save_output: !temporary } });
      let solo = false;
      const workflow = (preview: object, useGif = true) => {
        env.OPENTV_LOCAL_H3_WORKFLOW = JSON.stringify({
          sampler: { class_type: 'Sampler', inputs: { text: '{{PROMPT}}' } },
          first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
          last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
          pair: { class_type: 'ImageBatch', inputs: { image1: ['first', 0], image2: ['last', 0] } },
          fmt: { class_type: 'ComfySwitchNode', inputs: { switch: useGif, on_true: 'image/gif', on_false: 'video/h264-mp4' } },
          enabled: { class_type: 'PrimitiveBoolean', inputs: { value: !temporary } },
          destination: { class_type: 'ComfySwitchNode', inputs: { switch: ['enabled', 0], on_true: true, on_false: false } },
          ...(solo ? { preview } : { movie: saver('video/h264-mp4'), preview, final: saver('image/gif') }),
        });
      };
      const file = (filename: string) => ({ gifs: [{ filename, type: temporary ? 'temp' : 'output' }] });
      let preview: object | undefined;
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { outputs: solo ? { preview } : {
          movie: file('movie.mp4'), preview, final: file('blue.gif'),
        } } });
        assert.equal(pathname, '/view');
        const name = searchParams.get('filename');
        return new Response(new Uint8Array(name === 'red.gif' ? red : name === 'blue.gif' ? blue : VALID_MP4_BUFFER));
      });
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const complete = async () => {
        preview = file('red.gif');
        assert.deepEqual((await save()).outputs.map(o => o.savedPath), paths);
        assert.deepEqual(await read(), [VALID_MP4_BUFFER, red, blue]);
      };
      const blocked = async (entry?: object) => {
        preview = entry;
        const previous = await read();
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), previous);
      };
      const switched = saver('image/gif');
      for (const exporter of [
        saver('image/gif', source, 'CustomVideoExporter'),
        saver(undefined, source, 'SaveGIF'),
        saver('gif', source, 'SaveGIF'),
        saver(['fmt', 0], source, 'SaveGIF'),
        { ...switched, inputs: { ...switched.inputs, save_output: ['destination', 0] } },
      ]) {
        workflow(exporter);
        await complete();
        await blocked();
        await blocked({ gifs: [] });
        await complete();
      }

      workflow(saver(['fmt', 0]));
      await blocked();
      await complete();
      workflow(saver('video/h264-mp4'));
      await blocked(file('red.gif'));
      if (mode === 'frames') {
        workflow(saver(['fmt', 0], 'first'), false);
        await blocked(file('stale.mp4'));
        for (const stale of [saver(undefined, 'first', 'CustomSaver'), saver('video/h264-mp4', 'first')]) {
          workflow(stale);
          await blocked(file('stale.mp4'));
        }
        workflow(saver(['fmt', 0], 'first'));
        await complete();

        solo = true;
        workflow(saver(['fmt', 0]));
        assert.deepEqual((await generate()).outputs.map(o => o.buffer), [red]);
        await blocked(file('red.gif'));
        workflow(saver('video/h264-mp4'));
        await assert.rejects(generate(), { code: 'LOCAL_OUTPUT_INVALID' });
      }
    });
  }
}
