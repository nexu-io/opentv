import { identifyLibrary, LibraryError } from '../server/projects/library-lock.ts';
import { sameProjectRoot } from '../server/projects/location.ts';
import type { CliClient } from './client.ts';
import { existsSync, lstatSync } from 'node:fs';
import { readFile, rm, writeFile } from '../server/projects/project-files.ts';
import os from 'node:os';
import path from 'node:path';
import type { ParsedArgv } from './args.ts';
import { CLI_EXIT, CliError, getStringFlag } from './args.ts';

export const PROJECT_BINDING_FILENAME = '.opentv.json';
export const QUICK_PROJECT_NAME = 'Quick Studio';
export const QUICK_PROJECT_TAG = 'cli-quick';

interface BindingLibrary {
  projectsDir?: string;
  serverId?: string;
}

export interface ProjectBinding extends BindingLibrary {
  projectId: string;
  canvasId?: string;
  projectName?: string;
  rootDir?: string;
  updatedAt: string;
}

export interface DiscoveredProjectBinding {
  filePath: string;
  binding: ProjectBinding;
}

export function findProjectBindingFile(startDir: string): string | null {
  let current = path.resolve(startDir);
  const homeDir = path.resolve(os.homedir());
  while (true) {
    const candidate = path.join(current, PROJECT_BINDING_FILENAME);
    if (existsSync(candidate)) {
      return candidate;
    }
    if (current === homeDir) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export async function readProjectBinding(cwd: string): Promise<DiscoveredProjectBinding | null> {
  const filePath = findProjectBindingFile(cwd);
  if (!filePath) return null;
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProjectBinding>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.projectId !== 'string' || !parsed.projectId.trim()) {
      return null;
    }
    return {
      filePath,
      binding: {
        projectId: parsed.projectId.trim(),
        ...(typeof parsed.projectsDir === 'string' ? { projectsDir: parsed.projectsDir } : {}),
        ...(typeof parsed.serverId === 'string' ? { serverId: parsed.serverId } : {}),
        ...(typeof parsed.canvasId === 'string' && parsed.canvasId.trim()
          ? { canvasId: parsed.canvasId.trim() }
          : {}),
        ...(typeof parsed.projectName === 'string' && parsed.projectName.trim()
          ? { projectName: parsed.projectName.trim() }
          : {}),
        ...(typeof parsed.rootDir === 'string' && parsed.rootDir.trim()
          ? { rootDir: parsed.rootDir.trim() }
          : {}),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      },
    };
  } catch {
    return null;
  }
}

// The local server may first disclose its library in the health response.
// Pin the binding and its ancestors now, before that round trip can race a
// mount change. A directory's mtime changes during normal project creation.
export function pinBinding(filePath: string) {
  const ancestors: Array<ReturnType<typeof identifyLibrary> & { dir: string }> = [];
  for (let dir = path.dirname(filePath); ; dir = path.dirname(dir)) {
    ancestors.push({ dir, ...identifyLibrary(dir) });
    if (dir === path.dirname(dir)) break;
  }
  const read = () => lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  const file = read();
  return {
    filePath,
    assertCurrent() {
      for (const expected of ancestors) {
        const root = identifyLibrary(expected.dir);
        if (root.id !== expected.id || root.volumeId !== expected.volumeId) throw new LibraryError('library_replaced');
      }
      const current = read();
      if (current?.ino !== file?.ino || current?.dev !== file?.dev || current?.ctimeNs !== file?.ctimeNs) {
        throw new LibraryError('library_replaced');
      }
    },
  };
}

export type BindingTarget = { filePath: string; assertCurrent?: () => void; library?: BindingLibrary };

export function checkBindingLibrary(binding: ProjectBinding, active: BindingLibrary) {
  const { projectsDir, serverId } = binding;
  if (projectsDir !== undefined || serverId !== undefined) {
    if (serverId === active.serverId && (serverId ? projectsDir === active.projectsDir
      : active.projectsDir && sameProjectRoot(projectsDir, active.projectsDir))) return;
  } else {
    // Older bindings may still identify a managed project by its root. Linked
    // projects can live anywhere, so only compare against a real same-ID copy.
    if (!binding.rootDir || active.serverId || !active.projectsDir || path.basename(binding.projectId) !== binding.projectId) return;
    const candidate = path.join(active.projectsDir, binding.projectId);
    if (sameProjectRoot(binding.rootDir, candidate) || !existsSync(path.join(candidate, 'project.json'))) return;
  }
  throw new CliError('library_stale',
    'This directory binding belongs to a different project library. Reconnect to that Studio or select its library with --projects-dir.');
}

export async function writeProjectBinding(
  target: BindingTarget | undefined,
  binding: Omit<ProjectBinding, 'updatedAt'> & { updatedAt?: string },
): Promise<DiscoveredProjectBinding> {
  if (!target) throw new LibraryError('library_missing');
  const { filePath } = target;
  const payload: ProjectBinding = {
    ...target.library,
    projectId: binding.projectId,
    ...(binding.canvasId ? { canvasId: binding.canvasId } : {}),
    ...(binding.projectName ? { projectName: binding.projectName } : {}),
    ...(binding.rootDir ? { rootDir: binding.rootDir } : {}),
    updatedAt: binding.updatedAt ?? new Date().toISOString(),
  };
  target.assertCurrent?.();
  await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { filePath, binding: payload };
}

export async function clearProjectBinding(target: BindingTarget | undefined) {
  if (!target) return { removed: false, filePath: null };
  target.assertCurrent?.();
  await rm(target.filePath, { force: true });
  return { removed: true, filePath: target.filePath };
}

export async function resolveProjectCanvas(
  parsed: ParsedArgv,
  { cwd, client, env }: { cwd: string; client: CliClient; env: NodeJS.ProcessEnv },
  options: { required?: boolean; explicitProjectId?: string; preview?: boolean } = {},
): Promise<{ projectId?: string; canvasId?: string; bindingFile?: string }> {
  const flagProject =
    options.explicitProjectId?.trim() ||
    getStringFlag(parsed, 'project', 'project-id')?.trim() ||
    env.OPENTV_PROJECT_ID?.trim();
  const flagCanvas =
    getStringFlag(parsed, 'canvas', 'canvas-id')?.trim() ||
    env.OPENTV_CANVAS_ID?.trim();

  const discovered = await readProjectBinding(cwd);
  const projectId = flagProject || discovered?.binding.projectId;
  const sameAsBound = !flagProject || flagProject === discovered?.binding.projectId;
  if (sameAsBound && discovered && !options.preview) checkBindingLibrary(discovered.binding, client.library);
  const canvasId = flagCanvas || (sameAsBound ? discovered?.binding.canvasId : undefined);

  if (options.required && !projectId) {
    throw new CliError(
      'PROJECT_REQUIRED',
      'No project selected. Pass --project <projectId> or bind this directory with `opentv project use <projectId>` / `opentv project create <name> --use`.',
      {
        exitCode: CLI_EXIT.USAGE,
        hint: 'Run `opentv project list` to view existing projects.',
      },
    );
  }

  return {
    ...(projectId ? { projectId } : {}),
    ...(canvasId ? { canvasId } : {}),
    ...(discovered ? { bindingFile: discovered.filePath } : {}),
  };
}
