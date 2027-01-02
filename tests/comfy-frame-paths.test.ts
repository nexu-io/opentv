import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { prepareComfyVideoWorkflow } from '../server/providers/comfy-workflow.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' validates concatenated frame paths at the loader and preserves the submitted links', async t => {
    isolateLocalWorkflows(t);
    const dir = await mkdtemp(join(tmpdir(), 'frame-path-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'input', 'frames'), { recursive: true });
    const image = makeValidPng(1, 2, 3), lastImage = makeValidPng(4, 5, 6);
    const opts = { notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va',
      prompt: 'shot', mode: 'first-last-frame' as const, image, lastImage };
    const spec = (a: unknown, b: unknown, delimiter: unknown, loader = 'VHS_LoadImagePath') => JSON.stringify({
      start: { class_type: 'VHS_LoadImagePath', inputs: { image: 'input/{{FIRST_FRAME}}' } },
      end: { class_type: loader, inputs: { image: ['path', 0] } },
      path: { class_type: 'StringConcatenate', inputs: { string_a: a, string_b: b, delimiter } },
      dir: { class_type: 'PrimitiveString', inputs: { value: 'input/' } },
      slash: { class_type: 'PrimitiveStringMultiline', inputs: { value: '/' } },
    });
    const trimmed = (string: unknown, mode: unknown, loader?: string, output = 0) => JSON.stringify({
      ...JSON.parse(spec(['trim', output], '{{LAST_FRAME}}', '', loader)),
      trim: { class_type: 'StringTrim', inputs: { string, mode } },
      frames: { class_type: 'FramePair', inputs: { first: ['start', 0], last: ['end', 0] } },
      save: { class_type: 'VHS_VideoCombine', inputs: { images: ['frames', 0] } },
      pasted: { class_type: 'PrimitiveStringMultiline', inputs: { value: ' input/ ' } },
      mode: { class_type: 'PrimitiveString', inputs: { value: 'Both' } },
    });
    const check = (graph: string) => prepareComfyVideoWorkflow(graph, 0, undefined, { image, lastImage });
    const run = (graph: string) => generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph });
    let uploads = 0, prompts = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      switch (new URL(url).pathname) {
        case '/upload/image': {
          const name = 'shot ' + ++uploads + '.png';
          const png = (init.body as FormData).get('image') as File;
          await writeFile(join(dir, 'input', 'frames', name), Buffer.from(await png.arrayBuffer()));
          return Response.json({ name, subfolder: 'frames' });
        }
        case '/prompt': {
          const graph = JSON.parse(String(init.body)).prompt;
          assert.deepEqual(graph.end.inputs.image, ['path', 0]);
          const { string_a, string_b, delimiter } = graph.path.inputs;
          const value = (v: string | [string, number]) => typeof v === 'string' ? v : graph[v[0]].inputs.value;
          let prefix = value(string_a);
          if (graph.trim) {
            assert.deepEqual(graph.save.inputs.images, ['frames', 0]);
            assert.deepEqual(graph.frames.inputs.last, ['end', 0]);
            assert.deepEqual(string_a, ['trim', 0]);
            const { string, mode } = graph.trim.inputs;
            const text = value(string);
            const side = value(mode);
            prefix = side === 'Left' ? text.trimStart() : side === 'Right' ? text.trimEnd() : text.trim();
          }
          const end = prefix + value(delimiter) + value(string_b);
          assert.deepEqual(await readFile(join(dir, graph.start.inputs.image)), image);
          assert.deepEqual(await readFile(join(dir, end)), lastImage);
          prompts++;
          return Response.json({ prompt_id: 'job' });
        }
        case '/history/job': return Response.json({ job: { outputs: { result: { videos: [{ filename: 'clip.mp4' }] } } } });
        case '/view': return new Response(new Uint8Array(VALID_MP4_BUFFER));
        default: throw new Error('Unexpected route');
      }
    });
    const last = '{{LAST_FRAME}}';
    for (const graph of [
      trimmed(['trim', 0], 'Both'), trimmed('input/', ['trim', 0]), trimmed('input/', ['missing', 0]),
      trimmed('input/', 'Both', undefined, 1), trimmed(' input/ ', 'Both', 'LoadImage'),
      trimmed(' input/../ ', 'Both'), trimmed('input/ ', 'Left'), trimmed(' input/ ', 'Unknown'),
      spec(['path', 0], last, ''), spec('input/', last, ['missing', 0]), spec(['dir', 1], last, ''),
      spec('input/', last, '', 'LoadImage'), spec('input/../', last, ''), spec('input/{{LAST', '_FRAME}}', ''),
    ]) {
      await assert.rejects(check(graph), /LAST_FRAME/);
      await assert.rejects(run(graph), /LAST_FRAME/);
    }
    assert.equal(fetch.mock.callCount(), 0);
    // Python strips the record separator but preserves a byte order mark.
    await check(trimmed('input/\x1e', 'Right'));
    await assert.rejects(check(trimmed('input/\ufeff', 'Right')), /LAST_FRAME/);
    const valid = [
      spec('input/', last, ''), spec(['dir', 0], last, ''), spec('input', last, ['slash', 0]),
      trimmed(' input/ ', 'Both'), trimmed(['pasted', 0], ['mode', 0]),
      trimmed('\tinput/', 'Left'), trimmed('input/\n', 'Right'),
    ];
    for (const graph of valid) {
      await check(graph);
      await run(graph);
    }
    assert.equal(uploads, valid.length * 2);
    assert.equal(prompts, valid.length);
  });

  test(engine + ' requires connected frame loaders when the video output is known', async t => {
    isolateLocalWorkflows(t);
    const image = makeValidPng(1, 2, 3), lastImage = makeValidPng(4, 5, 6);
    const opts = { notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va',
      prompt: 'shot', mode: 'first-last-frame' as const, image, lastImage };
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    for (const [output, field] of [['SaveVideo', 'video'], ['SaveVideo', 'images'], ['VHS_VideoCombine', 'images'],
      ['SaveWEBM', 'images'], ['SaveAnimatedWEBP', 'images']]) {
      const graph = (end: string, sink = output) => JSON.stringify({
        first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
        last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
        stale: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
        preview: { class_type: 'PreviewImage', inputs: { images: ['last', 0] } },
        frames: { class_type: 'FramePair', inputs: { first: ['first', 0], last: [end, 0] } },
        save: { class_type: sink, inputs: { [field]: ['frames', 0], filename_prefix: ['last', 0] } },
      });
      const check = (spec: string) => prepareComfyVideoWorkflow(spec, 0, undefined, { image, lastImage });
      await assert.rejects(check(graph('stale')), /LAST_FRAME/);
      await assert.rejects(generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph('stale') }), /LAST_FRAME/);
      await check(graph('last'));
      await check(graph('last', 'CustomMovieOutput'));
      await assert.rejects(check(graph('frames')), /LAST_FRAME/);
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  test(engine + ' does not count a frame used only to set the size of an older image', async t => {
    isolateLocalWorkflows(t);
    const image = makeValidPng(255, 0, 0), lastImage = makeValidPng(0, 0, 255);
    const opts = { notes: 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'shot',
      mode: 'first-last-frame', image, lastImage };
    const graph = (source: string) => JSON.stringify({
      start: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
      end: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
      old: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
      size: { class_type: 'GetImageSize', inputs: { image: ['end', 0] } },
      scale: { class_type: 'ImageScale', inputs: { image: [source, 0], width: ['size', 0], height: ['size', 1],
        upscale_method: 'bilinear', crop: 'disabled' } },
      pair: { class_type: 'ImageBatch', inputs: { image1: ['start', 0], image2: ['scale', 0] } },
      save: { class_type: 'SaveWEBM', inputs: { images: ['pair', 0], codec: 'vp9', fps: 2, crf: 20, filename_prefix: 'shot' } },
    });
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    await assert.rejects(prepareComfyVideoWorkflow(graph('old'), 0, undefined, opts), /LAST_FRAME/);
    await assert.rejects(generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph('old') }), /LAST_FRAME/);
    assert.equal(fetch.mock.callCount(), 0);
    await prepareComfyVideoWorkflow(graph('end'), 0, undefined, opts);
  });

  test(engine + ' counts only the active branch of a known ComfyUI frame switch', async t => {
    isolateLocalWorkflows(t);
    const opts = { notes: 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'shot',
      mode: 'first-last-frame', image: makeValidPng(255, 0, 0), lastImage: makeValidPng(0, 0, 255) };
    const graph = (control: unknown, onTrue = 'end', onFalse = 'old', value: unknown = false) => JSON.stringify({
      start: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
      end: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
      old: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
      flag: { class_type: 'PrimitiveBoolean', inputs: { value } },
      pick: { class_type: 'ComfySwitchNode', inputs: { switch: control, on_true: [onTrue, 0], on_false: [onFalse, 0] } },
      pair: { class_type: 'ImageBatch', inputs: { image1: ['start', 0], image2: ['pick', 0] } },
      save: { class_type: 'SaveWEBM', inputs: { images: ['pair', 0] } },
    });
    const check = (spec: string) => prepareComfyVideoWorkflow(spec, 0, undefined, opts);
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    for (const spec of [graph(false), graph(['flag', 0]), graph({ __value__: false }), graph(true, 'old', 'end')]) {
      await assert.rejects(check(spec), /LAST_FRAME/);
      await assert.rejects(generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: spec }), /LAST_FRAME/);
    }
    assert.equal(fetch.mock.callCount(), 0);
    await check(graph(true));
    await check(graph(false, 'old', 'end'));
    await check(graph(['flag', 0], 'end', 'old', true));
    await check(graph(['flag', 0], 'end', 'old', ['flag', 0]));
  });

  test(engine + ' keeps both selected frames in the primary movie alongside a first-frame preview', async t => {
    const env = isolateLocalWorkflows(t);
    const dir = await mkdtemp(join(tmpdir(), 'frame-webm-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const image = join(dir, 'red.png'), lastImage = join(dir, 'blue.png');
    await writeFile(image, makeValidPng(255, 0, 0, 16, 16));
    await writeFile(lastImage, makeValidPng(0, 0, 255, 16, 16));
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3', model = 'local/minimax-h3-fl2va', mode = 'first-last-frame';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188' });
    const adapter = createWorkflowProviderAdapter(service);
    const check = () => adapter.validateMediaBindings([{
      id: 'shot', type: 'video', position: { x: 0, y: 0 },
      data: { label: 'Shot', nodeType: 'video', status: 'idle', model, mode, providerId },
    }], undefined, new Map([['shot', { mode, videoInputs: { image, lastImage, referenceImages: [] } }]]), true);
    const sources = {
      start: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
      end: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
      pair: { class_type: 'ImageBatch', inputs: { image1: ['start', 0], image2: ['end', 0] } },
      flag: { class_type: 'PrimitiveBoolean', inputs: { value: false } },
    };
    const webm = { class_type: 'SaveWEBM', inputs: { images: ['pair', 0], codec: 'vp9', fps: 2, crf: 20, filename_prefix: 'shot' } };
    const mp4 = (save_output: unknown) => ({
      class_type: 'VHS_VideoCombine', inputs: { images: ['pair', 0], format: 'video/h264-mp4', save_output },
    });
    const uploads = new Map<string, Buffer>();
    const custom = { class_type: 'CustomMP4Saver', inputs: { images: ['pair', 0] } };
    const gif = execFileSync(ffmpeg, ['-v', 'error', '-i', image, '-f', 'gif', 'pipe:1']);
    let movie: Buffer, expected: typeof webm | ReturnType<typeof mp4> | typeof custom, preview: string;
    const filename = () => expected === webm ? 'shot.webm' : 'shot.mp4';
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      switch (new URL(url).pathname) {
        case '/upload/image': {
          const name = 'upload-' + uploads.size + '.png';
          const png = (init.body as FormData).get('image') as File;
          uploads.set(name, Buffer.from(await png.arrayBuffer()));
          return Response.json({ name });
        }
        case '/prompt': {
          // Encode only the uploaded bytes reachable from the submitted movie.
          const graph = JSON.parse(String(init.body)).prompt;
          assert.deepEqual(graph.movie, expected);
          assert.deepEqual(graph.flag, sources.flag);
          assert.deepEqual(graph.preview.inputs.images, ['start', 0]);
          const pair = graph[graph.movie.inputs.images[0]].inputs;
          const frames = [pair.image1, pair.image2].map(([id]) => uploads.get(graph[id].inputs.image)!);
          const format = expected !== webm ? ['-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']
            : ['-c:v', 'libvpx-vp9', '-f', 'webm'];
          movie = execFileSync(ffmpeg, ['-v', 'error', '-f', 'image2pipe', '-framerate', '2', '-c:v', 'png',
            '-i', 'pipe:0', '-pix_fmt', 'yuv420p', ...format, 'pipe:1'], { input: Buffer.concat(frames) });
          return Response.json({ prompt_id: 'job' });
        }
        case '/history/job': return Response.json({ job: { outputs: {
          preview: { images: [{ filename: 'first.' + preview, type: preview === 'mp4' ? 'temp' : 'output' }] },
          movie: 'save_output' in expected.inputs
            ? { gifs: [{ filename: filename(), type: expected.inputs.save_output === true ? 'output' : 'temp' }] }
            : { images: [{ filename: filename() }] },
        } } });
        case '/view': {
          if (new URL(url).searchParams.get('filename') === 'first.' + preview) {
            assert.notEqual(preview, 'mp4', 'do not fetch a temporary preview after saving the movie');
            const bytes = preview === 'gif' ? gif : preview === 'png' ? await readFile(image)
              : Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
            return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/' + preview } });
          }
          return new Response(new Uint8Array(movie), { headers: { 'Content-Type': expected === webm ? 'video/webm' : 'video/mp4' } });
        }
        default: throw new Error('Unexpected route');
      }
    });
    for (const [output, extension] of [
      [custom, 'webp'], [custom, 'png'], [custom, 'mp4'], [custom, 'gif'], [mp4(true), 'gif'],
      [webm, 'webp'], [mp4(false), 'webp'], [mp4(false), 'png'], [mp4(['flag', 0]), 'png'], [mp4({ __value__: false }), 'webp'],
    ] as const) {
      expected = output;
      preview = extension;
      const saveToPath = join(dir, extension + '-' + filename());
      env.OPENTV_LOCAL_H3_WORKFLOW = JSON.stringify({
        ...sources, movie: output,
        preview: extension === 'mp4'
          ? { class_type: 'VHS_VideoCombine', inputs: { images: ['start', 0], format: 'video/h264-mp4', save_output: false } }
          : { class_type: 'SaveAnimated' + extension.toUpperCase(), inputs: { images: ['start', 0] } },
      });
      uploads.clear();
      await writeFile(saveToPath, 'previous take');
      await check();
      const result = await service.generateVideo({ providerId, requiredProviderId: providerId, model, mode,
        prompt: 'shot', image, lastImage, saveToPath });
      assert.equal(uploads.size, 2);
      if (extension === 'gif') {
        assert.deepEqual(result.outputs.map(item => item.mimeType), ['video/mp4', 'image/gif']);
        assert.deepEqual(await readFile(result.outputs[1].savedPath!), gif);
      }
      const frames: Buffer = execFileSync(ffmpeg, ['-v', 'error', '-i', saveToPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
      const size = 16 * 16 * 3;
      assert.equal(frames.length, 2 * size);
      assert.ok(frames[0] > 240 && frames[2] < 15, 'red first frame');
      assert.ok(frames[size] < 15 && frames[size + 2] > 240, 'blue last frame');
    }
  });

  test(engine + ' rejects a stale movie even if the new last frame reaches a preview', async t => {
    isolateLocalWorkflows(t);
    const image = makeValidPng(), lastImage = makeValidPng(0, 0, 255);
    const opts = { notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va',
      prompt: 'shot', mode: 'first-last-frame' as const, image, lastImage };
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upload'); });
    for (const save of [
      { class_type: 'SaveWEBM', inputs: { images: ['frames', 0] } },
      { class_type: 'CustomMP4Saver', inputs: { images: ['frames', 0], filename_prefix: ['last', 0] } },
      { class_type: 'CustomMovieOutput', inputs: { video: ['movie', 0] } },
      { class_type: 'StudioWriter', inputs: { input_frames: ['frames', 0] } },
      { class_type: 'SaveVideo', inputs: { video: ['movie', 0] } },
      { class_type: 'VHS_VideoCombine', inputs: { images: ['frames', 0], save_output: true } },
    ]) {
      for (const preview of [
        { class_type: 'SaveAnimatedWEBP', inputs: { images: ['selected', 0] } },
        ...[false, { __value__: false }, ['flag', 0]].map(save_output => ({
          class_type: 'VHS_VideoCombine', inputs: { images: ['selected', 0], save_output, format: 'video/h264-mp4' },
        })),
        { class_type: 'VHS_VideoCombine', inputs: { images: ['selected', 0], format: 'image/gif' } },
      ]) {
        const sources = {
          flag: { class_type: 'PrimitiveBoolean', inputs: { value: false } },
          first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
          last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
          stale: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
          selected: { class_type: 'ImageBatch', inputs: { image1: ['first', 0], image2: ['last', 0] } },
          frames: { class_type: 'ImageBatch', inputs: { image1: ['first', 0], image2: ['stale', 0] } },
          movie: { class_type: 'CreateVideo', inputs: { images: ['frames', 0] } },
        };
        const graph = JSON.stringify({ ...sources, save, preview,
          still: { class_type: 'SaveImage', inputs: { images: ['selected', 0] } },
          thumbnail: { class_type: 'CustomSaver', inputs: { images: ['selected', 0], format: 'image/webp' } },
        });
        // The same preview is usable when it is the only output.
        await prepareComfyVideoWorkflow(JSON.stringify({ ...sources, preview }), 0, undefined, { image, lastImage });
        await assert.rejects(prepareComfyVideoWorkflow(graph, 0, undefined, { image, lastImage }), /LAST_FRAME/);
        await assert.rejects(generateLocalVideo(opts, { OPENTV_LOCAL_H3_WORKFLOW: graph }), /LAST_FRAME/);
      }
    }
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test('saved GIFs precede temporary movies and only known false switches mark a preview', async () => {
  const frame = (image: string) => ({ class_type: 'LoadImage', inputs: { image } });
  const check = (save_output: unknown, format = 'video/h264-mp4', gif = 'SaveAnimatedGIF') =>
    prepareComfyVideoWorkflow(JSON.stringify({
      first: frame('{{FIRST_FRAME}}'), last: frame('{{LAST_FRAME}}'),
      pair: { class_type: 'ImageBatch', inputs: { image1: ['first', 0], image2: ['last', 0] } },
      flag: { class_type: 'PrimitiveBoolean', inputs: { value: false } },
      cycle: { class_type: 'PrimitiveBoolean', inputs: { value: ['cycle', 0] } },
      enabled: { class_type: 'PrimitiveBoolean', inputs: { value: true } },
      disabled: { class_type: 'ComfySwitchNode', inputs: { switch: ['enabled', 0], on_true: ['flag', 0], on_false: true } },
      nested: { class_type: 'ComfySwitchNode', inputs: { switch: ['disabled', 0], on_true: true, on_false: ['disabled', 0] } },
      loop: { class_type: 'ComfySwitchNode', inputs: { switch: ['loop', 0], on_true: false, on_false: true } },
      saved: { class_type: gif, inputs: { images: ['first', 0], format: 'image/gif' } },
      other: { class_type: 'VHS_VideoCombine', inputs: { images: ['pair', 0], format, save_output } },
    }), 0, undefined, { image: makeValidPng(), lastImage: makeValidPng(0, 0, 255) });
  await assert.rejects(check(['flag', 0]), /LAST_FRAME/);
  await assert.rejects(check(['nested', 0]), /LAST_FRAME/);
  await check(['loop', 0]);
  await check(['disabled', 1]);
  await assert.rejects(check(false, 'video/h264-mp4', 'VHS_VideoCombine'), /LAST_FRAME/);
  await assert.rejects(check(true, 'image/webp'), /LAST_FRAME/);
  for (const setting of [true, { __value__: true }, ['enabled', 0], ['flag', 1], ['unknown', 0], ['cycle', 0]]) {
    await check(setting);
  }
});

test('a custom exporter cannot supply a missing frame to a built-in saved movie', async () => {
  const spec = JSON.stringify({
    first: { class_type: 'LoadImage', inputs: { image: '{{FIRST_FRAME}}' } },
    last: { class_type: 'LoadImage', inputs: { image: '{{LAST_FRAME}}' } },
    save: { class_type: 'SaveWEBM', inputs: { images: ['first', 0] } },
    extra: { class_type: 'CustomMP4Saver', inputs: { frames: ['last', 0] } },
  });
  await assert.rejects(prepareComfyVideoWorkflow(spec, 0, undefined, {
    image: makeValidPng(), lastImage: makeValidPng(0, 0, 255),
  }), /LAST_FRAME/);
});
