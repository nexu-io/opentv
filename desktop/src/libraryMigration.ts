import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { identifyLibrary, withLibraryMaintenance } from '../../server/projects/library-lock.ts';
import { sameProjectRoot, type ProjectsLocation } from '../../server/projects/location.ts';
import { overlaps, probe } from './libraryDisk.ts';
import { checkDestination, inventory, type Options } from './libraryService.ts';
import { commitProjectsLocation } from './projectsLocation.ts';
import { checkAttributes } from './migrationAttributes.ts';
import { identity, syncDirectory } from './migrationFiles.ts';
import { issue, stop, type Issue, type Operation, type Plan, type Progress, type Report, type Root, type Run } from './migrationTypes.ts';

type Context = Omit<Options, 'pick'> & { progress?(value: Progress): void };
type Ticket = Operation & { journalId: string };
type Result = { status: 'pendingRestart' | 'abandoned' | 'cancelled' | 'failed'; problems: Issue[]; reused?: number };

async function worker(action: Run['action'], op: Operation, context?: Pick<Context, 'signal' | 'progress'>, journal?: string) {
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const cancel = () => Atomics.store(cancelled, 0, 1);
  context?.signal?.throwIfAborted();
  const url = new URL(import.meta.url.endsWith('.ts') ? './migrationWorker.ts' : '../desktop/src/migrationWorker.mjs', import.meta.url);
  const thread = new Worker(url, { workerData: { action, op, journal, cancelled } satisfies Run });
  context?.signal?.addEventListener('abort', cancel);
  try {
    return await new Promise<Report>((resolve, reject) => {
      let report: Report | undefined;
      let error: unknown;
      thread.on('message', (msg: { progress?: Progress; problem?: Issue; result?: Report }) => {
        if (msg.progress) {
          try { context?.progress?.(msg.progress); } catch (e) { error = e; cancel(); }
        }
        if (msg.problem) error ??= msg.problem;
        if (msg.result) report = msg.result;
      });
      thread.on('error', e => { error = e; });
      // Keep both maintenance gates until no worker can still write.
      thread.on('exit', code => {
        if (error || code || !report) reject(error ?? new Error('Copy worker exited'));
        else resolve(report);
      });
    });
  } finally { context?.signal?.removeEventListener('abort', cancel); }
}

function ticketFile(location: ProjectsLocation, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) stop('invalid');
  return location.configPath + '.copy-' + id;
}
function manifest(op: Operation) {
  return path.join(path.dirname(op.target.path), '.opentv-copy-' + op.id + '.sqlite');
}

async function createTicket(location: ProjectsLocation, op: Operation) {
  const file = ticketFile(location, op.id);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const journal = await open(manifest(op), 'wx', 0o600);
  try {
    const ticket: Ticket = { ...op, journalId: identity(await journal.stat({ bigint: true })) };
    await journal.sync();
    syncDirectory(path.dirname(manifest(op)));
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(ticket));
      await handle.sync();
      syncDirectory(path.dirname(file));
    } finally { await handle.close(); }
    return ticket;
  } finally { await journal.close(); }
}

async function readTicket(location: ProjectsLocation, id: string) {
  const file = ticketFile(location, id);
  if (!(await lstat(file)).isFile()) stop('invalid');
  const op: Ticket = JSON.parse(await readFile(file, 'utf8'));
  if (op.id !== id) stop('invalid');
  return op;
}

