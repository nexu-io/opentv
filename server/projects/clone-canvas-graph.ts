import { randomUUID } from 'node:crypto';
import { isWorkflowSource } from '../../shared/media-refs.ts';
import type { CanvasGraph } from '../../shared/canvas-groups.ts';
import { cloneConnections } from './clone-connections.ts';

// Both inline templates and individual canvas imports allocate new node IDs.
// Whole-project imports retain their graph IDs and do not use this path.
export function cloneCanvasGraph(source: CanvasGraph) {
  const idMap = new Map<string, string>();
  const nodes = source.nodes.map(node => {
    const clone = structuredClone(node);
    clone.id = `node-${randomUUID().slice(0, 8)}`;
    idMap.set(node.id, clone.id);
    if (!isWorkflowSource(source, node)) clone.data.status = 'idle';
    for (const key of ['lastJobId', 'videoOrderCheck', 'errorMessage']) delete clone.data[key];
    return clone;
  });

  // A reused canvas must export like its source, so a missing node's ID stays as it was.
  // Clearing it would turn a deleted shot into an unbound one that captions other clips.
  for (const { data } of nodes) {
    for (const shot of data.scriptShots ?? []) {
      for (const key of ['imageNodeId', 'videoNodeId', 'audioNodeId'] as const) {
        const id = shot[key];
        if (id) shot[key] = idMap.get(id) ?? id;
      }
    }
  }
  return { nodes, ...cloneConnections(source, idMap) };
}
