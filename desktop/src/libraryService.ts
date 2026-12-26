// Loaded by the main process from the staged server graph, which already
// contains the managed installer. No HTTP route or renderer path parameter.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { LibraryPlan, LibraryResult } from '../../shared/library-contract.ts';
import { libraryCommand } from '../../shared/library-contract.ts';
import { identifyLibrary, isLibraryPath, verifyLibrary } from '../../server/projects/library-lock.ts';
import { readPreference, sameProjectRoot, type ProjectsLocation } from '../../server/projects/location.ts';
import { readRegistry } from '../../server/projects/listing.ts';
import { readProjectFile } from '../../server/projects/schema.ts';
import { checkDisk, diskType, overlaps, probe, problem } from './libraryDisk.ts';
import { commitProjectsLocation, recoverLocation } from './projectsLocation.ts';

type Root = ReturnType<typeof identifyLibrary>;
type Options = Omit<Parameters<typeof commitProjectsLocation>[2], 'restart'> & {
  protectedDirs: string[];
  detect?: typeof diskType;
  pick(): Promise<string | undefined>;
  trusted(): boolean;
  save(work: () => Promise<void>): Promise<void>;
  checkDrafts(): void;
  relaunch(): void;
};

function matches(a: Root, b: { id?: string; volumeId?: string }) {
  return a.id === b.id && a.volumeId === b.volumeId;
}

export function failure(error: unknown): LibraryResult {
  const e = error as { problem?: LibraryResult['error']; code?: string; receipt?: Record<string, string> };
  if (e.receipt) return { error: 'tools', tools: ['cli', 'mcp'].filter(tool =>
    ['modified', 'failed'].includes(e.receipt![tool])).map(tool => tool.toUpperCase()) };
  if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(e.code ?? '')) return { error: 'writable' };
  if (e.code === 'ENOENT') return { error: 'replaced' };
  if (e.code === 'library_busy') return { error: 'busy' };
  if (['library_missing', 'library_replaced', 'library_stale'].includes(e.code ?? '')) return { error: 'replaced' };
  return { error: e.problem ?? 'failed' };
}

// Read only metadata and registrations. Never call ensureRoot on an offline
// target, and count offline links even when the remote directory can't open.
export async function inventory(dir: string) {
  const ids = new Set<string>();
  const valid = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const project = path.join(dir, entry.name);
      const file = path.join(project, 'project.json');
      try {
        if (!(await lstat(file)).isFile()) problem('list');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const meta = await readProjectFile('project', file);
      if (!valid(meta.id) || entry.name !== meta.id || ids.has(meta.id)) problem('list');
      for (const ref of meta.canvases ?? []) {
        const canvas = path.resolve(project, ref.file);
        if (!isLibraryPath(project, canvas) || !(await lstat(canvas)).isFile()) problem('list');
      }
      ids.add(meta.id);
    }
    const records = await readRegistry(path.join(dir, '.linked-projects.json'), valid, () => problem('list'));
    const projects = ids.size;
    for (const link of records) {
      if (ids.has(link.id) || overlaps(link.rootDir, dir)) problem('list');
      ids.add(link.id);
    }
    const digest = createHash('sha256').update(JSON.stringify([[...ids].sort(), records, entries.map(entry => entry.name).sort()])).digest('hex');
    return { projects, links: records.length, records, digest };
  } catch {
    problem('list');
  }
}

