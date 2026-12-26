import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { convertRemakePortrait } from '../server/media/ffmpeg.ts';
import { makeValidPng, pngChunk } from './fixtures/media.ts';

// Rebuild the outer CRC after each edit. The container, including IEND, stays intact.
function portrait(damage: string, padding: number) {
  const width = 153, height = 93;
  const png = makeValidPng(19, 131, 87, width, height);
  const row = Buffer.concat([Buffer.of(0), Buffer.alloc(width * 3, Buffer.of(19, 131, 87))]);
  const pixels = Buffer.alloc(row.length * height, row);
  let payload = deflateSync(pixels, { level: 0 });
  if (damage === 'removed') payload = Buffer.concat([payload.subarray(0, 24000), payload.subarray(27000)]);
  if (damage === 'zeroed') payload.fill(0, 24000, 27000);
  if (damage === 'short') payload = deflateSync(pixels.subarray(row.length));
  return Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', payload.subarray(0, 11321)),
    pngChunk('IDAT', payload.subarray(11321)), png.subarray(-12), Buffer.alloc(padding)]);
}

for (const padding of [0, 70_000]) {
  for (const damage of ['removed', 'zeroed', 'short', 'intact']) {
    test('PNG portrait with ' + damage + ' image data and ' + padding + ' trailing bytes', async t => {
      const dir = await mkdtemp(join(tmpdir(), 'portrait-idat-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const file = join(dir, 'face.png'), output = join(dir, 'portrait.png');
      const source = portrait(damage, padding);
      await writeFile(file, source);
      if (damage === 'intact') {
        await convertRemakePortrait(file, output);
        const decoded = PNG.sync.read(await readFile(output));
        assert.deepEqual([decoded.width, decoded.height], [153, 93]);
        assert.ok(decoded.data.equals(PNG.sync.read(source.subarray(0, source.length - padding)).data));
      } else {
        await assert.rejects(convertRemakePortrait(file, output));
        assert.equal(existsSync(output), false);
        const previous = makeValidPng(11, 12, 13);
        await writeFile(output, previous);
        await assert.rejects(convertRemakePortrait(file, output));
        assert.ok((await readFile(output)).equals(previous));
      }
      assert.ok((await readFile(file)).equals(source));
      assert.deepEqual((await readdir(dir)).sort(), ['face.png', 'portrait.png']);
    });
  }
}
