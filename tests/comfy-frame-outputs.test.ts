import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { prepareComfyVideoWorkflow } from '../server/providers/comfy-workflow.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const sources = {
  first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
  last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
  pair: { class_type: 'ImageBatch', inputs: { image1: ['first', 0], image2: ['last', 0] } },
};
const movie = (id: string) => ({ class_type: 'VHS_VideoCombine', inputs: { images: [id, 0], format: 'video/h264-mp4' } });
const animation = (id: string) => ({ class_type: 'SaveAnimatedGIF', inputs: { images: [id, 0] } });

async function fixture(t: TestContext, engine: string) {
  const env = isolateLocalWorkflows(t);
  const dir = await mkdtemp(join(tmpdir(), 'movie-outputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = join(dir, 'red.png'), lastImage = join(dir, 'blue.png');
  await writeFile(image, makeValidPng(255, 0, 0, 16, 16));
  await writeFile(lastImage, makeValidPng(0, 0, 255, 16, 16));
  const service = new ProviderService(join(dir, 'config.json'));
  const providerId = 'local-minimax-h3', model = 'local/minimax-h3-fl2va', mode = 'first-last-frame' as const;
  await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
    notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188' });
  const adapter = createWorkflowProviderAdapter(service);
  const check = () => adapter.validateMediaBindings([{
    id: 'shot', type: 'video', position: { x: 0, y: 0 },
    data: { label: 'Shot', nodeType: 'video', status: 'idle', model, mode, providerId },
  }], undefined, new Map([['shot', { mode, videoInputs: { image, lastImage, referenceImages: [] } }]]), true);
  const run = (name = 'take.mp4') => service.generateVideo({ providerId, requiredProviderId: providerId, model, mode,
    prompt: 'shot', image, lastImage, saveToPath: join(dir, name) });
  const graph = (nodes: object) => { env.OPENTV_LOCAL_H3_WORKFLOW = JSON.stringify({ ...sources, ...nodes }); };
  return { graph, run, check, dir, image, lastImage, service, providerId, model, mode };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const temporary of [false, true]) {
    test(engine + ' preserves ' + (temporary ? 'temporary' : 'saved') + ' custom MP4 companion slots', async t => {
      const { graph, run, dir, check } = await fixture(t, engine);
      const { ffmpeg } = await resolveMediaBinaries();
      assert.ok(ffmpeg);
      const colors = ['red', 'lime', 'blue'];
      const movies = colors.map(color => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=16x16',
        '-frames:v', '1', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']));
      const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const saver = (class_type: string, port: string, source = 'pair') =>
        ({ class_type, inputs: { [port]: [source, 0], save_output: !temporary } });
      const other = saver('VHS_VideoCombine', 'images');
      const entry = (i: number) => ({ videos: [{ filename: colors[i] + '.mp4', type: temporary ? 'temp' : 'output' }] });
      let fault = '';
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') {
          const outputs = fault === 'leading' ? { b: entry(1), a: entry(0), c: entry(2) }
            : { a: entry(0), b: fault === 'missing' ? undefined : entry(1), c: entry(2) };
          return Response.json({ job: { outputs } });
        }
        assert.equal(pathname, '/view');
        const i = colors.findIndex(color => color + '.mp4' === searchParams.get('filename'));
        if (i === 1 && fault === '502') return new Response(null, { status: 502 });
        if (i === 1 && fault === 'empty') return new Response(null);
        const bytes = i === 1 && fault === 'corrupt' ? movies[i].subarray(0, 32) : movies[i];
        return new Response(new Uint8Array(bytes));
      });
      const complete = async (order = '') => {
        fault = order;
        assert.deepEqual((await run()).outputs.map(file => file.savedPath), paths);
        assert.deepEqual(await read(), movies);
      };
      for (const [class_type, port, declared] of [
        ['CustomMP4Saver', 'video_frames', true], ['CustomMP4Saver', 'custom_port', true],
        ['CustomSaver', 'video_frames', true], ['CustomSaver', 'custom_port', true],
        ['VideoCombine', 'images', false], ['AnimateDiffCombine', 'custom_port', false],
      ] as const) {
        const middle = saver(class_type, port);
        graph({ a: other, b: middle, c: other });
        await complete();
        // Reporting first does not make an unfamiliar exporter the primary.
        if (!declared) await complete('leading');
        const previous = [movies[2], movies[0], movies[1]];
        await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
        // Only a declared saver can reserve a slot when history omits the node altogether.
        const faults = ['502', 'empty', 'corrupt'];
        if (declared) faults.push('missing');
        for (fault of faults) {
          await assert.rejects(run(), fault === '502' ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        await complete();
        graph({ a: saver('VHS_VideoCombine', 'images', 'first'), b: middle });
        await assert.rejects(check(), /LAST_FRAME/);
      }
      for (const last of [other, saver('VideoCombine', 'images')]) {
        graph({ a: other, b: saver('CustomMP4Saver', 'images', 'first'), c: last });
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), movies);
      }
    });
  }

  const generic = { class_type: 'CustomSaver', inputs: { images: ['pair', 0] } };
  for (const layout of ['text exports', 'temporary movies', 'temporary GIFs', 'temporary partial GIFs', 'temporary switched GIFs',
    'temporary mixed batches', 'partial previews',
    'saved switched previews', 'temporary switched previews', 'saved generic previews', 'temporary generic previews']) {
    test(engine + ' preserves take numbers across incomplete ' + layout, async t => {
      const { graph, run, dir, service, providerId } = await fixture(t, engine);
      const text = layout === 'text exports', partial = layout.endsWith('previews');
      const partialGif = layout === 'temporary partial GIFs' || layout === 'temporary switched GIFs';
      const saved = text || layout.startsWith('saved');
      const ids = ['save', 'one', 'two'];
      const isGif = (i: number) => layout.endsWith('GIFs') || (layout !== 'temporary movies' && i > 0);
      const ext = (i: number) => isGif(i) ? '.gif' : '.mp4';
      const paths = ids.map((_, i) => join(dir, 'take' + (i ? '-' + (i + 1) : '') + ext(i)));
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const save = () => text ? service.generateVideo({ providerId, requiredProviderId: providerId,
        model: 'local-h3', prompt: 'shot', saveToPath: paths[0] }) : run('take' + ext(0));
      const combine = (i: number) => ({ class_type: 'VHS_VideoCombine', inputs: {
        images: [(partial || partialGif) && i === 1 ? 'first' : 'pair', 0], save_output: saved, format: isGif(i) ? 'image/gif' : 'video/h264-mp4',
      } });
      const oneSaver = layout.includes('generic') ? { class_type: 'CustomSaver', inputs: { images: ['first', 0], save_output: saved } }
        : layout.includes('switched') ? { ...combine(1), inputs: { ...combine(1).inputs, format: ['fmt', 0] } } : combine(1);
      graph(text ? { save: movie('pair'), one: { class_type: 'CustomSaver', inputs: { prompt: '{{PROMPT}}' } }, two: animation('pair') }
        : { save: combine(0), one: oneSaver, two: combine(2), fmt: { class_type: 'ComfySwitchNode',
          inputs: { switch: true, on_true: 'image/gif', on_false: 'video/h264-mp4' } } });
      const files = ids.map((id, i) => ({ filename: id + ext(i), type: saved ? 'output' : 'temp' }));
      const bodies = ids.map((_, i) => Buffer.from(isGif(i) ? gif : VALID_MP4_BUFFER));
      if (isGif(2)) bodies[2][16] = 0;
      else bodies[2].write('iso2', 8);
      let one: object | undefined, replacement: Buffer | undefined;
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        const outputs = { save: { files: [files[0]] }, one, two: { files: [files[2]] } };
        if (pathname === '/history/job') return Response.json({ job: { outputs } });
        const name = searchParams.get('filename')!;
        if (name === 'failed.gif') return new Response(null, { status: 502 });
        if (name === 'thumb.png') return new Response(new Uint8Array(makeValidPng()));
        const i = files.findIndex(file => file.filename === name);
        return new Response(new Uint8Array(i === 1 && replacement ? replacement : bodies[i]));
      });
      const previous = paths.map((_, i) => isGif(i) ? gif : VALID_MP4_BUFFER);
      await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
      const blocked = async () => {
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), previous);
      };
      for (one of [undefined, {}, { files: [] }]) await blocked();
      one = { files: [files[1]] };
      if (isGif(1)) {
        const truncated = Buffer.from(gif.subarray(0, 16)), corrupt = Buffer.from(gif);
        truncated[15] = 0x3b; // false trailer inside the color table
        corrupt[29] = 0xff; // invalid LZW code size, complete blocks and trailer
        files[1].filename = 'unlabelled';
        for (replacement of [truncated, corrupt, makeValidPng()]) await blocked();
        replacement = undefined;
      }
      assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
      assert.deepEqual(await read(), bodies);
      if (partialGif) {
        files[1].filename = 'failed.gif';
        await assert.rejects(save(), /HTTP 502/);
        assert.deepEqual(await read(), bodies);
        files[1].filename = 'one.gif';
        replacement = Buffer.alloc(0);
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), bodies);
        replacement = undefined;
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
        assert.deepEqual(await read(), bodies);
      }
      if (text) {
        one = { files: [{ filename: 'thumb.png' }] };
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths.slice(0, 2));
      } else if (!saved && (partial || layout === 'temporary mixed batches')) {
        assert.deepEqual((await run('preview.gif')).outputs.map(file => file.buffer), bodies.slice(partial ? 2 : 1));
      }
    });
  }

  for (const port of ['input', 'image_sequence', 'custom_port', 'runtime GIF', 'runtime movie']) {
    test(engine + ' keeps numbered takes in history order with ' + port, async t => {
      const { graph, run, dir } = await fixture(t, engine);
      const runtime = port.startsWith('runtime'), video = port === 'runtime movie';
      const ext = video ? '.mp4' : '.gif';
      const names = ['take', 'take-2', 'take-3'].map(name => name + ext);
      const paths = names.map(name => join(dir, name));
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const bodies = names.map((_, i) => {
        const bytes = Buffer.from(video ? VALID_MP4_BUFFER : gif);
        if (video) bytes.write(['isom', 'iso2', 'mp41'][i], 8);
        else bytes[16 + i] = 0;
        return bytes;
      });
      let fault: number | 'missing' | undefined;
      const entry = (i: number) => ({ files: [{ filename: names[i], type: runtime ? 'temp' : 'output' }] });
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { outputs: {
          a: entry(0), b: fault === 'missing' ? undefined : entry(1), c: entry(2),
        } } });
        assert.equal(pathname, '/view');
        const index = names.indexOf(searchParams.get('filename')!);
        if (index === 1 && typeof fault === 'number') return new Response(null, { status: fault });
        return new Response(new Uint8Array(bodies[index]));
      });
      const save = () => run(names[0]);
      const complete = async () => {
        fault = undefined;
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
        assert.deepEqual(await read(), bodies);
      };
      const saver = (save_output: unknown) => ({ class_type: 'VHS_VideoCombine', inputs: {
        images: ['pair', 0], format: video ? 'video/h264-mp4' : 'image/gif', save_output,
      } });
      const flag = { class_type: 'RuntimeBoolean', inputs: {} };
      const other = saver(!runtime);
      const middle = runtime ? saver(['flag', 0]) : { class_type: 'SaveGIF', inputs: { [port]: ['pair', 0] } };
      graph({ flag, a: other, b: middle, c: other });
      await complete();
      for (fault of ['missing', 502, 200] as const) {
        await assert.rejects(save(), fault === 502 ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), bodies);
      }
      await complete();
      if (runtime) {
        graph({ flag, a: other, b: other, c: middle });
        await complete();
      }
    });
  }

  for (const gifFirst of [false, true]) for (const layout of ['single', 'dedicated', 'mixed']) {
    const dedicated = layout !== 'single';
    const main = gifFirst ? 'gif' : 'mp4', other = gifFirst ? 'mp4' : 'gif';
    test(engine + ' protects numbered ' + other + ' files with ' + layout + ' text savers', async t => {
      const { graph, dir, service, providerId } = await fixture(t, engine);
      const saver = (gif: boolean) => gif ? animation('source') : movie('source');
      graph(dedicated ? { source: { class_type: 'Sampler', inputs: { prompt: '{{PROMPT}}' } },
        latent: { class_type: 'SaveLatent', inputs: { samples: ['source', 0] } },
        save: saver(gifFirst), one: saver(!gifFirst), two: layout === 'mixed' ? generic : saver(!gifFirst) }
        : { save: { class_type: 'CustomSaver', inputs: { prompt: '{{PROMPT}}' } } });
      const paths = ['take.' + main, 'take-2.' + other, 'take-3.' + other].map(name => join(dir, name));
      const save = () => service.generateVideo({ model: 'local-h3', prompt: 'shot', providerId,
        requiredProviderId: providerId, saveToPath: paths[0] });
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const a = gifFirst ? VALID_MP4_BUFFER : gif, b = Buffer.from(a);
      if (gifFirst) b.write('iso2', 8);
      else b[16] = 0;
      const primary = gifFirst ? gif : VALID_MP4_BUFFER;
      const names = ['main.' + main, ...['one', 'two'].map(id => dedicated ? id + '.' + other : id)];
      const entries: { filename: string; format?: string }[] = names.map(filename => ({ filename }));
      const first = { files: [entries[1]] };
      let one: object | undefined = first, failure: Response | undefined;
      let bodies = [primary, a, b];
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { status: { completed: true },
          outputs: dedicated ? { save: { files: [entries[0]] }, one, two: { files: [entries[2]] } }
            : { save: { files: entries } } } });
        assert.equal(pathname, '/view');
        const index = names.indexOf(searchParams.get('filename')!);
        if (searchParams.get('filename') === 'thumbnail') return new Response(new Uint8Array(makeValidPng()));
        if (index === 1 && failure) return failure;
        return new Response(new Uint8Array(bodies[index]));
      });
      await save();
      let previous = await read();
      assert.deepEqual(previous, bodies);
      bodies = [primary, b, a];
      if (dedicated) {
        for (one of [undefined, {}, { files: [] }]) {
          await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        one = first;
      }
      for (const filename of ['one', 'one.bin']) {
        names[1] = filename;
        entries[1].filename = filename;
        for (failure of [new Response(null, { status: 502 }), new Response(null), new Response(new Uint8Array(makeValidPng()))]) {
          await assert.rejects(save(), failure.status === 502 ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        failure = undefined;
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
        assert.deepEqual(await read(), bodies);
        previous = bodies;
        bodies = [primary, bodies[2], bodies[1]];
      }
      if (dedicated) {
        one = { files: [entries[2]] };
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths.slice(0, 2));
      } else {
        entries.splice(1, 0, { filename: 'thumbnail', format: 'image/png' });
        await save();
        assert.deepEqual(await read(), bodies);
      }
    });
  }

  test(engine + ' accepts a lone GIF under a synthetic history key without inferring a missing saver', async t => {
    const { graph, dir, run } = await fixture(t, engine);
    let key = 'result';
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') return Response.json({ job: { outputs: { [key]: { gifs: [{ filename: 'a.gif' }] } } } });
      assert.equal(pathname, '/view');
      return new Response(new Uint8Array(gif));
    });
    graph({ save: animation('pair') });
    const path = join(dir, 'take.gif');
    for (key of ['save', 'result']) {
      await writeFile(path, 'previous');
      await run('take.gif');
      assert.deepEqual(await readFile(path), gif);
    }
    graph({ save: animation('pair'), second: animation('pair') });
    await writeFile(path, 'previous');
    await assert.rejects(run('take.gif'), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.equal(await readFile(path, 'utf8'), 'previous');
  });

  for (const source of ['movie', 'gif', 'generic movies', 'mixed GIF savers']) {
    const gifFirst = source === 'gif' || source === 'generic movies';
    const main = gifFirst ? 'gif' : 'mp4', other = gifFirst ? 'mp4' : 'gif';
    test(engine + ' preserves numbered ' + other + ' companions when a saver or download is missing: ' + source, async t => {
      const { graph, run, dir } = await fixture(t, engine);
      const companion = source === 'generic movies' ? (id: string) => ({ class_type: 'CustomSaver', inputs: { images: [id, 0] } })
        : gifFirst ? movie : animation;
      graph({ save: gifFirst ? animation('pair') : movie('pair'),
        one: companion('pair'), two: source === 'mixed GIF savers' ? generic : companion('pair') });
      const file = (name: string) => ({ files: [{ filename: name }] });
      const first = file('first.' + other), second = file('second.' + other);
      let separate = true;
      let entry: object | undefined = first, failure: Response | undefined;
      const primary = gifFirst ? gif : VALID_MP4_BUFFER;
      const a = gifFirst ? VALID_MP4_BUFFER : gif, b = Buffer.from(a);
      if (gifFirst) b.write('iso2', 8);
      else b[16] = 0;
      assert.notDeepEqual(a, b);
      const views: string[] = [];
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { status: { completed: true },
          outputs: { save: file('take.' + main), one: entry, two: separate ? second : undefined } } });
        assert.equal(pathname, '/view');
        const name = searchParams.get('filename')!;
        views.push(name);
        if (name === 'still.png') return new Response(new Uint8Array(makeValidPng()));
        if (name.startsWith('first') && failure) return failure;
        return new Response(new Uint8Array(name.startsWith('take.') ? primary : name.startsWith('first') ? a : b));
      });
      const paths = ['take.' + main, 'take-2.' + other, 'take-3.' + other].map(name => join(dir, name));
      const readTakes = () => Promise.all(paths.map(path => readFile(path)));
      const save = () => run('take.' + main);
      await save();
      const previous = [primary, a, b];
      assert.deepEqual(await readTakes(), previous);
      for (entry of [undefined, {}, { files: [] }]) {
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readTakes(), previous);
      }
      if (source === 'generic movies') {
        entry = file('still.png');
        assert.deepEqual((await save()).outputs.map(o => o.savedPath), paths.slice(0, 2));
        assert.deepEqual(await readTakes(), [primary, b, b]);
        entry = first;
        await save();
        assert.deepEqual(await readTakes(), previous);
      }
      entry = first;
      failure = new Response(null, { status: 502 });
      await assert.rejects(save(), /HTTP 502/);
      assert.deepEqual(await readTakes(), previous);
      if (!gifFirst) for (const body of [Buffer.alloc(0), makeValidPng(), gif.subarray(0, -1), Buffer.from([0, 1, 2, 3])]) {
        failure = new Response(new Uint8Array(body), { headers: { 'content-type': 'image/gif' } });
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readTakes(), previous);
      }
      if (gifFirst) for (const name of ['first', 'first.bin']) {
        entry = file(name);
        failure = new Response(new Uint8Array(makeValidPng()));
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readTakes(), previous);
        failure = undefined;
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
        assert.deepEqual(await readTakes(), previous);
      }
      failure = undefined;
      entry = second;
      views.length = 0;
      assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths.slice(0, 2));
      assert.deepEqual(views, ['take.' + main, 'second.' + other]);
      entry = first;
      assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths);
      assert.deepEqual(await readTakes(), previous);
      // A single saver can also report both files.
      separate = false;
      graph({ save: gifFirst ? animation('pair') : movie('pair'), one: companion('pair') });
      entry = { files: [...first.files, ...second.files] };
      failure = new Response(null, { status: 502 });
      await assert.rejects(save(), /HTTP 502/);
      assert.deepEqual(await readTakes(), previous);
      if (!gifFirst) {
        entry = undefined;
        failure = undefined;
        assert.deepEqual((await save()).outputs.map(file => file.savedPath), paths.slice(0, 1));
        assert.deepEqual(await readTakes(), previous);
      }
    });
  }

  for (const textOnly of [false, true]) {
    test(engine + ' protects numbered GIFs from a generic ' + (textOnly ? 'text' : 'frame') + ' exporter', async t => {
      const { graph, run, dir, service, providerId } = await fixture(t, engine);
      graph({ save: textOnly ? { class_type: 'CustomSaver', inputs: { prompt: '{{PROMPT}}' } } : generic });
      const names = ['movie.mp4', 'first.gif', 'second.gif'];
      let order = names;
      const paths = ['take.mp4', 'take-2.gif', 'take-3.gif'].map(name => join(dir, name));
      const save = () => textOnly ? service.generateVideo({ model: 'local-h3', prompt: 'shot', providerId,
        requiredProviderId: providerId, saveToPath: paths[0] }) : run();
      const read = () => Promise.all(paths.map(path => readFile(path)));
      const a = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'), b = Buffer.from(a);
      b[16] = 0;
      let bodies = [VALID_MP4_BUFFER, a, b], failure: Response | undefined;
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { outputs: {
          save: { files: order.map(filename => ({ filename })) },
        } } });
        assert.equal(pathname, '/view');
        const index = names.indexOf(searchParams.get('filename')!);
        if (index === 1 && failure) return failure;
        return new Response(new Uint8Array(bodies[index]));
      });
      await save();
      const previous = await read();
      assert.deepEqual(previous, bodies);
      bodies = [VALID_MP4_BUFFER, b, a];
      for (failure of [new Response(null, { status: 502 }), new Response(null),
        new Response(new Uint8Array(makeValidPng())), new Response(new Uint8Array(a.subarray(0, 10)))]) {
        await assert.rejects(save(), failure.status === 502 ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), previous);
      }
      failure = undefined;
      await save();
      assert.deepEqual(await read(), bodies);
      order = [names[1], names[0], names[2]];
      await save();
      assert.deepEqual(await read(), bodies);
      const complete = await read();
      bodies = [VALID_MP4_BUFFER.subarray(0, 32), a, b];
      for (order of [names.slice(1), names.slice(0, 1)]) {
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), complete);
      }
    });
  }

  const temporary = { class_type: 'VHS_VideoCombine', inputs: { ...movie('pair').inputs, save_output: false } };
  const videos = ['a.mp4', 'b.mp4', 'c.mp4'].map(filename => ({ filename }));
  const preview = { gifs: [{ filename: 'preview.gif' }] };
  for (const { source, nodes, outputs, gifPosition, textOnly = false } of [
    { source: 'movie saver', nodes: { save: movie('pair'), gif: animation('pair') },
      outputs: { save: { videos }, gif: preview }, gifPosition: 'last' },
    { source: 'generic saver and GIF destination', nodes: { save: generic, gif: animation('pair') },
      outputs: { save: { images: videos }, gif: preview }, gifPosition: 'first' },
    { source: 'text saver and GIF destination', textOnly: true,
      nodes: { save: { class_type: 'CustomSaver', inputs: { prompt: '{{PROMPT}}' } } },
      outputs: { save: { files: [...preview.gifs, ...videos] } }, gifPosition: 'first' },
    { source: 'secondary generic saver', nodes: { save: movie('pair'), extra: generic },
      outputs: { save: { videos: videos.slice(0, 1) }, extra: { images: videos.slice(1) } } },
    { source: 'temporary saver', nodes: { save: temporary },
      outputs: { save: { videos: videos.map(file => ({ ...file, type: 'temp' })) } } },
  ]) {
    test(engine + ' preserves numbered movies across a failed save and retry: ' + source, async t => {
      const { graph, run, dir, service, providerId } = await fixture(t, engine);
      graph(nodes);
      const movies = [1, 2, 3].map(id => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]));
      let batch = movies, failed = '', failure: Response | undefined;
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
        if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
        if (pathname === '/history/job') return Response.json({ job: { outputs } });
        assert.equal(pathname, '/view');
        const name = searchParams.get('filename');
        if (name === failed && failure) return failure;
        return new Response(new Uint8Array(name === 'preview.gif' ? gif : batch[videos.findIndex(v => v.filename === name)]));
      });
      const paths = gifPosition === 'first' ? ['take.gif', 'take-2.mp4', 'take-3.mp4', 'take-4.mp4'] : ['take.mp4', 'take-2.mp4', 'take-3.mp4'];
      if (gifPosition === 'last') paths.push('take-4.gif');
      const save = () => textOnly ? service.generateVideo({ model: 'local-h3', prompt: 'shot', providerId,
        requiredProviderId: providerId, saveToPath: join(dir, paths[0]) }) : run(paths[0]);
      async function verify(expected: Buffer[]) {
        const bytes = gifPosition === 'first' ? [gif, ...expected] : gifPosition === 'last' ? [...expected, gif] : expected;
        assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('take')).sort(), [...paths].sort());
        assert.deepEqual(await Promise.all(paths.map(name => readFile(join(dir, name)))), bytes);
      }
      await save();
      await verify(movies);
      batch = [movies[1], movies[2], movies[0]];
      const slot = textOnly ? 'a.mp4' : 'b.mp4';
      for ([failed, failure] of [
        [slot, new Response(null, { status: 502 })], ['a.mp4', new Response(null)],
        [slot, new Response(new Uint8Array(makeValidPng()))], ['c.mp4', new Response(new Uint8Array(gif))],
        ['a.mp4', new Response(new Uint8Array(movies[0].subarray(0, 10)))],
        ['a.mp4', new Response(new Uint8Array([0, 1, 2, 3]), { headers: { 'content-type': 'video/mp4' } })],
      ] as const) {
        await assert.rejects(save(), failure.status === 502 ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
        await verify(movies);
      }
      failure = undefined;
      await save();
      await verify(batch);
    });
  }

  test(engine + ' selects only a movie with its own frame inputs and honors a GIF destination', async t => {
    const { graph, check, run, dir, image, lastImage } = await fixture(t, engine);
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const first = await readFile(image), last = await readFile(lastImage);
    function encode(end: Buffer, gif = false) {
      const format = gif ? ['-f', 'gif'] : ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4'];
      return execFileSync(ffmpeg!, ['-v', 'error', '-f', 'image2pipe', '-framerate', '2', '-c:v', 'png',
        '-i', 'pipe:0', ...format, 'pipe:1'], { input: Buffer.concat([first, end]) });
    }
    const gif = encode(last, true), stale = encode(first), correct = encode(last);
    let fail = false, includeStale = true, tempGif = false;
    const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: ((init.body as FormData).get('image') as File).name });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') return Response.json({ job: { outputs: {
        gif: { gifs: [{ filename: 'take.gif', type: tempGif ? 'temp' : 'output' }] },
        ...(includeStale ? { stale: { videos: [{ filename: 'a.mp4' }] } } : {}),
        good: { videos: [{ filename: 'b.mp4' }] },
      } } });
      assert.equal(pathname, '/view');
      const name = searchParams.get('filename');
      if (name === 'b.mp4' && fail) return new Response(null, { status: 502 });
      return new Response(new Uint8Array(name === 'take.gif' ? gif : name === 'a.mp4' ? stale : correct));
    });
    graph({ gif: animation('pair'), stale: movie('first'), good: movie('pair') });
    await check();
    const saved = await run();
    assert.deepEqual(await readFile(join(dir, 'take.mp4')), correct);
    assert.deepEqual(saved.outputs.map(o => o.savedPath), [join(dir, 'take.mp4'), join(dir, 'take-2.gif')]);
    assert.deepEqual(await readFile(join(dir, 'take-2.gif')), gif);
    fail = true;
    await writeFile(join(dir, 'take.mp4'), 'previous');
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.equal(await readFile(join(dir, 'take.mp4'), 'utf8'), 'previous');
    fail = false;
    includeStale = false;
    graph({ gif: animation('pair'), good: movie('pair') });
    await check();
    const animationResult = await run('take.gif');
    assert.deepEqual(animationResult.outputs.map(o => o.savedPath), [join(dir, 'take.gif'), join(dir, 'take-2.mp4')]);
    assert.deepEqual(await readFile(join(dir, 'take.gif')), gif);
    assert.deepEqual(await readFile(join(dir, 'take-2.mp4')), correct);
    graph({ gif: animation('first'), good: movie('pair') });
    const before = request.mock.callCount();
    await assert.rejects(run('take.gif'), /LAST_FRAME/);
    assert.equal(request.mock.callCount(), before);
    graph({ gif: animation('pair'), good: movie('first') });
    const gifOnly = await run('take.gif');
    assert.deepEqual(gifOnly.outputs.map(o => o.savedPath), [join(dir, 'take.gif')]);
    assert.deepEqual(await readFile(join(dir, 'take.gif')), gif);
    tempGif = true;
    includeStale = true;
    graph({ gif: { class_type: 'VHS_VideoCombine', inputs: { images: ['pair', 0], format: 'image/gif', save_output: false } },
      good: movie('pair'), stale: movie('pair') });
    await writeFile(join(dir, 'take.gif'), 'previous');
    await run('take.gif');
    assert.deepEqual(await readFile(join(dir, 'take.gif')), gif);
  });

  test(engine + ' keeps a checked generic movie ahead of saved GIFs in either history order', async t => {
    const { graph, check, run, dir } = await fixture(t, engine);
    const save = { class_type: 'CustomSaver', inputs: { images: ['pair', 0] } };
    const target = join(dir, 'take.mp4');
    let extra: Buffer | undefined;
    let gifFirst = false, thumbnail = false, filename = 'preview.gif';
    let gifResponse = () => new Response(new Uint8Array(gif));
    const request = t.mock.method(globalThis, 'fetch', async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') {
        const gif = { gifs: [{ filename, format: filename === 'preview' ? 'image/gif' : undefined }] };
        const save = { images: [{ filename: 'result' }] };
        if (extra) save.images.push({ filename: 'still.png' });
        return Response.json({ job: { outputs: gifFirst ? { gif, save } : { save, gif } } });
      }
      assert.equal(pathname, '/view');
      if (extra && searchParams.get('filename') === 'still.png') return new Response(new Uint8Array(extra));
      if (searchParams.get('filename') === filename) {
        return gifResponse();
      }
      return new Response(new Uint8Array(thumbnail ? makeValidPng() : VALID_MP4_BUFFER));
    });
    for (gifFirst of [false, true]) for (filename of ['preview.gif', 'preview']) {
      graph({ save, gif: animation('pair') });
      await check();
      const result = await run();
      assert.deepEqual(result.outputs.map(o => o.savedPath), [target, join(dir, 'take-2.gif')]);
      assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
      assert.deepEqual(await readFile(join(dir, 'take-2.gif')), gif);
      await run('take.gif');
      assert.deepEqual(await readFile(join(dir, 'take.gif')), gif);
      assert.deepEqual(await readFile(join(dir, 'take-2.mp4')), VALID_MP4_BUFFER);
      for (gifResponse of [
        () => new Response(null, { status: 502 }),
        () => new Response(null),
        () => new Response(new Uint8Array(makeValidPng())),
        () => new Response(new Uint8Array(gif.subarray(0, -1))),
        () => new Response(new Uint8Array([0, 1, 2, 3]), { headers: { 'content-type': 'video/mp4' } }),
      ]) {
        await writeFile(target, 'previous');
        const movieOnly = await run();
        assert.deepEqual(movieOnly.outputs.map(o => o.savedPath), [target]);
        assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
        assert.deepEqual(await readFile(join(dir, 'take-2.gif')), gif);
        assert.deepEqual(await readFile(join(dir, 'take-2.mp4')), VALID_MP4_BUFFER);
        await assert.rejects(run('take.gif'), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readFile(join(dir, 'take.gif')), gif);
      }
      gifResponse = () => new Response(null, { status: 502 });
      extra = makeValidPng();
      assert.deepEqual((await run()).outputs.map(o => o.savedPath), [target]);
      assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
      extra = Buffer.alloc(0);
      await assert.rejects(run(), /HTTP 502/);
      extra = undefined;
      gifResponse = () => new Response(new Uint8Array(gif));
      graph({ save, gif: animation('first') });
      await check();
      await run();
      assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
      const before = request.mock.callCount();
      await assert.rejects(run('take.gif'), /LAST_FRAME/);
      assert.equal(request.mock.callCount(), before);
      thumbnail = true;
      await writeFile(target, 'previous');
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.equal(await readFile(target, 'utf8'), 'previous');
      thumbnail = false;
    }
  });

  test(engine + ' saves a checked GIF on canvas only after confirming a generic thumbnail', async t => {
    const { graph, run, dir, image, lastImage, service, providerId, model, mode } = await fixture(t, engine);
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const first = await readFile(image), last = await readFile(lastImage);
    const gif = execFileSync(ffmpeg, ['-v', 'error', '-f', 'image2pipe', '-framerate', '2', '-c:v', 'png',
      '-i', 'pipe:0', '-f', 'gif', 'pipe:1'], { input: Buffer.concat([first, last]) });
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'Frames' });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const start = await store.saveAssetBuffer(project.id, { buffer: first, filename: 'a.png', kind: 'image', role: 'first_frame' });
    const end = await store.saveAssetBuffer(project.id, { buffer: last, filename: 'b.png', kind: 'image', role: 'end_frame' });
    const data = { providerId, model, mode, prompt: 'Shot', inputAssets: [start, end] };
    const save = { class_type: 'CustomSaver', inputs: { images: ['pair', 0] } };
    let gifFirst = false, result = 'thumbnail';
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') {
        const animation = { gif: { gifs: [{ filename: 'take.gif' }] } };
        const other = result === 'missing' ? {} : { save: { images: [{ filename: 'result' }] } };
        return Response.json({ job: { outputs: gifFirst ? { ...animation, ...other } : { ...other, ...animation } } });
      }
      assert.equal(pathname, '/view');
      if (searchParams.get('filename') === 'take.gif') return new Response(new Uint8Array(gif));
      if (result === 'failed') return new Response(null, { status: 502 });
      return new Response(result === 'empty' ? null : new Uint8Array(result === 'movie' ? VALID_MP4_BUFFER : first));
    });
    graph({ gif: animation('pair'), save });
    for (gifFirst of [false, true]) {
      const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data });
      await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
      const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
      assert.equal(saved.data.status, 'completed');
      const assets = saved.data.outputAssets!;
      assert.equal(assets.length, 1);
      assert.match(assets[0].relativePath, /\.gif$/);
      const path = await store.resolveAssetAbsolutePath(project.id, assets[0].relativePath);
      assert.deepEqual(await readFile(path), gif);
      const rgb: Buffer = execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
      const size = 16 * 16 * 3;
      assert.equal(rgb.length, 2 * size);
      assert.ok(rgb[0] > 220 && rgb[2] < 35 && rgb[size] < 35 && rgb[size + 2] > 220);
    }
    const auto = () => service.generateVideo({ providerId, model, mode, image, lastImage, prompt: 'Shot' });
    await assert.rejects(run('take.mp4'), { code: 'LOCAL_OUTPUT_INVALID' });
    for (result of ['missing', 'empty', 'failed']) {
      await assert.rejects(auto(), { code: 'LOCAL_OUTPUT_INVALID' });
    }
    result = 'movie';
    assert.deepEqual((await auto()).outputs.map(file => file.mimeType), ['video/mp4', 'image/gif']);
    result = 'thumbnail';
    graph({ gif: animation('first'), save });
    await assert.rejects(auto(), { code: 'LOCAL_OUTPUT_INVALID' });
  });

  test(engine + ' keeps every saver for shared GIFs and thumbnails with one download per file', async t => {
    const { graph, service, providerId, model, mode, image, lastImage, run, dir } = await fixture(t, engine);
    const save = { class_type: 'CustomSaver', inputs: { images: ['pair', 0] } };
    const preview = { class_type: 'PreviewImage', inputs: { images: ['first', 0] } };
    const temporary = { class_type: 'VHS_VideoCombine', inputs: { images: ['pair', 0], format: 'image/gif', save_output: false } };
    const png = await readFile(image);
    const auto = () => service.generateVideo({ providerId, model, mode, image, lastImage, prompt: 'Shot' });
    let history: object, failure = '';
    const views: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: 'frame.png' });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') return Response.json({ job: { outputs: history } });
      assert.equal(pathname, '/view');
      const filename = searchParams.get('filename')!;
      views.push(filename);
      if (failure === filename) return new Response(null, { status: 502 });
      return new Response(new Uint8Array(filename === 'take.gif' ? gif : png));
    });
    for (const temp of [false, true]) for (const shared of [false, true]) for (const reverse of [false, true]) {
      graph({ gif: temp ? temporary : animation('pair'), preview, save, ...(shared ? { second: save } : {}) });
      const animationFile = { filename: 'take.gif', type: temp ? 'temp' : 'output' };
      const thumbnail = { images: [{ filename: 'still.png' }] };
      const entries = { preview: { images: [animationFile] }, save: thumbnail, gif: { gifs: [animationFile] },
        ...(shared ? { second: thumbnail } : {}) };
      history = reverse ? Object.fromEntries(Object.entries(entries).reverse()) : entries;
      failure = '';
      views.length = 0;
      const result = await auto();
      assert.deepEqual(result.outputs.map(file => file.mimeType), ['image/gif']);
      assert.deepEqual(views.sort(), ['still.png', 'take.gif']);
      for (failure of ['still.png', 'take.gif']) {
        views.length = 0;
        const savedGif = !temp && failure === 'still.png';
        await assert.rejects(auto(), savedGif ? { code: 'LOCAL_OUTPUT_INVALID' } : /HTTP 502/);
        assert.equal(views.filter(name => name === failure).length, 1);
        if (temp && failure === 'still.png') assert.deepEqual(views, ['still.png']);
      }
      if (shared) {
        // The shared file is confirmed, but the second saver also reported a broken file.
        failure = 'other.png';
        history = { ...entries, second: { images: [...thumbnail.images, { filename: failure }] } };
        await assert.rejects(auto(), temp ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
      }
    }
    failure = '';
    await writeFile(join(dir, 'take.mp4'), 'previous');
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.equal(await readFile(join(dir, 'take.mp4'), 'utf8'), 'previous');
  });

  test(engine + ' matches generic movies and thumbnails to their own inputs alongside previews', async t => {
    const { graph, check, run, dir } = await fixture(t, engine);
    const saver = (id: string) => ({ class_type: 'CustomSaver', inputs: { images: [id, 0] } });
    const webp = (id: string) => ({ class_type: 'SaveAnimatedWEBP', inputs: { images: [id, 0] } });
    const temp = (id: string) => ({ ...movie(id), inputs: { ...movie(id).inputs, save_output: false } });
    const target = join(dir, 'take.mp4');
    let thumbnail = false, temporary = false, failure = '';
    const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: ((init.body as FormData).get('image') as File).name });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') return Response.json({ job: { outputs: {
        preview: { images: [{ filename: 'preview', type: temporary ? 'temp' : 'output' }] },
        ...(failure === 'missing' ? {} : { save: { images: [{ filename: 'result' }] } }),
      } } });
      assert.equal(pathname, '/view');
      const preview = searchParams.get('filename') === 'preview';
      if (!preview && failure) return new Response(null, { status: failure === 'empty' ? 200 : 502 });
      const still = preview ? !temporary : thumbnail;
      return new Response(new Uint8Array(still ? makeValidPng() : VALID_MP4_BUFFER),
        { headers: { 'Content-Type': still ? 'image/png' : 'video/mp4' } });
    });
    for (const preview of [webp('pair'), webp('first'), temp('first')]) {
      temporary = preview.class_type === 'VHS_VideoCombine';
      graph({ save: saver('pair'), preview });
      await check();
      await writeFile(target, 'previous');
      const before = request.mock.callCount();
      graph({ save: saver('first'), preview });
      await assert.rejects(run(), /LAST_FRAME/);
      await assert.rejects(check(), /LAST_FRAME/);
      assert.equal(request.mock.callCount(), before);
      assert.equal(await readFile(target, 'utf8'), 'previous');
      graph({ save: saver('pair'), preview });
      await run();
      assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
    }
    thumbnail = true;
    graph({ save: saver('pair'), preview: movie('first') });
    await assert.rejects(check(), /LAST_FRAME/);
    await writeFile(target, 'previous');
    graph({ save: saver('pair'), preview: temp('first') });
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.equal(await readFile(target, 'utf8'), 'previous');
    graph({ save: saver('first'), preview: temp('pair') });
    await assert.rejects(check(), /LAST_FRAME/);
    graph({ save: saver('pair'), preview: temp('pair') });
    for (failure of ['missing', 'empty', '502']) {
      await assert.rejects(run(), failure === '502' ? /HTTP 502/ : { code: 'LOCAL_OUTPUT_INVALID' });
      assert.equal(await readFile(target, 'utf8'), 'previous');
    }
    failure = '';
    await run();
    assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
  });

  test(engine + ' never treats a known preview as a synthetic history ID', async t => {
    const { graph, check, run, dir } = await fixture(t, engine);
    const target = join(dir, 'take.mp4');
    const preview = { class_type: 'PreviewVideo', inputs: { images: ['first', 0] } };
    let includeMovie = false, duplicate = false, views = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/upload/image') return Response.json({ name: 'upload.png' });
      if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
      if (pathname === '/history/job') return Response.json({ job: { outputs: {
        preview: { videos: [{ filename: duplicate ? 'movie.mp4' : 'stale.mp4' }] },
        ...(duplicate || includeMovie ? { save: { videos: [{ filename: 'movie.mp4', type: duplicate ? 'output' : 'temp' }] } } : {}),
      } } });
      assert.equal(pathname, '/view');
      views++;
      const bytes = searchParams.get('filename') === 'movie.mp4' ? VALID_MP4_BUFFER : Buffer.concat([VALID_MP4_BUFFER, Buffer.alloc(8)]);
      return new Response(new Uint8Array(bytes));
    });
    graph({ preview, save: movie('pair') });
    await check();
    await writeFile(target, 'previous');
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.equal(await readFile(target, 'utf8'), 'previous');
    duplicate = true;
    await run();
    assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
    assert.equal(views, 1);
    duplicate = false;
    includeMovie = true;
    graph({ preview, save: { ...movie('pair'), inputs: { ...movie('pair').inputs, save_output: false } } });
    await check();
    await run();
    assert.deepEqual(await readFile(target), VALID_MP4_BUFFER);
  });

  test(engine + ' rejects bare filename arrays before upload', async t => {
    const { graph, check, run } = await fixture(t, engine);
    const request = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    for (const key of ['image_batch', 'frames', 'images', 'frame_list']) {
      graph({ save: { class_type: 'CustomMP4Saver', inputs: { [key]: ['{{FIRST_FRAME}}', '{{LAST_FRAME}}'] } } });
      await assert.rejects(check(), /FIRST_FRAME/);
      await assert.rejects(run(), /FIRST_FRAME/);
    }
    assert.equal(request.mock.callCount(), 0);
  });

  test(engine + ' checks compound links and literal frame lists on a custom exporter before upload', async t => {
    const { graph, check, run } = await fixture(t, engine);
    const prompts: unknown[] = [];
    const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      switch (new URL(url).pathname) {
        case '/upload/image': return Response.json({ name: ((init.body as FormData).get('image') as File).name });
        case '/prompt':
          prompts.push(JSON.parse(String(init.body)).prompt.save.inputs);
          return Response.json({ prompt_id: 'job' });
        case '/history/job': return Response.json({ job: { outputs: { save: { videos: [{ filename: 'clip.mp4' }] } } } });
        case '/view': return new Response(new Uint8Array(VALID_MP4_BUFFER));
        default: throw new Error('Unexpected route');
      }
    });
    for (const inputs of [
      { image_batch: ['pair', 0] },
      { first_frame_image: ['first', 0], last_frame_image: ['last', 0] },
      { frames: { __value__: ['{{FIRST_FRAME}}', '{{LAST_FRAME}}'] } },
      { first_frame_image: '{{FIRST_FRAME}}', last_frame_image: '{{LAST_FRAME}}' },
      { image_batch: { __value__: ['{{FIRST_FRAME}}', '{{LAST_FRAME}}'] } },
    ]) {
      const save = { class_type: 'CustomMP4Saver', inputs };
      const preview = { ...movie('first'), inputs: { ...movie('first').inputs, save_output: false } };
      graph({ save, preview });
      await check();
      const before = request.mock.callCount();
      graph({ save: JSON.parse(JSON.stringify(save).replace('{{LAST_FRAME}}', 'old.png')), preview,
        last: { class_type: 'LoadImage', inputs: { image: 'old.png' } }, other: animation('pair') });
      await assert.rejects(run(), /LAST_FRAME/);
      await assert.rejects(check(), /LAST_FRAME/);
      assert.equal(request.mock.callCount(), before);
      graph({ save, preview });
      await run();
      assert.deepEqual(prompts.pop(), JSON.parse(JSON.stringify(inputs)
        .replace('{{FIRST_FRAME}}', 'red.png').replace('{{LAST_FRAME}}', 'blue.png')));
    }
  });
}

test('separate movie branches cannot pool their frames and still savers do not outrank GIFs', async () => {
  const check = (nodes: object) => prepareComfyVideoWorkflow(JSON.stringify({ ...sources, ...nodes }), 0, undefined,
    { image: makeValidPng(), lastImage: makeValidPng(0, 0, 255) });
  await assert.rejects(check({ a: movie('first'), b: movie('last') }), /LAST_FRAME/);
  for (const class_type of ['SaveThumbnail', 'SaveJPG', 'CustomSaver']) {
    const format = class_type === 'CustomSaver' ? 'image/webp' : undefined;
    const still = (id: string) => ({ class_type, inputs: { images: [id, 0], format } });
    await check({ still: still('first'), gif: animation('pair') });
    await assert.rejects(check({ still: still('pair'), gif: animation('first') }), /LAST_FRAME/);
  }
});
