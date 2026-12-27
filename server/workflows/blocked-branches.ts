import { lockedReferenceImages, withReferenceDependencies, workflowLevels } from '../../shared/canvas-inputs.ts';
import { NodeValidationError, normalizeImageMode, resolveCanvasVideoMode } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_frame_reference_conflict']);
// These modes never send locked character images.
const withoutReferences = new Set(['text-to-video', 'first-last-frame', 'lipsync', 'upscale', 'video-extend']);

/** Checks one video against the nodes that will run first. Returns whether its request leaves out locked images. */
type CheckVideo = (planned: ReadonlySet<string>) => Promise<{ mode?: string; edit: boolean }>;

const isImageLimit = (error: unknown) => error instanceof ImageLimitError ||
  (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''));

/** What a workflow that continues after errors learns about its videos before generating anything. */
export class VideoForecast {
  /** Videos whose model rejects their inputs whichever optional sheets succeed. */
  readonly blocked = new Map<string, Error>();
  /** Videos that fit only if a locked sheet fails or arrives after they start. */
  readonly tooManyWithSheets = new Set<string>();
  private readonly textOnly = new Set<string>();
  private readonly canvas: CanvasDocument;
  private readonly order: string[];
  private readonly sheets: string[];

  constructor(canvas: CanvasDocument, entities: readonly StoryEntity[] | undefined, scheduled: CanvasNode[]) {
    this.canvas = canvas;
    this.order = scheduled.map(node => node.id);
    this.sheets = lockedReferenceImages(canvas, entities).map(node => node.id);
  }

  async check(node: CanvasNode, planned: ReadonlySet<string>, validate: CheckVideo) {
    // A sheet without a wire is optional: it may fail, or still be running when the video starts.
    const wired = new Set(this.canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
    const ahead = new Set(this.order.slice(0, this.order.indexOf(node.id)));
    const optional = this.sheets.filter(id => ahead.has(id) && !wired.has(id));
    const required = [...planned].filter(id => !optional.includes(id));
    const attempt = (sheets: string[]) => validate(new Set([...required, ...sheets])).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)));

    const result = await attempt(optional);
    if (!(result instanceof Error)) {
      if (result.edit || withoutReferences.has(result.mode ?? '')) this.textOnly.add(node.id);
      return;
    }
    // Other failures may clear before the node's turn, so it still runs and reports them then.
    if (!isImageLimit(result)) return;
    this.tooManyWithSheets.add(node.id);
    // Block the video only if it fails without any sheet and no single sheet fits either.
    if (optional.length && !(await attempt([]) instanceof Error)) return;
    for (const sheet of optional) if (!isImageLimit(await attempt([sheet]))) return;
    this.blocked.set(node.id, result);
  }

  readsSheets(node: CanvasNode) {
    if (node.type === 'image') return normalizeImageMode(node.data.mode, node.data.model) !== 'upscale';
    return node.type === 'video' && !this.textOnly.has(node.id) &&
      !withoutReferences.has(resolveCanvasVideoMode(this.canvas, node, true));
  }
}

/**
 * Drops blocked videos and the work that only they would use.
 * Locked characters feed other nodes without a wire, so a sheet stays while any node that can still run may read it.
 */
export function withoutBlockedBranches(levels: CanvasNode[][], canvas: CanvasDocument, entities: readonly StoryEntity[] | undefined,
  forecast: Pick<VideoForecast, 'blocked' | 'tooManyWithSheets' | 'readsSheets'>, recovering: (node: CanvasNode) => unknown) {
  const { blocked } = forecast;
  const nodes = levels.flat();
  const order = new Map(nodes.map((node, index) => [node.id, index]));
  const { edges } = withReferenceDependencies(canvas, entities);
  const sheets = lockedReferenceImages(canvas, entities).filter(node => order.has(node.id));

  // Nodes behind a blocked video are reported as skipped. Their other wired inputs are still worth generating.
  const unreachable = new Set(blocked.keys());
  for (const node of nodes) {
    if (!recovering(node) && canvas.edges.some(edge => edge.target === node.id && unreachable.has(edge.source))) unreachable.add(node.id);
  }
  const consumed = new Set(edges.filter(edge => order.has(edge.target)).map(edge => edge.source));
  if (nodes.some(node => unreachable.has(node.id) && forecast.readsSheets(node))) for (const sheet of sheets) consumed.add(sheet.id);
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  const pending = nodes.filter(node => !blocked.has(node.id) && !consumed.has(node.id)).map(node => node.id);
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !order.has(id)) continue;
    kept.add(id);
    const skipped = unreachable.has(id);
    for (const edge of skipped ? canvas.edges : edges) if (edge.target === id) pending.push(edge.source);
    if (!skipped && forecast.readsSheets(nodes[order.get(id)!])) pending.push(...sheets.filter(sheet => sheet.id !== id).map(sheet => sheet.id));
  }

  const remaining = nodes.filter(node => kept.has(node.id));
  // Dropping slow work lets readers start sooner. Make them wait for the sheets scheduled ahead of them.
  const waits = sheets.filter(sheet => kept.has(sheet.id)).flatMap(sheet => remaining
    .filter(node => forecast.readsSheets(node) && !forecast.tooManyWithSheets.has(node.id) && order.get(node.id)! > order.get(sheet.id)!)
    .map(node => ({ id: `wait:${sheet.id}:${node.id}`, source: sheet.id, target: node.id })));
  return {
    levels: workflowLevels({ ...canvas, edges: [...edges, ...waits] }, remaining)!,
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}
