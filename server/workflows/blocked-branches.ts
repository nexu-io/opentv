import { lockedReferenceImages, workflowLevels } from '../../shared/canvas-inputs.ts';
import { NodeValidationError, normalizeImageMode } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_frame_reference_conflict']);

/** The model can never accept these inputs. Other failures may clear before the node's turn, so it still runs. */
export async function inputLimitError(check: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await check();
  } catch (error) {
    if (error instanceof ImageLimitError || (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''))) return error;
  }
}

// These modes never send locked character images.
const withoutReferences = new Set(['text-to-video', 'first-last-frame', 'lipsync', 'upscale', 'video-extend']);

/**
 * Drops blocked videos and the work that only they would use.
 * Locked characters feed other nodes without a wire, so a sheet stays while any remaining node can read it.
 */
export function withoutBlockedBranches(levels: CanvasNode[][], dependencies: CanvasDocument, entities: readonly StoryEntity[] | undefined,
  blocked: ReadonlyMap<string, Error>, videoModes: ReadonlyMap<string, string | undefined>,
  recovering: (node: CanvasNode) => unknown) {
  const nodes = levels.flat();
  const order = new Map(nodes.map((node, index) => [node.id, index]));
  const sheets = lockedReferenceImages(dependencies, entities).filter(node => order.has(node.id));
  const readsSheets = (node: CanvasNode) => node.type === 'image'
    ? normalizeImageMode(node.data.mode, node.data.model) !== 'upscale'
    : node.type === 'video' && !withoutReferences.has(videoModes.get(node.id) ?? '');

  const consumed = new Set(dependencies.edges.filter(edge => order.has(edge.target)).map(edge => edge.source));
  if (nodes.some(node => blocked.has(node.id) && readsSheets(node))) for (const sheet of sheets) consumed.add(sheet.id);
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  const pending = nodes.filter(node => !blocked.has(node.id) && !consumed.has(node.id)).map(node => node.id);
  // A node behind a blocked video is reported as skipped. Its other inputs are still worth generating.
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !order.has(id)) continue;
    kept.add(id);
    for (const edge of dependencies.edges) if (edge.target === id) pending.push(edge.source);
    if (readsSheets(nodes[order.get(id)!])) pending.push(...sheets.filter(sheet => sheet.id !== id).map(sheet => sheet.id));
  }

  const remaining = nodes.filter(node => kept.has(node.id));
  // Dropping slow work lets readers start sooner. Make them wait for the sheets scheduled ahead of them.
  const waits = sheets.filter(sheet => kept.has(sheet.id)).flatMap(sheet => remaining
    .filter(node => readsSheets(node) && order.get(node.id)! > order.get(sheet.id)!)
    .map(node => ({ id: `wait:${sheet.id}:${node.id}`, source: sheet.id, target: node.id })));
  return {
    levels: workflowLevels({ ...dependencies, edges: [...dependencies.edges, ...waits] }, remaining)!,
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}
