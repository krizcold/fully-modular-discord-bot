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
