import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { OPENTV_MCP_TOOL_MAP } from '../server/mcp/tools.ts';
import {
  probeImageBufferDimensions,
  probeImageFileDimensions,
} from '../server/media/image-dimensions.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import {
  getMediaNodeDimensions,
  getNodeWidthForAspect,
  resolveMediaStageLayout,
} from '../shared/media-node-layout.ts';

function makePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

function makeJpegHeader(
  width: number,
  height: number,
  opts?: { progressive?: boolean; exifOrientation?: number; littleEndianExif?: boolean; paddingBytes?: number },
): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (opts?.exifOrientation !== undefined) {
    const le = opts.littleEndianExif === true;
    const tiff = Buffer.alloc(26);
    tiff.write(le ? 'II' : 'MM', 0, 'ascii');
    if (le) {
      tiff.writeUInt16LE(42, 2);
      tiff.writeUInt32LE(8, 4);
      tiff.writeUInt16LE(1, 8);
      tiff.writeUInt16LE(0x0112, 10);
      tiff.writeUInt16LE(3, 12);
      tiff.writeUInt32LE(1, 14);
      tiff.writeUInt16LE(opts.exifOrientation, 18);
      tiff.writeUInt32LE(0, 22);
    } else {
      tiff.writeUInt16BE(42, 2);
      tiff.writeUInt32BE(8, 4);
      tiff.writeUInt16BE(1, 8);
      tiff.writeUInt16BE(0x0112, 10);
      tiff.writeUInt16BE(3, 12);
      tiff.writeUInt32BE(1, 14);
      tiff.writeUInt16BE(opts.exifOrientation, 18);
      tiff.writeUInt32BE(0, 22);
    }
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
    const header = Buffer.alloc(4);
    header[0] = 0xff;
    header[1] = 0xe1;
    header.writeUInt16BE(payload.length + 2, 2);
    parts.push(header, payload);
  }
  if (opts?.paddingBytes && opts.paddingBytes > 0) {
    let remaining = opts.paddingBytes;
    while (remaining > 0) {
      const chunkLen = Math.min(remaining, 32000);
      const header = Buffer.alloc(4);
      header[0] = 0xff;
      header[1] = 0xe2;
      header.writeUInt16BE(chunkLen + 2, 2);
      parts.push(header, Buffer.alloc(chunkLen));
      remaining -= chunkLen;
    }
  }
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = opts?.progressive ? 0xc2 : 0xc0;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function makeWebpLossy(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width, 26);
  buf.writeUInt16LE(height, 28);
  return buf;
}

function makeWebpLossless(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(17, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeWebpExtended(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeGifHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeBmpHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(26);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(-height, 22);
  return buf;
}

async function setupArkHarness(context: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-7194-take-preview-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'config.json');
  const service = new ProviderService(configPath);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({
    id: 'volcengine-ark',
    baseUrl: 'https://mock.example/api/v3/',
    apiKey: 'mock-key',
  });

  context.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url.endsWith('/models')) {
      return Response.json({ data: [{ id: 'doubao-seedream-5-0-flash-260915' }] });
    }
    assert.ok(url.endsWith('/images/generations'));
    const body = JSON.parse(String(options?.body ?? '{}')) as { size?: string };
    const [wRaw, hRaw] = String(body.size ?? '1024x1024').split('x');
    const width = Number(wRaw) || 1024;
    const height = Number(hRaw) || 1024;
    const jpg = makeJpegHeader(width, height);
    return Response.json({ data: [{ b64_json: jpg.toString('base64') }] });
  });

  const projectsDir = path.join(root, 'projects');
  const store = new ProjectStore(projectsDir);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  return { root, projectsDir, configPath, service, store, executor };
}

