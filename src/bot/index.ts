// src/index.ts

// This file is the bot-child entrypoint. Mark the role so the payment-provider
// registry (and any future single-owner loop) knows to run tick / reconcile
// jobs here rather than in the parent web-UI process. When the web-UI forks
// us, this env var is already set by botManager; setting it here too makes
// standalone runs (directly node-executing this file) still correct.
process.env.BOT_PROCESS_ROLE = 'bot';

import { markWarnings } from '../utils/stderrLevel';

markWarnings();

// Register TypeScript path aliases (must be first)
import * as path from 'path';
import { registerAliasPaths } from '../aliasPaths';

if (process.env.NODE_ENV !== 'development') {
  const baseUrl = path.join(__dirname, '..');
  registerAliasPaths(baseUrl, '');
} else {
  registerAliasPaths(path.join(__dirname, '..', '..'), 'src/');
}

// Load environment variables
import 'dotenv/config';

import { beginStop, EXIT_DEPOSED, exitProcess, installStopHandler, stopAfterFailedStart } from './internalSetup/utils/dataManager';
import { setDiskRole } from './internalSetup/utils/folderChain';
import { configureWriterLock, onDeposed, releaseWriterLockAtExit, reportWriterStage, takeWriterLockForBoot } from './internalSetup/utils/writerLock';
import { setupAddressesIpc } from '../utils/databaseAddress';
import { setupMemoryIpc } from '../utils/memoryReading';

function watchDeposition(): void {
  onDeposed(holder => {
    reportWriterStage('deposed', { holder: { role: holder.role ?? null, pid: holder.pid } });
    // After every deposition listener of this synchronous run.
    void Promise.resolve().then(() => beginStop(EXIT_DEPOSED));
  });
}

// NB9 27 and 42: a standby takes no lock before it serves; it takes the lock at serve, then runs the normal boot's steps.
async function standbyBoot(): Promise<void> {
  setupAddressesIpc();
  setupMemoryIpc();
  installStopHandler();
  process.on('exit', () => releaseWriterLockAtExit());
  const { standbyMain } = await import('./internalSetup/fleet/standbyBoot');
  await standbyMain({
    takeLock: async () => {
      configureWriterLock('bot');
      await takeWriterLockForBoot();
      watchDeposition();
    },
  });
}

// Every writer of the data files runs after the writer lock is taken: clientInitializer loads only then.
async function boot(): Promise<void> {
  setDiskRole('bot');
  if (process.env.SMDB_RESHARD_STANDBY) return standbyBoot();
  configureWriterLock('bot');
  setupAddressesIpc();
  setupMemoryIpc();
  await takeWriterLockForBoot();
  installStopHandler();
  process.on('exit', () => releaseWriterLockAtExit());
  watchDeposition();
  const { main } = await import('./internalSetup/clientInitializer');
  main().catch(stopAfterFailedStart);
}

boot().catch(error => {
  console.error('[Main] The bot process could not start:', error);
  exitProcess(1);
});
