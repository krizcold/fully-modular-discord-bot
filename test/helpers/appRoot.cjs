// The rollback route and rollback.js write /app/custom, /app/build and /app/dist, absolute paths of the image. A
// test points them at a folder of its data root: `useAppRoot(root)` in the test's own process, or this file preloaded
// (node -r) into a child with SMDB_TEST_APP_ROOT set. Only paths under /app move; every other path is untouched.
// With `ignoreCase`, /app is a folder that ignores case and keeps the name an entry has when a file is renamed over it.
const fs = require('fs');
const path = require('path');
const { syncBuiltinESMExports } = require('module');

const SYNC = ['existsSync', 'mkdirSync', 'readdirSync', 'rmSync', 'lstatSync', 'statSync', 'unlinkSync', 'readFileSync', 'writeFileSync'];
const ASYNC = ['mkdir', 'readdir', 'rm', 'lstat', 'stat', 'unlink', 'readFile', 'writeFile'];

/** The path as a folder that ignores case opens it: each part under the name its folder lists. */
function asListed(root, p, readdir) {
  let dir = root;
  for (const part of path.relative(root, p).split(path.sep).filter(Boolean)) {
    let names = [];
    try {
      names = readdir(dir);
    } catch {
      // nothing is there yet
    }
    dir = path.join(dir, names.includes(part) ? part : names.find(name => name.toLowerCase() === part.toLowerCase()) ?? part);
  }
  return dir;
}

function mapper(root) {
  return p => {
    if (typeof p !== 'string') return p;
    const s = p.replace(/\\/g, '/');
    if (s !== '/app' && !s.startsWith('/app/')) return p;
    return path.join(root, s.slice('/app'.length));
  };
}

/** Moves every fs path under /app into `root`; answers the function that puts fs back. */
function useAppRoot(root, { ignoreCase = false } = {}) {
  const move = mapper(root);
  const readdir = fs.readdirSync;
  const map = p => {
    const moved = move(p);
    return ignoreCase && moved !== p ? asListed(root, moved, readdir) : moved;
  };
  const saved = [];
  const patch = (owner, name, args) => {
    const original = owner[name];
    saved.push([owner, name, original]);
    owner[name] = function (...a) {
      const given = a[1];
      for (let i = 0; i < args; i++) a[i] = map(a[i]);
      // An entry renamed to its own name in another case gets that name.
      if (args === 2 && a[0] === a[1]) a[1] = path.join(path.dirname(a[1]), path.basename(given));
      return original.apply(this, a);
    };
  };
  for (const name of SYNC) patch(fs, name, 1);
  patch(fs, 'copyFileSync', 2);
  patch(fs, 'renameSync', 2);
  for (const name of ASYNC) patch(fs.promises, name, 1);
  patch(fs.promises, 'cp', 2);
  patch(fs.promises, 'rename', 2);
  // src reads fs through `import * as fs`, which shows a replaced function only after this.
  syncBuiltinESMExports();
  return () => {
    for (const [owner, name, original] of saved.reverse()) owner[name] = original;
    syncBuiltinESMExports();
  };
}

if (process.env.SMDB_TEST_APP_ROOT) useAppRoot(process.env.SMDB_TEST_APP_ROOT);

module.exports = { useAppRoot };
