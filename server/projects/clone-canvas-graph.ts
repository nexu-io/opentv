import { randomUUID } from 'node:crypto';
import { remapClonedShotBindings } from '../../shared/canvas-graph.ts';
import { isWorkflowSource } from '../../shared/media-refs.ts';
import type { CanvasDocument } from '../../shared/types.ts';

// Both inline templates and individual canvas imports allocate new node IDs.
// Whole-project imports retain their graph IDs and do not use this path.
export function cloneCanvasGraph(source: Pick<CanvasDocument, 'nodes' | 'edges'>) {
  const idMap = new Map<string, string>();
  const nodes = source.nodes.map(node => {
    const clone = structuredClone(node);
    clone.id = `node-${randomUUID().slice(0, 8)}`;
    idMap.set(node.id, clone.id);
    if (!isWorkflowSource(source, node)) clone.data.status = 'idle';
    for (const key of ['lastJobId', 'videoOrderCheck', 'errorMessage']) delete clone.data[key];
    return clone;
  });

  remapClonedShotBindings(nodes, idMap);
  const edges = source.edges
    .filter(edge => idMap.has(edge.source) && idMap.has(edge.target))
    .map(edge => ({
      ...structuredClone(edge),
      id: `edge-${randomUUID().slice(0, 8)}`,
      source: idMap.get(edge.source)!,
      target: idMap.get(edge.target)!,
      animated: false,
    }));
  return { nodes, edges };
}
