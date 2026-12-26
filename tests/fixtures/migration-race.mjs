import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import { getEnvironmentData, isMainThread, setEnvironmentData, workerData } from 'node:worker_threads';

if (isMainThread) {
  const fault = process.argv[3];
  setEnvironmentData('migrationFault', fault);
  if (fault === 'noSpace') mock.method(promises, 'statfs', async () => ({ bavail: 0, bsize: 4096 }));
  if (fault === 'cleanup') {
    const unlink = promises.unlink;
    mock.method(promises, 'unlink', file => {
      if (file.endsWith('.sqlite')) {
        fs.writeSync(1, 'cleanup');
        process.kill(process.pid, 'SIGKILL');
      }
      return unlink(file);
    });
  }
  syncBuiltinESMExports();
  if (fault === 'unwatched') mock.method(fs, 'watch', () => { throw new Error('Cannot watch'); });
} else {
  const fault = getEnvironmentData('migrationFault');
  const { source, target } = workerData.op;
  if (fault === 'tight') {
    // A 2 MiB file, 1 MiB reserve and 1 KiB receipt fit only after releasing the 4 KiB partial.
    mock.method(fs, 'statfsSync', () => ({
      bsize: 4096, bavail: 769 - Number(fs.existsSync(path.join(target.path, 'large.mp4'))),
    }));
  }
  if (workerData.action === 'check') {
    const open = fs.opendirSync;
    let passes = 0;
    mock.method(fs, 'opendirSync', dir => {
      if (dir === path.join(source.path, 'a', 'assets') && ++passes === 2) {
        // Both the target traversal and the source root directory read have already happened.
        if (fault === 'editTarget') fs.writeFileSync(path.join(target.path, 'b/assets/x'), 'changed');
        if (fault === 'addProject') {
          const project = path.join(path.dirname(source.path), 'new');
          fs.mkdirSync(project);
          fs.writeFileSync(path.join(project, 'project.json'), JSON.stringify({ id: 'new', name: 'new' }));
          fs.renameSync(project, path.join(source.path, 'new'));
        }
      }
      return open(dir);
    });
  }
}
