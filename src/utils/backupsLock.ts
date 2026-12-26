// The lock of the backups of the bot's files. Whoever restores, creates or deletes one of them holds it: the web panel,
// the automatic backups and rollback.js run by hand, which takes the same file with its own copy of
// ProcessLock's steps because it has to run without the compiled bot.

import * as fs from 'fs';
import { dataPath } from './dataRoot';
import { containerPath } from '../bot/internalSetup/utils/folderChain';
import { ProcessLock, type LockHolder } from '../bot/internalSetup/utils/processLock';

export type BackupsTask = 'rollback' | 'backup';
/** `held` names who holds the lock; `failed` says why it could not be taken, `full` that the disk has no room for it. */
export type BackupsLockAnswer =
  | { taken: true; release: () => void }
  | { taken: false; held: string }
  | { taken: false; failed: string; full: boolean };

const UNPARSABLE_STALE_MS = 10_000;
const TAKEOVER_STALE_MS = 5_000;

let task: BackupsTask = 'backup';
const lockPath = dataPath('backups', '.rollback.lock');
const lock = new ProcessLock({
  lockPath,
  takeoverPath: `${lockPath}.takeover`,
  unparsableStaleMs: UNPARSABLE_STALE_MS,
  takeoverStaleMs: TAKEOVER_STALE_MS,
  extra: () => ({ role: task }),
});

function holderWords(holder: LockHolder | null): string {
  if (holder?.role === 'rollback') return 'Another rollback is running';
  if (holder?.role === 'backup') return "A backup of the bot's files is being created or deleted";
  return 'Another rollback or change of the backups may be beginning';
}

const notWritten = (errno: string): BackupsLockAnswer =>
  ({ taken: false, failed: `${containerPath(lockPath)} could not be written (${errno})`, full: errno === 'ENOSPC' || errno === 'EDQUOT' });

export function takeBackupsLock(next: BackupsTask): BackupsLockAnswer {
  if (lock.depth === 0) task = next;
  try {
    fs.mkdirSync(dataPath('backups'), { recursive: true });
  } catch (error) {
    return notWritten(String((error as NodeJS.ErrnoException).code ?? error));
  }
  const take = lock.tryTake();
  switch (take.kind) {
    case 'held':
      return { taken: false, held: holderWords(take.holder) };
    case 'contended':
      return { taken: false, held: holderWords(null) };
    case 'unreadable':
      return { taken: false, failed: `can't confirm that no other rollback runs: ${containerPath(lockPath)} could not be read (${take.errno})`, full: false };
    case 'unwritable':
      return notWritten(take.errno);
    case 'taken': {
      let released = false;
      return {
        taken: true,
        release: () => {
          if (released) return;
          released = true;
          const errno = lock.release();
          if (errno !== null) console.error(`[Backup] Could not remove ${containerPath(lockPath)} (${errno}). It still names this process, so rollback.js run by hand is refused until the container restarts.`);
        },
      };
    }
  }
}
