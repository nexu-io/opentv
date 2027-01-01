import { NodeValidationError, validationMessage } from '../../shared/node-validation.ts';

type Link = [string, number];

export type FreeVideoPlan = {
  freeVideoNode?: string;
  nativeFreeVideo?: boolean;
  standaloneFreeVideo?: boolean;
};

// FreeVideo's native graphs consume every uploaded reference; legacy ComfyUI
// graphs only wire the first one, so they keep the single-reference guard.
export function assertFreeVideoReferences(plan: FreeVideoPlan | undefined, referenceCount: number): void {
  if (referenceCount > 1 && !plan?.nativeFreeVideo && !plan?.standaloneFreeVideo) {
    throw new NodeValidationError(validationMessage('video_ref_single_image', 'en-US'), 'video_ref_single_image');
  }
}

// FreeVideoGenerate is an output node using seconds (not frames/fps) with
// 32-multiple dimensions. References are chained through FreeVideoReference
// nodes, or posted as FreeVideoMedia assets on the standalone engine.
export function buildFreeVideoGraph(
  workflow: Record<string, unknown>,
  opts: {
    plan: FreeVideoPlan;
    prompt: string;
    width: number;
    height: number;
    frames: number;
    fps: number;
    seed: number;
    firstFrameName?: string;
    lastFrameName?: string;
    refImageNames: string[];
  },
  allocId: () => string,
  loadImage: (image: string) => Link,
): boolean {
  const node = opts.plan.freeVideoNode;
  const standalone = opts.plan.standaloneFreeVideo === true;
  if (!node || (!standalone && !opts.plan.nativeFreeVideo)) return false;
  const seconds = Math.max(1.625, Math.min(60, Number((opts.frames / opts.fps).toFixed(3))));
  const width = Math.max(256, Math.floor(opts.width / 32) * 32);
  const height = Math.max(256, Math.floor(opts.height / 32) * 32);
  const inputs: Record<string, unknown> = { text: opts.prompt, width, height, seconds, seed: opts.seed };
  if (standalone) {
    const assets: Array<{ file: string; role: string }> = [];
    if (opts.firstFrameName) assets.push({ file: opts.firstFrameName, role: 'first' });
    if (opts.lastFrameName) assets.push({ file: opts.lastFrameName, role: 'last' });
    for (const name of opts.refImageNames) {
      if (name !== opts.firstFrameName && name !== opts.lastFrameName) assets.push({ file: name, role: 'reference' });
    }
    if (assets.length) {
      const mediaId = allocId();
      workflow[mediaId] = { class_type: 'FreeVideoMedia', inputs: { assets: JSON.stringify(assets) } };
      inputs.media = [mediaId, 0];
    }
    const genId = allocId();
    workflow[genId] = { class_type: node, inputs };
    return true;
  }
  const firstFrameRef = opts.firstFrameName ? loadImage(opts.firstFrameName) : undefined;
  const lastFrameRef = opts.lastFrameName ? loadImage(opts.lastFrameName) : undefined;
  const used = new Set([opts.firstFrameName, opts.lastFrameName].filter(Boolean));
  let previous: Link | undefined;
  for (const name of opts.refImageNames) {
    if (used.has(name)) continue;
    used.add(name);
    const ref = loadImage(name);
    const id = allocId();
    workflow[id] = { class_type: 'FreeVideoReference', inputs: { image: ref, ...(previous ? { previous } : {}) } };
    previous = [id, 0];
  }
  if (firstFrameRef) inputs.first = firstFrameRef;
  if (lastFrameRef) inputs.last = lastFrameRef;
  if (previous) inputs.references = previous;
  const genId = allocId();
  workflow[genId] = { class_type: node, inputs };
  return true;
}
