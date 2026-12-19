// src/webui/socketPath.ts

import { createHash } from 'crypto';
import * as path from 'path';

// The package root, the same from src/webui, dist/webui and /app/dist/webui (as BUILT_DIR in frontendBuild.ts).
export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

/** Linux's sun_path holds 108 bytes with the closing NUL. */
export const SOCKET_PATH_MAX_BYTES = 107;

/** Where the web process serves the owner API and smdb finds it: SMDB_SOCKET, else a pipe on Windows, else <root>/run. */
export function socketPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const chosen = (env.SMDB_SOCKET || '').trim();
  if (chosen) return chosen;
  if (platform === 'win32') {
    return `\\\\.\\pipe\\smdb-${createHash('sha256').update(PACKAGE_ROOT).digest('hex').slice(0, 12)}`;
  }
  return path.join(PACKAGE_ROOT, 'run', 'smdb.sock');
}
