import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { run } from 'node:test';
import { spec, tap } from 'node:test/reporters';

// `node --test` sorts its files alphabetically. This starts them in the order given.
const { files, tapFile, skip, ...options } = JSON.parse(process.argv[2]);
const events = run({
  ...options,
  files: files.map(file => resolve(file)),
  execArgv: ['--test-force-exit', ...skip.map(pattern => '--test-skip-pattern=' + pattern)],
});
events.on('test:summary', ({ success }) => {
  if (!success) process.exitCode = 1;
});
events.compose(new spec()).pipe(process.stdout);
if (tapFile) events.compose(tap).pipe(createWriteStream(tapFile));