test('probeImageBufferDimensions and probeImageFileDimensions parse PNG, JPEG (including EXIF & >64KB APP), WebP, GIF, BMP', async (context) => {
  assert.deepEqual(probeImageBufferDimensions(makePngHeader(1584, 2816)), { width: 1584, height: 2816 });
  assert.deepEqual(probeImageBufferDimensions(makeJpegHeader(2816, 1584)), { width: 2816, height: 1584 });
  assert.deepEqual(probeImageBufferDimensions(makeJpegHeader(1280, 720, { progressive: true })), {
    width: 1280,
    height: 720,
  });
  // EXIF orientation 6 (rotate 90 CW) swaps coded landscape dimensions into displayed portrait dimensions
  assert.deepEqual(probeImageBufferDimensions(makeJpegHeader(2816, 1584, { exifOrientation: 6 })), {
    width: 1584,
    height: 2816,
  });
  // Little-endian ("II") EXIF: orientation 8 swaps, orientation 1 preserves coded orientation
  assert.deepEqual(
    probeImageBufferDimensions(makeJpegHeader(2816, 1584, { exifOrientation: 8, littleEndianExif: true })),
    { width: 1584, height: 2816 },
  );
  assert.deepEqual(
    probeImageBufferDimensions(makeJpegHeader(2816, 1584, { exifOrientation: 1, littleEndianExif: true })),
    { width: 2816, height: 1584 },
  );
  assert.deepEqual(probeImageBufferDimensions(makeWebpLossy(1584, 2816)), { width: 1584, height: 2816 });
  assert.deepEqual(probeImageBufferDimensions(makeWebpLossless(2496, 1664)), { width: 2496, height: 1664 });
  assert.deepEqual(probeImageBufferDimensions(makeWebpExtended(4096, 4096)), { width: 4096, height: 4096 });
  assert.deepEqual(probeImageBufferDimensions(makeGifHeader(640, 360)), { width: 640, height: 360 });
  assert.deepEqual(probeImageBufferDimensions(makeBmpHeader(800, 1200)), { width: 800, height: 1200 });

  // Invalid / adversarial / minimal test mock buffers must return undefined without throwing
  assert.equal(probeImageBufferDimensions(Buffer.from('png')), undefined);
  assert.equal(probeImageBufferDimensions(Buffer.from([255, 216, 255, 1])), undefined);
  assert.equal(probeImageBufferDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01])), undefined);
  assert.equal(probeImageBufferDimensions(makeJpegHeader(0, 100)), undefined);
  assert.equal(probeImageBufferDimensions(Buffer.alloc(0)), undefined);

  // Large JPEG (>64KB metadata before SOF) still resolves from file
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-img-probe-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const largeJpegPath = path.join(dir, 'large-meta.jpg');
  await writeFile(largeJpegPath, makeJpegHeader(1584, 2816, { paddingBytes: 80_000 }));
  assert.deepEqual(await probeImageFileDimensions(largeJpegPath), { width: 1584, height: 2816 });

  const makeTiffOrientation = (orientation: number): Buffer => {
    const tiff = Buffer.alloc(26);
    tiff.write('II', 0, 'ascii');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
    return tiff;
  };
  const makePngChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2816, 0);
  ihdr.writeUInt32BE(1584, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  // Large PNG with trailing eXIf chunk past 64 KiB swaps dimensions for orientation 6.
  const trailingExifPngPath = path.join(dir, 'trailing-exif.png');
  await writeFile(
    trailingExifPngPath,
    Buffer.concat([
      pngSig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', Buffer.alloc(80_000)),
      makePngChunk('eXIf', makeTiffOrientation(6)),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
  assert.deepEqual(await probeImageFileDimensions(trailingExifPngPath), { width: 1584, height: 2816 });

  // PNG with eXIf inside the first 64 KiB is not double-swapped.
  const earlyExifPngPath = path.join(dir, 'early-exif.png');
  await writeFile(
    earlyExifPngPath,
    Buffer.concat([
      pngSig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('eXIf', makeTiffOrientation(6)),
      makePngChunk('IDAT', Buffer.alloc(80_000)),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
  assert.deepEqual(await probeImageFileDimensions(earlyExifPngPath), { width: 1584, height: 2816 });

  // Large PNG without eXIf keeps coded dimensions.
  const plainLargePngPath = path.join(dir, 'plain-large.png');
  await writeFile(
    plainLargePngPath,
    Buffer.concat([
      pngSig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', Buffer.alloc(80_000)),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
  assert.deepEqual(await probeImageFileDimensions(plainLargePngPath), { width: 2816, height: 1584 });

  // PNG whose eXIf chunk straddles the 65536-byte initial read boundary still swaps dimensions.
  const straddlingExifPngPath = path.join(dir, 'straddling-exif.png');
  const idatSize = 65536 - 8 - (12 + 13) - 12 - 12; // Places eXIf payload across byte 65536
  await writeFile(
    straddlingExifPngPath,
    Buffer.concat([
      pngSig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', Buffer.alloc(idatSize)),
      makePngChunk('eXIf', makeTiffOrientation(8)),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
  assert.deepEqual(await probeImageFileDimensions(straddlingExifPngPath), { width: 1584, height: 2816 });

  // PNG whose eXIf payload ends within 64 KiB while its 4-byte CRC crosses byte 65536 still swaps dimensions.
  for (const exifOffset of [65499, 65500, 65501, 65502]) {
    const crcBoundaryPngPath = path.join(dir, `crc-boundary-${exifOffset}.png`);
    const crcIdatSize = exifOffset - 8 - (12 + 13) - 12;
    await writeFile(
      crcBoundaryPngPath,
      Buffer.concat([
        pngSig,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', Buffer.alloc(crcIdatSize)),
        makePngChunk('eXIf', makeTiffOrientation(6)),
        makePngChunk('IEND', Buffer.alloc(0)),
      ]),
    );
    assert.deepEqual(await probeImageFileDimensions(crcBoundaryPngPath), { width: 1584, height: 2816 });
  }

  // Large WebP VP8X with EXIF flag and trailing EXIF chunk past 64 KiB swaps dimensions (handles odd RIFF padding).
  const makeRiffChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(data.length, 0);
    return Buffer.concat([Buffer.from(type, 'ascii'), len, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 8; // EXIF flag
  vp8x.writeUIntLE(2816 - 1, 4, 3);
  vp8x.writeUIntLE(1584 - 1, 7, 3);
  const webpBody = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    makeRiffChunk('VP8X', vp8x),
    makeRiffChunk('VP8 ', Buffer.alloc(80_001)),
    makeRiffChunk('EXIF', makeTiffOrientation(8)),
  ]);
  const riffHdr = Buffer.alloc(8);
  riffHdr.write('RIFF', 0, 'ascii');
  riffHdr.writeUInt32LE(webpBody.length, 4);
  const trailingExifWebpPath = path.join(dir, 'trailing-exif.webp');
  await writeFile(trailingExifWebpPath, Buffer.concat([riffHdr, webpBody]));
  assert.deepEqual(await probeImageFileDimensions(trailingExifWebpPath), { width: 1584, height: 2816 });

  assert.equal(await probeImageFileDimensions(path.join(dir, 'missing.jpg')), undefined);
});

test('resolveMediaStageLayout derives exact uncropped node width and aspectRatio from actual media dimensions', () => {
  // Empty state follows nodeData.aspectRatio
  assert.deepEqual(resolveMediaStageLayout({ aspectRatio: '9:16' }), {
    ...getMediaNodeDimensions('9:16'),
  });
  assert.deepEqual(resolveMediaStageLayout({ aspectRatio: '16:9' }), {
    ...getMediaNodeDimensions('16:9'),
  });

  // 9:16 output asset overrides stale 16:9 node aspectRatio -> portrait width 236 and exact 1584/2816 aspect
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '16:9',
      asset: { width: 1584, height: 2816 },
    }),
    {
      width: 236,
      cssAspect: '1584 / 2816',
      mediaWidth: 1584,
      mediaHeight: 2816,
    },
  );

  // Legacy output without stored width/height falls back to runtime naturalWidth/naturalHeight
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '16:9',
      asset: {},
      natural: { width: 1584, height: 2816 },
    }),
    {
      width: 236,
      cssAspect: '1584 / 2816',
      mediaWidth: 1584,
      mediaHeight: 2816,
    },
  );

  // Runtime natural dimensions win over stale/mismatched stored metadata
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '16:9',
      asset: { width: 1280, height: 720 },
      natural: { width: 1584, height: 2816 },
    }),
    {
      width: 236,
      cssAspect: '1584 / 2816',
      mediaWidth: 1584,
      mediaHeight: 2816,
    },
  );

  // Non-standard 3:2 image (2496x1664) keeps exact 2496/1664 aspect and interpolated width (324)
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '16:9',
      asset: { width: 2496, height: 1664 },
    }),
    {
      width: 324,
      cssAspect: '2496 / 1664',
      mediaWidth: 2496,
      mediaHeight: 1664,
    },
  );

  // Canonical ratios hit exact anchor widths
  assert.equal(getNodeWidthForAspect(1584, 2816), 236);
  assert.equal(getNodeWidthForAspect(1776, 2368), 256);
  assert.equal(getNodeWidthForAspect(2048, 2048), 280);
  assert.equal(getNodeWidthForAspect(2368, 1776), 312);
  assert.equal(getNodeWidthForAspect(2816, 1584), 344);

  // EditorNode minWidth preserves HUD fit without distorting aspect ratio
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '16:9',
      asset: { width: 1080, height: 1920 },
      minWidth: 288,
    }),
    {
      width: 288,
      cssAspect: '1080 / 1920',
      mediaWidth: 1080,
      mediaHeight: 1920,
    },
  );

  // Extreme vertical strips floor width at 160 for node chrome and clamp stage aspect to 160 / 560
  const stripLayout = resolveMediaStageLayout({
    aspectRatio: '16:9',
    asset: { width: 100, height: 2000 },
  });
  assert.equal(stripLayout.width, 160);
  assert.equal(stripLayout.cssAspect, '160 / 560');

  // Normal portrait ratios keep their exact uncropped aspect ratio
  const nineByTwentyOne = resolveMediaStageLayout({
    aspectRatio: '16:9',
    asset: { width: 1080, height: 2520 },
  });
  assert.equal(nineByTwentyOne.width, 221);
  assert.equal(nineByTwentyOne.cssAspect, '1080 / 2520');
  const oneByThree = resolveMediaStageLayout({
    aspectRatio: '16:9',
    asset: { width: 1080, height: 3240 },
  });
  assert.equal(oneByThree.cssAspect, '1080 / 3240');

  // Non-positive or NaN dimensions safely fall back to aspectRatio
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: '4:3',
      asset: { width: 0, height: -10 },
      natural: { width: Number.NaN, height: 100 },
    }),
    getMediaNodeDimensions('4:3'),
  );
});

