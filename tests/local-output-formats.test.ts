import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectComfyOutputs } from '../server/providers/comfy-output.ts';
import { readLocalImageOutputs } from '../server/providers/local-image-output.ts';
import { gif, webp } from './fixtures/local-output.ts';
import { makeValidJpeg, VALID_PNG_BUFFER } from './fixtures/media.ts';

const hex = (bytes: string) => Buffer.from(bytes, 'hex');
const svg = '<?xml version="1.0"?><!-- preview --><!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>';
const utf16 = Buffer.from('\ufeff' + svg, 'utf16le');
type File = [string, string, Buffer];

function collect(files: File[], image: boolean) {
  return collectComfyOutputs(files.map(([filename]) => ({ filename })), image, undefined, async ({ filename }) => {
    const [, header, buffer] = files.find(([name]) => name === filename)!;
    return { header, buffer, sourceUrl: filename };
  });
}

test('opaque placeholders are not local images even in a base64 field', async () => {
  for (const b64_json of ['AQID', Buffer.from('fixture\0').toString('base64')]) {
    await assert.rejects(readLocalImageOutputs(Response.json({ data: [{ b64_json }] }),
      async () => assert.fail('unexpected download')), { code: 'LOCAL_OUTPUT_INVALID' });
  }
});

test('local image workflows retain raster formats and SVG in each byte order', async () => {
  const files: File[] = [
    ['frame.png', 'image/png', VALID_PNG_BUFFER],
    ['frame.jpg', 'image/jpeg', makeValidJpeg()],
    ['frame.gif', 'image/gif', gif],
    ['frame.webp', 'image/webp', webp],
    ['frame.avif', 'image/avif', hex('000000186674797061766966')],
    ['frame.heic', 'image/heic', hex('000000186674797068656963')],
    ['frame.heif', 'image/heif', hex('00000018667479706d696631')],
    ['frame.bmp', 'image/bmp', hex('424d36300000000000003600000028000000')],
    ['little.tiff', 'image/tiff', hex('49492a0008000000')],
    ['big.tiff', 'image/tiff', hex('4d4d002a00000008')],
    ['plain.svg', 'image/svg+xml', Buffer.from(svg)],
    ['commented.svg', 'image/svg+xml', Buffer.from('<!--' + 'x'.repeat(9000) + '--><svg/>')],
    ['little.svg', 'image/svg+xml', utf16],
    ['big.svg', 'image/svg+xml', Buffer.from(utf16).swap16()],
  ];
  const direct = await readLocalImageOutputs(Response.json({
    data: files.map(([, , bytes]) => ({ b64_json: bytes.toString('base64') })),
  }), async () => assert.fail('unexpected download'));
  for (const outputs of [direct, await collect(files, true)]) {
    assert.deepEqual(outputs.map(o => o.buffer), files.map(([, , bytes]) => bytes));
  }
});

test('an unlabelled binary sidecar does not discard the frames beside it', async () => {
  const latent = Buffer.concat([Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('{"latent_tensor":{}}')]);
  const outputs = await collect([['frame.png', 'image/png', VALID_PNG_BUFFER], ['ComfyUI_00001_.latent', 'application/octet-stream', latent]], true);
  assert.deepEqual(outputs.map(o => o.buffer), [VALID_PNG_BUFFER]);
});

test('an image in the middle of a batch keeps its place without an image label', async () => {
  const avif = hex('000000186674797061766966');
  for (const [name, header, bytes] of [
    ['frame.avif', 'application/octet-stream', avif], ['frame', '', avif], ['frame.svg', 'text/plain', Buffer.from(svg)],
  ] as File[]) {
    const files: File[] = [['first.png', 'image/png', VALID_PNG_BUFFER], [name, header, bytes], ['last.jpg', 'image/jpeg', makeValidJpeg()]];
    const outputs = await collect(files, true);
    assert.deepEqual(outputs.map(o => o.buffer), files.map(([, , file]) => file));
    assert.equal(outputs[1].mimeType, bytes === avif ? 'image/avif' : 'image/svg+xml');
  }
});
