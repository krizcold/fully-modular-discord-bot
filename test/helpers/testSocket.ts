import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** A socket path no other test file uses: a named pipe on Windows, a file in a fresh temp folder elsewhere. */
export function testSocketPath(tag: string): string {
  const unique = `${tag}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\smdb-test-${unique}`;
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-sock-')), 'smdb.sock');
}