test('OPEND-7194: image takes persist actual dimensions and take spec across close/reopen and take switches', async (context) => {
  const { projectsDir, configPath, store, executor } = await setupArkHarness(context);
  const { project, canvas } = await store.createProject({ name: 'Take Aspect Repro', aspectRatio: '9:16' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image',
    data: {
      label: '图片节点',
      prompt: '雨夜红色电话亭，无人',
      providerId: 'volcengine-ark',
      model: 'doubao-seedream-5-0-flash-260915',
      aspectRatio: '9:16',
      resolution: '2K',
    },
  });

  // v1: 9:16 2K (1584x2816)
  const r1 = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(r1.node.data.outputAssets?.[0]?.width, 1584);
  assert.equal(r1.node.data.outputAssets?.[0]?.height, 2816);
  assert.equal(r1.node.data.takeHistory?.[0]?.aspectRatio, '9:16');
  assert.equal(r1.node.data.takeHistory?.[0]?.resolution, '2K');

  // v2: 16:9 2K (2816x1584)
  await store.updateNode(project.id, canvas.id, node.id, { data: { aspectRatio: '16:9', resolution: '2K' } });
  const r2 = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(r2.node.data.outputAssets?.[0]?.width, 2816);
  assert.equal(r2.node.data.outputAssets?.[0]?.height, 1584);

  // v3: 16:9 1K (1280x720)
  await store.updateNode(project.id, canvas.id, node.id, { data: { aspectRatio: '16:9', resolution: '1K' } });
  const r3 = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(r3.node.data.outputAssets?.[0]?.width, 1280);
  assert.equal(r3.node.data.outputAssets?.[0]?.height, 720);

  // Simulate closing and reopening the project from disk with fresh store/executor
  const reopenedStore = new ProjectStore(projectsDir);
  const reopenedProviders = new ProviderService(configPath);
  const reopenedExecutor = new WorkflowExecutor(reopenedStore, createWorkflowProviderAdapter(reopenedProviders));

  const switchedToV1 = await reopenedExecutor.selectNodeTake(project.id, canvas.id, node.id, 0);
  assert.equal(switchedToV1.node.data.activeTakeIndex, 0);
  assert.equal(switchedToV1.node.data.outputAssets?.[0]?.width, 1584);
  assert.equal(switchedToV1.node.data.outputAssets?.[0]?.height, 2816);
  assert.equal(switchedToV1.node.data.takeHistory?.[0]?.aspectRatio, '9:16');
  assert.equal(switchedToV1.node.data.takeHistory?.[0]?.resolution, '2K');
  assert.equal(switchedToV1.node.data.aspectRatio, '16:9');
  assert.equal(switchedToV1.node.data.resolution, '1K');

  const switchedToV2 = await reopenedExecutor.selectNodeTake(project.id, canvas.id, node.id, 1);
  assert.equal(switchedToV2.node.data.outputAssets?.[0]?.width, 2816);
  assert.equal(switchedToV2.node.data.outputAssets?.[0]?.height, 1584);
  assert.equal(switchedToV2.node.data.aspectRatio, '16:9');
  assert.equal(switchedToV2.node.data.takeHistory?.[1]?.resolution, '2K');
  assert.equal(switchedToV2.node.data.resolution, '1K');

  const switchedToV3 = await reopenedExecutor.selectNodeTake(project.id, canvas.id, node.id, 2);
  assert.equal(switchedToV3.node.data.outputAssets?.[0]?.width, 1280);
  assert.equal(switchedToV3.node.data.outputAssets?.[0]?.height, 720);
  assert.equal(switchedToV3.node.data.aspectRatio, '16:9');
  assert.equal(switchedToV3.node.data.resolution, '1K');
});