export async function preflight(location: ProjectsLocation, dir: string, options: Pick<Options, 'env' | 'detect' | 'protectedDirs'>) {
  const source = verifyLibrary(location) ?? identifyLibrary(location.dir);
  await checkDisk(dir, options.env, options.detect);
  const target = identifyLibrary(dir);
  if (!sameProjectRoot(target.path, dir) || dir.trim() !== dir || /[\r\n]/.test(dir)) problem('unknown');
  if (overlaps(dir, location.dir) || matches(source, target)) problem('nested');
  if (options.protectedDirs.some(root => overlaps(root, dir))) problem('protected');
  const known = location.knownRoots.find(root => sameProjectRoot(root.path, dir));
  if (known && !matches(target, known)) problem('replaced');
  if (location.knownRoots.some(root => root !== known && (overlaps(root.path, dir) || matches(target, root)))) problem('nested');
  for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    try {
      if (await lstat(path.join(parent, 'project.json'))) problem('nested');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const current = await inventory(location.dir);
  if (current.records.some(record => overlaps(dir, record.rootDir))) problem('nested');
  if (!known && (await readdir(dir)).length) problem('nonempty');
  const next = await inventory(dir);
  if (next.records.some(record => overlaps(location.dir, record.rootDir))) problem('nested');
  await probe(dir);
  return { source, target, current, next };
}

type Selection = Awaited<ReturnType<typeof preflight>> & { plan: LibraryPlan; retryOnly?: boolean; trusted(): boolean };
const selections = new WeakMap<object, Selection>();

export async function manageLibrary(location: ProjectsLocation, owner: object, value: unknown, options: Options): Promise<LibraryResult> {
  const { trusted } = options;
  try {
    if (!trusted() || !libraryCommand(value)) problem('failed');
    const { dir, source } = location;
    const previous = location.knownRoots.at(-1)?.path;
    if (value.action === 'info') {
      verifyLibrary(location);
      // fail-open: a failed space query must not hide the effective path.
      const free = await statfs(dir).then(s => s.bavail * s.bsize, () => undefined);
      return { info: { dir, source, previous, free } };
    }
    if (source !== 'default' && source !== 'config') problem('failed');
    const selection = selections.get(owner);
    selections.delete(owner);
    if (value.action === 'retry') {
      if (!selection?.retryOnly || !selection.trusted() || selection.plan.id !== value.id) problem('failed');
    } else if ('id' in value) {
      if (!selection || selection.retryOnly || selection.plan.id !== value.id || !selection.trusted()) problem('failed');
      if (value.action === 'cancel') return {};
      let saved = false;
      const execute = async () => {
        const check = () => {
          if (!trusted() || !selection.trusted()) problem('failed');
          options.checkDrafts();
        };
        check();
        await commitProjectsLocation(location, selection.target, {
          ...options,
          restart: {
            check,
            async validate() {
              const fresh = await preflight(location, selection.target.path, options);
              if (!matches(fresh.source, selection.source) || !matches(fresh.target, selection.target) ||
                  fresh.current.digest !== selection.current.digest || fresh.next.digest !== selection.next.digest) problem('replaced');
              return fresh.next.digest;
            },
            relaunch() {
              try { options.relaunch(); } catch { problem('restart'); }
            },
          },
        });
        saved = true;
      };
      try {
        await options.save(execute);
      } catch (error) {
        // A retry issues a fresh plan, never replays an approved commit.
        if (failure(error).error === 'tools' && trusted()) {
          const id = randomUUID();
          selections.set(owner, { ...selection, retryOnly: true, plan: { ...selection.plan, id }, trusted });
          return { ...failure(error), retry: id };
        }
        throw error;
      }
      return saved ? {} : { error: 'drafts' };
    }
    const picked = value.action === 'retry' ? selection?.target.path
      : value.action === 'back' ? previous : await options.pick();
    if (!picked || !trusted()) return {};
    if (value.action === 'retry' && selection && !matches(identifyLibrary(picked), selection.target)) problem('replaced');
    const result = await preflight(location, picked, options);
    if (!trusted()) return {};
    const plan = { id: randomUUID(), from: dir, to: result.target.path, projects: result.current.projects, links: result.current.links };
    selections.set(owner, { ...result, plan, trusted });
    return { plan };
  } catch (error) {
    return failure(error);
  }
}

export function recoverySource(file: string) {
  const current = readPreference(file, true);
  if (current?.ok) return current;
  if (!current || !['recovery_required', 'corrupt_config', 'invalid_config'].includes(current.errorCode)) return;
  const previous = readPreference(file + '.previous');
  if (previous?.ok) return previous;
}

export async function repair(file: string, env: NodeJS.ProcessEnv, mode: 'back' | 'locate' | 'finish', picked?: string, detect = diskType) {
  const saved = recoverySource(file);
  if (!saved) problem('replaced');
  const action = mode === 'back' && saved.configPath !== file ? 'locate' : mode;
  const dir = mode === 'locate' ? picked : action === 'back' ? saved.knownRoots.at(-1)?.path : saved.dir;
  if (!dir) problem('replaced');
  if (action !== 'finish') await checkDisk(dir, env, detect);
  if (action === 'locate' && saved.knownRoots.some(root => overlaps(root.path, dir))) problem('nested');
  const target = identifyLibrary(dir);
  if (!sameProjectRoot(dir, target.path)) problem('replaced');
  return recoverLocation(saved, target, file, env, async () => {
    const list = await inventory(dir);
    await probe(dir);
    return list.digest;
  }, action);
}

export async function prepareLibrary(file: string, env: NodeJS.ProcessEnv) {
  const saved = readPreference(file, true);
  if (!saved?.ok) problem('replaced');
  if (saved.pendingList !== undefined) await repair(file, env, 'finish');
  const ready = readPreference(file);
  if (!ready?.ok) problem('replaced');
  verifyLibrary(ready);
  return ready;
}

// Only an unready first boot may roll back, never a later disconnect. Both
// identities and the just-verified list must still match under the gates.
export async function rollbackLaunch(location: ProjectsLocation, digest: string, env: NodeJS.ProcessEnv) {
  const previous = location.knownRoots.at(-1);
  if (!previous) problem('replaced');
  const target = identifyLibrary(previous.path);
  if (!sameProjectRoot(previous.path, target.path)) problem('replaced');
  return recoverLocation(location, target, location.configPath, env, async () => {
    verifyLibrary(location);
    if ((await inventory(location.dir)).digest !== digest) problem('replaced');
    const list = await inventory(target.path);
    await probe(target.path);
    return list.digest;
  }, 'back');
}
