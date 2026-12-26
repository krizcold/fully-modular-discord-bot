// A rollback replaces the bot's files, the installed App Store modules among them, and the web UI's App Store operations
// write the same modules and hand them to the bot process. A backup made beside it can hold files of both versions, and
// the deletion of a backup can take the files it restores. While one runs, the other is refused. A change of the backups
// also holds the lock file that rollback.js run by hand takes.

import { takeBackupsLock } from '../../utils/backupsLock';

export const ROLLBACK_RUNNING = "A rollback of the bot's files is running; try again once it has ended";

let rollback = false;
type OperationKind = 'store' | 'backup';
/** `failed`: nothing else runs, but the lock file could not be taken. */
export type OperationAnswer = { ok: true; end: () => void } | { ok: false; error: string; failed?: true };
const operations: Record<OperationKind, number> = { store: 0, backup: 0 };

export function setRollbackRunning(running: boolean): void {
  rollback = running;
}

/** The refusal of whatever may not run beside a rollback; null while none runs. */
export function rollbackRefusal(): string | null {
  return rollback ? ROLLBACK_RUNNING : null;
}

function operationStart(kind: OperationKind, release: () => void = () => undefined): OperationAnswer {
  const error = rollbackRefusal();
  if (error !== null) return { ok: false, error };
  operations[kind] += 1;
  let ended = false;
  return {
    ok: true,
    end: () => {
      if (ended) return;
      ended = true;
      operations[kind] -= 1;
      release();
    },
  };
}

/** An App Store install, update or uninstall of the web UI, from its first write until end() is called. */
export const storeOperationStart = () => operationStart('store');

function backupChangeStart(deletes: boolean): OperationAnswer {
  const error = rollbackRefusal();
  if (error !== null) return { ok: false, error };
  const lock = takeBackupsLock('backup');
  if (lock.taken) return operationStart('backup', lock.release);
  if ('held' in lock) return { ok: false, error: `${lock.held}; try again once it has ended` };
  // A deletion is what makes room on a full disk, where the lock file cannot be written.
  if (deletes && lock.full) return operationStart('backup');
  return { ok: false, error: `${lock.failed}, so nothing was changed`, failed: true };
}

/** The creation of a backup by the web UI, from its first write until end() is called. */
export const backupCreationStart = () => backupChangeStart(false);

/** The deletion of a backup by the web UI, until end() is called. */
export const backupDeletionStart = () => backupChangeStart(true);

export function storeOperationRunning(): boolean {
  return operations.store > 0;
}

export function backupOperationRunning(): boolean {
  return operations.backup > 0;
}