test('OPEND-7194: switching to a take with inherited aspectRatio preserves the next request', async (context) => {
  const { store, executor } = await setupArkHarness(context);
  const { project, canvas } = await store.createProject({ name: 'Inherited Aspect Takes', aspectRatio: '9:16' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image',
    data: {
      label: 'Inherited Aspect Node',
      prompt: '海边灯塔黄昏',
      providerId: 'volcengine-ark',
      model: 'doubao-seedream-5-0-flash-260915',
      resolution: '2K',
    },
  });
  assert.equal(node.data.aspectRatio, undefined);

  // v1 omits aspectRatio and inherits project.aspectRatio (9:16)
  const r1 = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(r1.node.data.takeHistory?.[0]?.aspectRatio, '9:16');
  assert.equal(r1.node.data.takeHistory?.[0]?.resolution, '2K');
  assert.equal(r1.node.data.outputAssets?.[0]?.width, 1584);
  assert.equal(r1.node.data.outputAssets?.[0]?.height, 2816);

  // v2 explicitly overrides aspectRatio
  await store.updateNode(project.id, canvas.id, node.id, { data: { aspectRatio: '16:9' } });
  const r2 = await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(r2.node.data.takeHistory?.[1]?.aspectRatio, '16:9');

  // The selected version is portrait and the editable settings remain landscape.
  const switchedToV1 = await executor.selectNodeTake(project.id, canvas.id, node.id, 0);
  assert.equal(switchedToV1.node.data.takeHistory?.[0]?.aspectRatio, '9:16');
  assert.equal(switchedToV1.node.data.outputAssets?.[0]?.height, 2816);
  assert.equal(switchedToV1.node.data.aspectRatio, '16:9');
  const switchedToV2 = await executor.selectNodeTake(project.id, canvas.id, node.id, 1);
  assert.equal(switchedToV2.node.data.aspectRatio, '16:9');
});

