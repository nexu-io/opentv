import timers from 'node:timers/promises';
import type { DesktopSidecarManager } from './sidecar.ts';

type Manager = { readonly intentionalStop?: boolean } & Pick<DesktopSidecarManager, 'start' | 'stop' | 'onUnexpectedExit' | 'healthy' | 'isRunning' | 'reportReady'>;
type Started = Awaited<ReturnType<Manager['start']>>;

export function superviseSidecar(manager: Manager, events: {
  offline(reason: 'exit' | 'health'): void;
  recovered(url: string): void;
  exhausted(): void;
}) {
  const shutdown = new AbortController();
  let current: Started | undefined;
  let pending: Promise<Started | undefined> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts: number[] = [];
  let misses = 0;
  let paused = false;
  let healthOutage = false;
  let generation = 0;

  function scheduleProbe(id: number) {
    timer = setTimeout(async () => {
      const healthy = await manager.healthy();
      // A late response from a dead child must not affect its replacement.
      if (!current || generation !== id) return;
      misses = healthy || manager.intentionalStop ? 0 : misses + 1;
      if (misses >= 3) recover('health');
      else scheduleProbe(id);
    }, 15_000);
    timer.unref();
  }

  function delay(ms: number) {
    return timers.setTimeout(ms, undefined, { signal: shutdown.signal }).catch(() => {});
  }

  async function launch(mode: 'initial' | 'restart' | 'retry'): Promise<Started | undefined> {
    const id = ++generation;
    const cancelled = () => shutdown.signal.aborted || id !== generation;
    const restarting = mode === 'restart';
    let failures = 0;
    while (!cancelled()) {
      if (restarting) {
        // Also cap consecutive failed boots. Each slow boot can outlast the window.
        const now = Date.now();
        attempts = attempts.filter(at => now - at < 60_000);
        if (failures >= 3 || attempts.length >= 3) break;
        await delay(1_000 * 2 ** Math.max(failures, attempts.length));
        if (cancelled()) return;
        attempts.push(Date.now());
      }
      let started: Started;
      try {
        started = await manager.start(shutdown.signal);
        if (cancelled()) return;
        if (started.managed && !manager.isRunning()) throw new Error('Exited during startup');
      } catch (error) {
        if (cancelled()) return;
        // Preserve the original startup error for launch-stage classification.
        if (mode === 'initial') {
          paused = true;
          throw error;
        }
        console.warn('[opentv-sidecar] startup failed');
        if (!restarting) break;
        failures++;
        continue;
      }
      // IPC readiness alone cannot close an HTTP outage. Keep failed
      // replacements in this launch's budget even across slow probes.
      if (healthOutage && started.managed) {
        let healthy = false;
        for (let i = 0; i < 3; i++) {
          if (i) await delay(15_000);
          if (cancelled() || manager.intentionalStop) return;
          if (!manager.isRunning()) break;
          healthy = await manager.healthy();
          if (cancelled() || manager.intentionalStop) return;
          if (healthy || !manager.isRunning()) break;
        }
        if (!healthy || !manager.isRunning()) {
          try {
            await manager.stop();
          } catch {
            break;
          }
          if (!restarting) break;
          failures++;
          continue;
        }
        healthOutage = false;
      }
      current = started;
      misses = 0;
      if (started.managed) {
        manager.reportReady?.();
        scheduleProbe(id);
      }
      if (restarting) events.recovered(started.appUrl);
      return started;
    }
    if (!cancelled()) pause();
  }

  function pause() {
    if (shutdown.signal.aborted) return;
    paused = true;
    events.exhausted();
  }

  function recover(reason: 'exit' | 'health') {
    if (!current?.managed || shutdown.signal.aborted) return;
    current = undefined;
    clearTimeout(timer);
    healthOutage = reason === 'health';
    events.offline(reason);
    // Do not spawn over a process that could still be writing to the same store.
    pending = manager.stop().then(() => launch('restart'), () => {
      pause();
      return undefined;
    });
  }
  manager.onUnexpectedExit = () => recover('exit');

  return {
    get url() { return current?.appUrl; },
    get paused() { return paused; },
    start() {
      return pending ??= launch('initial');
    },
    async retry() {
      if (!paused || shutdown.signal.aborted) return pending;
      paused = false;
      attempts = [];
      pending = launch('retry');
      return pending;
    },
    async restore() {
      if (shutdown.signal.aborted) return;
      clearTimeout(timer);
      current = undefined;
      pending = launch('retry');
      const started = await pending;
      if (!started) throw new Error('Service restore failed');
      // Let the original save guard release before a port change can
      // require a guarded reload of the existing renderer.
      setImmediate(() => { if (current === started) events.recovered(started.appUrl); });
    },
    async stop() {
      shutdown.abort();
      clearTimeout(timer);
      current = undefined;
      await manager.stop();
    },
  };
}
