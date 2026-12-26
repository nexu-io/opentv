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
    protectedDirs: [paths.profile, paths.cache, paths.logs, path.dirname(location.configPath), appRoot,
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

export async function startLibrary(initial: ReturnType<typeof resolveProjectsLocation>, context: {
  appRoot: string; env: NodeJS.ProcessEnv; configPath: string;
}, start: (location: ProjectsLocation) => void) {
  const { configPath: file } = initial;
  const { env, appRoot, configPath } = context;
  const api = await service(appRoot);
  const override = initial.source === 'env';
  let issue: LibraryResult = {};
  if (!override) {
    try {
      const location = await api.prepareLibrary(file, env);
      return start(location);
    } catch (error) {
      issue = api.failure(error);
    }
  }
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
  const render = () => win.loadURL('data:text/html;charset=utf-8,' +
    encodeURIComponent(libraryPage(locale, dir, back, issue, override)));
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
        await api.repair(file, env, 'locate', choice.filePaths[0]);
      } else if (url === 'https://library.invalid/back' && back) {
        const answer = await dialog.showMessageBox(win, {
          type: 'info', message: t.confirm, detail: back + '\n\n' + t.warning,
          buttons: [t.cancel, t.back], cancelId: 0, defaultId: 0,
        });
        if (answer.response !== 1) return;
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
  win.once('closed', () => app.quit());
  await render();
}
