import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalProjectRoot, checkProjectPath } from './pi-tools.ts';

const READABLE_TEXT = /\.(txt|md|json|srt|csv|ya?ml)$/i;
const PRIVATE_DIRS = /^(agent|\.opentv|node_modules)(\/|$)/;
export const MAX_READ_TEXT_BYTES = 2 * 1024 * 1024;

// Read-only counterpart of canvasScriptPath: the agent may inspect project data
// (project.json, canvases/*.canvas.json, assets/scripts/*) but writes stay in
// assets/scripts so canvases keep going through the revision-checked tools.
export async function readProjectTextFile(projectDir: string, relative: string): Promise<string> {
  const hidden = relative.split('/').some(part => !part || part.startsWith('.'));
  if (!READABLE_TEXT.test(relative) || PRIVATE_DIRS.test(relative) || hidden) {
    throw new Error('Read only project text files: project.json, canvases/*.canvas.json, assets-index.json or assets/scripts/*.(txt|md|json|srt).');
  }
  const root = await canonicalProjectRoot(projectDir);
  await checkProjectPath(root, relative);
  const resolved = path.resolve(root, relative);
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`Not a project file: ${relative}`);
  if (info.size > MAX_READ_TEXT_BYTES) {
    throw new Error(`File is too large to read (${info.size} bytes; limit ${MAX_READ_TEXT_BYTES}).`);
  }
  return readFile(resolved, 'utf8');
}
