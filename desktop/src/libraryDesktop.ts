import { app, BrowserWindow, dialog, nativeTheme } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { API_ENV } from '../../shared/api-environment.ts';
import copy from '../../shared/library-text.json' with { type: 'json' };
import type { ProjectsLocation, resolveProjectsLocation } from '../../server/projects/location.ts';
import type { LibraryResult } from '../../shared/library-contract.ts';
import { desktopDrafts } from './canvasDrafts.ts';
import type { guardCanvasLeave } from './canvasLeave.ts';
import { resolveNativeLocale } from './i18n.ts';
import { libraryPage } from './libraryPage.ts';
import { readPersistedDesktopPreferences } from './preferences.ts';
import type { DesktopSidecarManager } from './sidecar.ts';
import type { initializeStorage } from './storageLayout.ts';

function service(root: string): Promise<typeof import('./libraryService.ts')> {
  const stage = app.isPackaged ? root : path.join(root, 'desktop', '.stage');
  return import(pathToFileURL(path.join(stage, 'desktop', 'src', 'libraryService.mjs')).href);
}

function relaunch() {
  app.relaunch();
  app.exit(0);
}

export async function libraryRequest(win: BrowserWindow, value: unknown, context: {
  appRoot: string; env: NodeJS.ProcessEnv; location: ProjectsLocation;
  storage: ReturnType<typeof initializeStorage>; sidecar: DesktopSidecarManager;
  afterCanvasSave: ReturnType<typeof guardCanvasLeave>;
  trusted(): boolean; prepare(): void; restore(): Promise<void>;
}) {
  const { env, location, storage, appRoot, sidecar, trusted } = context;
  const { paths } = storage;
  const api = await service(appRoot);
  return api.manageLibrary(location, win, value, {
    env, maintenance: storage.maintenance, trusted, sidecar, restore: context.restore,
    protectedDirs: [path.join(paths.home, '.opentv'), path.join(paths.home, '.opentv-library-locks'),
      path.join(paths.temp, 'opentv-vision-face-cluster-v1'), paths.profile, paths.cache, paths.logs, path.dirname(location.configPath), appRoot,
      path.dirname(process.execPath), ...(paths.updates ? [paths.updates.root] : [])],
    async pick() {
      const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? undefined : result.filePaths[0];
    },
    async save(work) {
      win.setEnabled(false);
      try {
        await context.afterCanvasSave('switch', work);
      } finally {
        if (!win.isDestroyed()) win.setEnabled(true);
      }
    },
    checkDrafts() {
      const db = desktopDrafts(paths.profile, API_ENV);
      try {
        if (db.hasDrafts()) throw Object.assign(new Error('Outstanding drafts'), { problem: 'drafts' });
      } finally {
        db.close();
      }
    },
    relaunch() { context.prepare(); relaunch(); },
  });
}

type Boot = { appRoot: string; env: NodeJS.ProcessEnv; configPath: string };

export async function failedLibraryStart(location: ProjectsLocation, digest: string | undefined, context: Boot) {
  const api = await service(context.appRoot);
  try {
    await api.prepareLibrary(location.configPath, context.env);
    if (!digest) return false;
    await api.rollbackLaunch(location, digest, context.env);
    const prefs = readPersistedDesktopPreferences({ configPath: context.configPath });
    const t = copy[resolveNativeLocale(prefs.locale ?? 'system', () => app.getLocale())];
    dialog.showErrorBox(t.recovery, t.restart);
    relaunch();
  } catch (error) {
    await showLibraryRecovery(location, context, api, api.failure(error));
  }
  return true;
}

export async function startLibrary(initial: ReturnType<typeof resolveProjectsLocation>, context: Boot,
  start: (location: ProjectsLocation, firstList?: string) => void) {
  const api = await service(context.appRoot);
  // Bootstrap waits for the normal pre-ready hooks. Recovery owns its own
  // window and must let Electron reach ready before asking for a locale.
  function recover(issue: LibraryResult) {
    void showLibraryRecovery(initial, context, api, issue).catch(() => {
      dialog.showErrorBox(copy['en-US'].recovery, copy['en-US'].failed);
      app.quit();
    });
  }
  if (initial.source === 'env') return recover({});
  const pending = api.recoverySource(initial.configPath)?.pendingList;
  let ready: ProjectsLocation;
  try {
    ready = await api.prepareLibrary(initial.configPath, context.env);
  } catch (error) {
    return recover(api.failure(error));
  }
  start(ready, pending);
}

async function showLibraryRecovery(initial: ReturnType<typeof resolveProjectsLocation>, context: Boot,
  api: Awaited<ReturnType<typeof service>>, issue: LibraryResult) {
  const { configPath: file } = initial;
  const { env, configPath } = context;
  const override = initial.source === 'env';
  await app.whenReady();
  const prefs = readPersistedDesktopPreferences({ configPath });
  const locale = resolveNativeLocale(prefs.locale ?? 'system', () => app.getLocale());
  const t = copy[locale];
  nativeTheme.themeSource = prefs.theme ?? 'system';
  const win = new BrowserWindow({
    width: 670, height: 440, title: t.recovery,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const saved = !override && api.recoverySource(file);
  const dir = saved && saved.activeId && saved.volumeId ? saved.dir : undefined;
  const back = saved ? saved.configPath !== file ? dir : saved.knownRoots.at(-1)?.path : undefined;
  const unchanged = () => {
    if (JSON.stringify(saved) !== JSON.stringify(api.recoverySource(file))) throw new Error('Library preference changed');
  };
  const render = () => win.loadURL('data:text/html;charset=utf-8,' +
    encodeURIComponent(libraryPage(locale, dir, back, issue, override, !!saved && saved.configPath !== file)));
  let busy = false;
  async function act(url: string) {
    if (busy || win.isDestroyed()) return;
    busy = true;
    try {
      if (url === 'https://library.invalid/retry') return relaunch();
      if (!saved || !dir) return;
      if (url === 'https://library.invalid/locate') {
        const choice = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
        if (choice.canceled || !choice.filePaths[0]) return;
        unchanged();
        await api.repair(file, env, 'locate', choice.filePaths[0]);
      } else if (url === 'https://library.invalid/back' && back) {
        const answer = await dialog.showMessageBox(win, {
          type: 'info', message: t.confirm, detail: back + '\n\n' + t.warning,
          buttons: [t.cancel, t.back], cancelId: 0, defaultId: 0,
        });
        if (answer.response !== 1) return;
        unchanged();
        await api.repair(file, env, 'back');
      } else return;
      relaunch();
    } catch (error) {
      issue = api.failure(error);
      if (!win.isDestroyed()) await render();
    } finally {
      busy = false;
    }
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-redirect', event => event.preventDefault());
  win.webContents.on('will-navigate', event => {
    event.preventDefault();
    void act(event.url);
  });
  win.on('close', event => { if (busy) event.preventDefault(); });
  win.once('closed', () => app.exit(0));
  await render();
}
