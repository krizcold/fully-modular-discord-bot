import * as fs from 'fs';
import Module from 'module';
import * as path from 'path';

/**
 * Drops every file under the module's folder from require.cache and from Node's cache of resolved paths, so the next
 * import of one looks for it on the disk: `./helper` may be helper.js in one version and helper/index.js in the next.
 */
export function dropModuleFiles(modulePath: string): void {
  const folder = path.resolve(modulePath) + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(folder)) delete require.cache[key];
  }
  const resolved = (Module as unknown as { _pathCache?: Record<string, string> })._pathCache ?? {};
  for (const [request, file] of Object.entries(resolved)) {
    if (typeof file === 'string' && file.startsWith(folder)) delete resolved[request];
  }
}

/**
 * Reads the module's files once without blocking the event loop. The load then requires them in one go, and the first
 * read of a file the compiler has just written can take many times longer than the next (a virus scanner, a slow disk).
 */
export async function readAhead(modulePath: string): Promise<void> {
  try {
    for (const entry of await fs.promises.readdir(modulePath, { withFileTypes: true })) {
      const file = path.join(modulePath, entry.name);
      if (entry.isDirectory()) await readAhead(file);
      else if (/\.js(?:on)?$/.test(entry.name)) await fs.promises.readFile(file);
    }
  } catch { /* the load reads it again and says why it cannot */ }
}

/** The `main` each folder had when a load of this process first saw it; null for a folder with none. */
const firstMains = new Map<string, string | null>();

function mainOf(folder: string): string | null {
  try {
    const main = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'))?.main;
    return typeof main === 'string' && main !== '' ? main : null;
  } catch {
    return null;
  }
}

/** The file `require` takes for the folder by the `main` on the disk, as Node's tryPackage finds it; null for none. */
function mainFileOnDisk(folder: string, main: string | null): string | null {
  const withExtensions = (base: string) => Object.keys(require.extensions).map(ext => base + ext);
  const index = withExtensions(path.join(folder, 'index'));
  const named = main === null ? [] : [path.resolve(folder, main), ...withExtensions(path.resolve(folder, main)), ...withExtensions(path.resolve(folder, main, 'index'))];
  const found = [...named, ...index].find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  return found === undefined ? null : fs.realpathSync(found);
}

function mainFileOfNode(folder: string): string | null {
  try {
    return require.resolve(`${folder}/`);
  } catch {
    return null;
  }
}

/**
 * Called after a load: the folders of the module, relative to it, for which Node still takes the main file of an earlier
 * version. Node keeps each package.json it read, or found missing, until the process ends, and has no call to drop one.
 */
export function foldersWithOldMain(modulePath: string): string[] {
  const root = path.resolve(modulePath);
  const old: string[] = [];
  const walk = (folder: string): void => {
    const main = mainOf(folder);
    const first = firstMains.get(folder);
    if (first === undefined) firstMains.set(folder, main);
    // Node is asked only about a folder whose main changed: to ask makes it keep what it reads there.
    else if (first !== main) {
      if (mainFileOfNode(folder) === mainFileOnDisk(folder, main)) firstMains.set(folder, main);
      else old.push(path.relative(root, folder).split(path.sep).join('/'));
    }
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(folder, entry.name));
  };
  try {
    walk(root);
  } catch (error) {
    console.error(`[ModuleLoader] Could not check the package.json files in ${root}:`, error);
  }
  return old;
}
