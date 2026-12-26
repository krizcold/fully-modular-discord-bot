// The git of slowGit.ts: it logs the call, waits as long as the test says, then hands the call to the real git. On
// Windows it runs inside a copy of node named git.exe that preloads this file; elsewhere as a script named git.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function run() {
  const plan = JSON.parse(fs.readFileSync(process.env.SMDB_SLOW_GIT, 'utf8'));
  // Node makes the first argument an absolute path, as if it named a script.
  const [first, ...rest] = process.argv.slice(process.platform === 'win32' ? 1 : 2);
  const args = [path.basename(first), ...rest];
  const log = what => fs.appendFileSync(plan.log, `${JSON.stringify({ what, verb: args[0], args, pid: process.pid, at: Date.now(), header: process.env.GIT_CONFIG_VALUE_0 ?? null })}\n`);
  log('start');
  const wait = plan.delayMs[args[0]] ?? 0;
  if (wait > 0) {
    if (args[0] === 'clone') {
      fs.mkdirSync(path.join(args[args.length - 1], '.git'), { recursive: true });
      fs.writeFileSync(path.join(args[args.length - 1], '.git', 'half'), 'half');
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    if (args[0] === 'clone') fs.rmSync(args[args.length - 1], { recursive: true, force: true });
  }
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const done = spawnSync(plan.real, args, { stdio: 'inherit', env });
  log('end');
  process.exit(done.status ?? 1);
}

if (process.platform !== 'win32' || path.basename(process.execPath).toLowerCase() === 'git.exe') run();
