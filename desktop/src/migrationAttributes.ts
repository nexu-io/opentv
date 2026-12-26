import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { stop } from './migrationTypes.ts';

const run = promisify(execFile);

// Node's lstat omits alternate streams, encryption, offline and most reparse attributes.
const windows = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = $env:OPENTV_PICKED_FOLDER
function Inspect($dir) {
  foreach ($name in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
    $item = Get-Item -Force -LiteralPath $name
    if ($item.Attributes -band 0x445400) { $name; exit }
    if ($item.PSIsContainer) { Inspect $name }
    elseif ((Get-Item -Force -LiteralPath $name -Stream '*' | Where-Object { $_.Stream -ne ':$DATA' })) { $name; exit }
  }
}
Inspect $root`;

const linux = `
import os, sys
def inspect(folder):
    with os.scandir(folder) as entries:
        for entry in entries:
            if os.listxattr(entry.path, follow_symlinks=False):
                print(entry.path)
                sys.exit(0)
            if entry.is_dir(follow_symlinks=False):
                inspect(entry.path)
inspect(sys.argv[1])`;

export async function checkAttributes(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const options = { windowsHide: true, signal, env: { ...env, OPENTV_PICKED_FOLDER: dir } };
  let result: string;
  try {
    if (process.platform === 'win32') {
      const shell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      result = (await run(shell, ['-NoProfile', '-NonInteractive', '-Command', windows], options)).stdout;
    } else if (process.platform === 'darwin') {
      result = (await run('/usr/bin/xattr', ['-rs', dir], options)).stdout;
    } else if (process.platform === 'linux') {
      result = (await run('/usr/bin/python3', ['-I', '-S', '-c', linux, dir], options)).stdout;
    } else return stop('attributes');
  } catch {
    stop(signal?.aborted ? 'cancelled' : 'attributes');
  }
  if (result.trim()) stop('attributes', path.relative(dir, result.split(/\r?\n/)[0]));
}
