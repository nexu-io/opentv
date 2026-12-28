import type JSZip from 'jszip';
import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { isSafeRelativeAssetPath } from '../../shared/asset-urls.ts';
import type { CanvasDocument } from '../../shared/types.ts';
import { archiveFileTarget } from './archive-reader.ts';
import type { ProjectStore } from './store.ts';

function safeAssetPath(value: string) {
  return value.startsWith('assets/') && isSafeRelativeAssetPath(value);
}

async function hasLiteralFile(store: ProjectStore, projectId: string, value: string) {
  try {
    const exact = await store.resolveAssetAbsolutePath(projectId, value);
    if (!(await stat(exact)).isFile()) return false;
    // Windows may stat the shorter sibling even though the ZIP walk never sees this spelling.
    return !value.endsWith(' ') || (await readdir(path.dirname(exact))).includes(path.basename(value));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function resolvePaddedAsset(store: ProjectStore, projectId: string, value: string) {
  if (safeAssetPath(value) && await hasLiteralFile(store, projectId, value)) return value;
  const trimmed = value.trim();
  if (safeAssetPath(trimmed) && archiveFileTarget(trimmed)) return trimmed;
}

export type ArchiveAssetVisitor = <K extends string>(record: Partial<Record<K, unknown>>, key: K) => void;

export function collectSafePaths(paths: Set<string>): ArchiveAssetVisitor {
  return (record, key) => {
    const value = record[key];
    if (typeof value === 'string' && isSafeRelativeAssetPath(value)) paths.add(value);
  };
}

export function collectCanvasReferencedPaths(canvas: CanvasDocument, add: ArchiveAssetVisitor): void {
  for (const node of canvas.nodes) {
    const data = node.data;
    if (data.imageMask) add(data.imageMask, 'relativePath');
    for (const ref of [...(data.inputAssets ?? []), ...(data.outputAssets ?? [])]) {
      if (!ref.sourceProjectId) add(ref, 'relativePath');
    }
    if (data.stage3d) {
      add(data.stage3d, 'glbRelativePath');
      add(data.stage3d, 'backdropImagePath');
      for (const prop of data.stage3d.props ?? []) add(prop, 'glbRelativePath');
      for (const cam of data.stage3d.cameras ?? []) add(cam, 'lastCapturePath');
      for (const snap of data.stage3d.snapshots ?? []) add(snap, 'assetPath');
    }
    if (data.editorTimeline) {
      add(data.editorTimeline, 'lastRenderedAssetPath');
      for (const clip of data.editorTimeline.clips ?? []) {
        if (!clip.sourceProjectId) add(clip, 'assetPath');
      }
    }
  }
}

export function lightweightAssets(store: ProjectStore, projectId: string) {
  const paths = new Set<string>();
  const padded = new Map<string, Array<(path: string) => void>>();
  const add: ArchiveAssetVisitor = (record, key) => {
    const value = record[key];
    if (typeof value !== 'string') return;
    if (value === value.trim()) {
      if (safeAssetPath(value)) paths.add(value);
      return;
    }
    const fields = padded.get(value) ?? [];
    fields.push(path => { record[key] = path; });
    padded.set(value, fields);
  };

  // Resolve each spelling once and keep the exported documents in sync with the index.
  async function resolve(inlined: Iterable<{ targetRelPath: string }>) {
    // Shared destinations are written directly to the ZIP, never to the local project.
    for (const { targetRelPath } of inlined) padded.delete(targetRelPath);
    for (const [value, fields] of padded) {
      const resolved = await resolvePaddedAsset(store, projectId, value);
      if (!resolved) continue;
      paths.add(resolved);
      if (resolved !== value) for (const update of fields) update(resolved);
    }
    return paths;
  }
  return { add, resolve };
}

export const compression = { compression: 'DEFLATE', compressionOptions: { level: 6 } } as const;

export function compressedStream(zip: JSZip, progress: (percent: number) => void) {
  let last = 0;
  return zip.generateNodeStream({ ...compression, streamFiles: true }, ({ percent }) => {
    const step = Math.min(95, Math.floor(percent / 5) * 5);
    if (step > last) {
      last = step;
      progress(step);
    }
  });
}