test('OPEND-7194: legacy takeHistory missing width/height is backfilled from real image file on take switch and MCP update', async (context) => {
  const { root, store, executor, service } = await setupArkHarness(context);
  const { project, canvas } = await store.createProject({ name: 'Legacy Takes', aspectRatio: '16:9' });

  // Write real image files on disk and strip width/height to mimic pre-fix saved canvas JSON
  const v1Saved = await store.saveAssetBuffer(project.id, {
    filename: 'legacy-v1.jpg',
    buffer: makeJpegHeader(1584, 2816),
    kind: 'image',
  });
  const v2Saved = await store.saveAssetBuffer(project.id, {
    filename: 'legacy-v2.png',
    buffer: makePngHeader(1280, 720),
    kind: 'image',
  });

  const stripDims = ({ width: _w, height: _h, ...rest }: typeof v1Saved) => rest;
  const legacyV1Ref = stripDims(v1Saved);
  const legacyV2Ref = stripDims(v2Saved);

  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'image',
    data: {
      label: 'Legacy Image Node',
      status: 'completed',
      aspectRatio: '16:9',
      resolution: '1K',
      outputAssets: [legacyV2Ref],
      activeTakeIndex: 1,
      takeHistory: [
        { id: 'take-legacy-1', createdAt: v1Saved.createdAt, prompt: 'v1', outputAssets: [legacyV1Ref] },
        {
          id: 'take-legacy-2', createdAt: v2Saved.createdAt, prompt: 'v2', outputAssets: [legacyV2Ref],
          aspectRatio: '9:16', resolution: '2K', modelId: 'old-model',
        },
      ],
    },
  });

  // Switch via executor.selectNodeTake -> must probe real image dimensions on disk
  const switched = await executor.selectNodeTake(project.id, canvas.id, node.id, 0);
  assert.equal(switched.node.data.outputAssets?.[0]?.width, 1584);
  assert.equal(switched.node.data.outputAssets?.[0]?.height, 2816);
  assert.equal(switched.node.data.takeHistory?.[0]?.outputAssets?.[0]?.width, 1584);
  assert.equal(switched.node.data.takeHistory?.[0]?.outputAssets?.[0]?.height, 2816);
  assert.deepEqual(
    resolveMediaStageLayout({
      aspectRatio: switched.node.data.aspectRatio,
      asset: switched.node.data.outputAssets?.[0],
    }),
    {
      width: 236,
      cssAspect: '1584 / 2816',
      mediaWidth: 1584,
      mediaHeight: 2816,
    },
  );

  // Switch to v2 via MCP opentv_update_node -> must also backfill missing dimensions
  const updateTool = OPENTV_MCP_TOOL_MAP.get('opentv_update_node')!;
  const mcpRes = (await updateTool.handler(
    { projectId: project.id, canvasId: canvas.id, nodeId: node.id, activeTakeIndex: 1 },
    { projectStore: store, executor, providers: service },
  )) as { node: typeof node };
  assert.equal(mcpRes.node.data.outputAssets?.[0]?.width, 1280);
  assert.equal(mcpRes.node.data.outputAssets?.[0]?.height, 720);
  assert.equal(mcpRes.node.data.model, undefined);
  assert.equal(mcpRes.node.data.aspectRatio, '16:9');
  assert.equal(mcpRes.node.data.resolution, '1K');

  // Also verify importAssetFile and registerExistingAsset extract real image dimensions
  const externalPng = path.join(root, 'external-portrait.png');
  await writeFile(externalPng, makePngHeader(1080, 1920));
  const imported = await store.importAssetFile(project.id, externalPng, { filename: 'external-portrait.png', kind: 'image' });
  assert.equal(imported.width, 1080);
  assert.equal(imported.height, 1920);

  const registered = await store.registerExistingAsset(project.id, imported.relativePath, { kind: 'image' });
  assert.equal(registered.width, 1080);
  assert.equal(registered.height, 1920);

  // Scoped MCP opentv_update_node must never probe files from another project via sourceProjectId
  const { project: otherProject } = await store.createProject({ name: 'Other Private Project' });
  const secretImg = await store.saveAssetBuffer(otherProject.id, {
    filename: 'secret.png',
    buffer: makePngHeader(1584, 2816),
    kind: 'image',
  });
  const scopedRes = (await updateTool.handler(
    {
      projectId: project.id,
      canvasId: canvas.id,
      nodeId: node.id,
      activeTakeIndex: 0,
      data: {
        takeHistory: [
          {
            id: 'crafted-cross-project',
            createdAt: secretImg.createdAt,
            prompt: 'probe',
            outputAssets: [
              {
                ...stripDims(secretImg),
                sourceProjectId: otherProject.id,
              },
            ],
          },
        ],
      },
    },
    {
      projectStore: store,
      executor,
      providers: service,
      projectScope: { id: project.id, writeArchive: async () => '' },
    },
  )) as { node: typeof node };
  assert.equal(scopedRes.node.data.outputAssets?.[0]?.width, undefined);
  assert.equal(scopedRes.node.data.outputAssets?.[0]?.height, undefined);
});

