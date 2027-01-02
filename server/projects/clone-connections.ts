import { randomUUID } from 'node:crypto';
import { remapGroups, type CanvasGraph } from '../../shared/canvas-groups.ts';
import type { CanvasNode } from '../../shared/types.ts';

export function cloneConnections(source: CanvasGraph, idMap: Map<string, string>) {
  const edges = source.edges
    .filter((edge) => idMap.has(edge.source) && idMap.has(edge.target))
    .map((edge) => ({
      ...structuredClone(edge),
      id: `edge-${randomUUID().slice(0, 8)}`,
      source: idMap.get(edge.source)!,
      target: idMap.get(edge.target)!,
      animated: false,
    }));

  return { edges, groups: remapGroups(source.groups, idMap) };
}

export function remapScriptShots(nodes: CanvasNode[], idMap: ReadonlyMap<string, string>): void {
  for (const { data } of nodes) {
    for (const shot of data.scriptShots ?? []) {
      const hadVisual = shot.imageNodeId || shot.videoNodeId;
      for (const key of ['imageNodeId', 'videoNodeId', 'audioNodeId'] as const) {
        const mapped = idMap.get(shot[key] ?? '');
        if (mapped) shot[key] = mapped;
        else delete shot[key];
      }
      if (hadVisual && !shot.imageNodeId && !shot.videoNodeId) shot.visualBindingDetached = true;
    }
  }
}