async function checkJournal(op: Ticket) {
  const stat = await lstat(manifest(op), { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== op.journalId) stop('replaced');
  return manifest(op);
}

async function cleanup(location: ProjectsLocation, op: Ticket) {
  await unlink(await checkJournal(op));
  await unlink(ticketFile(location, op.id));
}

function match(expected: Root, actual: Root) {
  if (expected.id !== actual.id || expected.volumeId !== actual.volumeId ||
      !sameProjectRoot(expected.path, actual.path)) stop('replaced');
}

async function destination(location: ProjectsLocation, dir: string, context: Context, empty: boolean) {
  if (!context.trusted() || !['config', 'default'].includes(location.source)) stop('invalid');
  const { source, target, known } = await checkDestination(location, dir, context);
  if (!sameProjectRoot(source.path, location.dir)) stop('unsupported');
  if (known || overlaps(source.path, target.path) || overlaps(source.path, location.configPath)) stop('nested');
  if (empty) {
    const folder = await opendir(dir);
    try { if (await folder.read()) stop('nonempty'); } finally { await folder.close(); }
  }
  return { source, target };
}

export function migration(location: ProjectsLocation, context: Context) {
  let selected: Operation | undefined;
  function check() {
    if (!context.trusted()) stop('invalid');
    if (context.signal?.aborted) stop('cancelled');
    context.checkDrafts();
  }
  async function plan(dir: string): Promise<Plan> {
    selected = undefined;
    const id = randomUUID();
    try {
      check();
      const roots = await destination(location, dir, context, true);
      const op = { id, ...roots, revision: location.revision, stamp: '', bytes: 0 };
      const result = await worker('plan', op, context);
      if (!result.plan.problems.length) {
        check();
        await checkAttributes(op.source.path, context.env, context.signal);
        await probe(dir);
        selected = { ...op, stamp: result.stamp, bytes: result.plan.bytes };
      }
      return result.plan;
    } catch (error) {
      return { id, from: location.dir, to: dir, projects: 0, links: 0, files: 0, bytes: 0,
        required: 0, free: 0, problems: [issue(error)] };
    }
  }
  async function execute(action: 'start' | 'resume' | 'abandon', id: string): Promise<Result> {
    try {
      const op = action === 'start' ? selected : await readTicket(location, id);
      if (!op || op.id !== id) stop('stale');
      if (location.revision !== op.revision) {
        const previous = await copyResult(location);
        if (previous?.copy !== id || previous.result !== 'rolledBack') stop('stale');
      }
      selected = undefined;
      async function validate(operation: Operation) {
        const { source, target } = await destination(location, operation.target.path, context, action === 'start');
        match(operation.source, source);
        match(operation.target, target);
        const current = await inventory(source.path);
        if (current.records.some(r => overlaps(r.rootDir, target.path))) stop('nested');
        return current;
      }
      if (action === 'abandon') {
        return await context.maintenance.run(() => withLibraryMaintenance([op.target], {}, async () => {
          await validate(op);
          const ticket = await readTicket(location, id);
          const { plan } = await worker('abandon', op, context, await checkJournal(ticket));
          await cleanup(location, ticket);
          return { status: 'abandoned' as const, problems: plan.problems };
        }));
      }
      check();
      let reused: number | undefined;
      await context.save(async () => {
        context.progress?.({ phase: 'stopping', bytes: 0, total: op.bytes, reused: 0 });
        await commitProjectsLocation(location, op.target, {
          ...context,
          restart: {
            check,
            async validate() {
              const current = await validate(op);
              await checkAttributes(op.source.path, context.env, context.signal);
              const ticket = action === 'start' ? await createTicket(location, op) : await readTicket(location, id);
              const result = await worker('copy', op, context, await checkJournal(ticket));
              reused = result.reused;
              check();
              context.progress?.({ phase: 'switching', bytes: op.bytes, total: op.bytes, reused: result.reused });
              const next = await inventory(op.target.path);
              if (next.digest !== current.digest) stop('list');
              return ['copy', id, next.digest, result.stamp].join(':');
            },
            relaunch() {
              check();
              context.progress?.({ phase: 'restarting', bytes: op.bytes, total: op.bytes, reused: reused ?? 0 });
              check();
              context.relaunch();
            },
          },
        });
      });
      if (reused === undefined) stop('drafts');
      return { status: 'pendingRestart', problems: [], reused };
    } catch (error) {
      if (context.signal?.aborted) return { status: 'cancelled', problems: [] };
      return { status: 'failed', problems: [issue(error)] };
    }
  }
  return { plan, execute };
}

export async function copyResult(location: ProjectsLocation) {
  if (location.source !== 'config' || location.pendingList) return;
  const { revision, lastStatus } = JSON.parse(await readFile(location.configPath, 'utf8'));
  if (revision === location.revision && typeof lastStatus?.copy === 'string' &&
      (lastStatus.result === 'rolledBack' || lastStatus.result === 'completed')) {
    return { copy: lastStatus.copy as string, result: lastStatus.result as 'completed' | 'rolledBack' };
  }
}

export async function pendingCopies(location: ProjectsLocation) {
  const files = await opendir(path.dirname(location.configPath)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!files) return [];
  const prefix = path.basename(location.configPath) + '.copy-';
  const result: string[] = [];
  for await (const file of files) {
    if (file.isFile() && file.name.startsWith(prefix)) result.push(file.name.slice(prefix.length));
  }
  return result;
}

export async function restartDigest(saved: ProjectsLocation, dir: string, list: string, action: 'reopen' | 'check') {
  const id = saved.pendingList!.split(':')[1];
  const op = await readTicket(saved, id);
  match(op.target, identifyLibrary(dir));
  match(op.source, identifyLibrary(op.source.path));
  const report = await worker(action, op, undefined, await checkJournal(op));
  return ['copy', id, list, report.stamp].join(':');
}

export async function finished(saved: ProjectsLocation) {
  const op = await readTicket(saved, saved.pendingList!.split(':')[1]);
  await cleanup(saved, op);
}