test('OPEND-7194: canvas node media stage CSS uses object-fit: contain without cover cropping', async () => {
  const css = await readFile(path.resolve('web/src/components/canvas/workspace-panels.css'), 'utf8');
  assert.match(css, /\.otv-node\s+\.otv-media-stage\s*\{[^}]*border-bottom:\s*0/s);
  assert.match(
    css,
    /\.otv-node\s+\.otv-media-stage\s+img,\s*\.otv-node\s+\.otv-media-stage\s+video\s*\{[^}]*object-fit:\s*contain/s,
  );
});

for (const format of ['PNG', 'WebP']) test(format + ' edit source dimensions respect EXIF axis swaps', () => {
  const png = format === 'PNG';
  for (const orientation of [1, 6, 8]) {
    const header = png ? makePngHeader(30, 20) : makeWebpExtended(30, 20);
    const exif = makeJpegHeader(30, 20, { exifOrientation: orientation, littleEndianExif: orientation === 6 })
      .subarray(png || orientation === 8 ? 12 : 6, 38);
    const chunk = Buffer.alloc(8);
    if (png) {
      chunk.writeUInt32BE(exif.length);
      chunk.write('eXIf', 4);
    } else {
      header[20] = 8;
      header.writeUInt32LE(header.length + exif.length, 4);
      chunk.write('EXIF');
      chunk.writeUInt32LE(exif.length, 4);
    }
    const image = Buffer.concat([header, chunk, exif, Buffer.alloc(png ? 4 : 0)]);
    assert.deepEqual(probeImageBufferDimensions(image, false), { width: 30, height: 20 });
    assert.deepEqual(probeImageBufferDimensions(image.subarray(0, -5)), { width: 30, height: 20 });
    assert.deepEqual(probeImageBufferDimensions(image), orientation === 1
      ? { width: 30, height: 20 } : { width: 20, height: 30 });
  }
});
