/**
 * Module Auto-Update Scheduler
 *
 * When enabled via the "Auto-Update Modules" toggle in AppStore config,
 * periodically checks for module updates, downloads them, and hot-reloads
 * changed modules, all without restarting the bot.
 *
 * Config: /data/global/appstore/config.json → autoUpdate (boolean)
 * Default: disabled
 * Interval: 30 minutes
 */

import * as fs from 'fs';
import { Client } from 'discord.js';
import { dataPath } from '../../../utils/dataRoot';
import { getAppStoreManager } from './appStoreManager';
import { reloadModules } from './moduleReloader';
import { isMaintenanceGateClosed, runAcceptedOp } from './maintenanceGate';
import { stoppedServing } from './servingGate';
import { getNodeName } from '../fleet/nodeName';

const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let clientRef: Client | null = null;

/**
 * Read the autoUpdate flag from appstore config.
 */
function isAutoUpdateEnabled(): boolean {
  try {
    const configPath = dataPath('global', 'appstore', 'config.json');
    if (!fs.existsSync(configPath)) return false;
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return cfg.autoUpdate === true;
  } catch {
    return false;
  }
}

/**
 * Run a single check: look for module updates, download, and hot-reload.
 */
async function runModuleUpdateCheck(): Promise<void> {
  if (!clientRef) return;
  if (!isAutoUpdateEnabled()) return;

  try {
    const manager = getAppStoreManager();
    const installed = manager.getInstalledModules();
    if (installed.length === 0) return;

    // Check for updates (refreshes repos and compares each module's files)
    const checkResult = await manager.checkAllModulesForUpdates();
    if (!checkResult.success || checkResult.updatesAvailable === 0) return;

    // Files that did not load are not tried again by the timer until the repository's change.
    const modulesWithUpdates = checkResult.updates.filter(u => u.hasUpdate && !u.didNotLoad);
    if (modulesWithUpdates.length === 0) return;
    console.log(`[ModuleAutoUpdater] ${modulesWithUpdates.length} module update(s) available, downloading...`);

    // Download updates; on a Postgres bot each update is applied inside updateModule (NB6 decision 44)
    const updateResult = await manager.updateAllModules(true);
    for (const f of updateResult.failed) {
      if (!f.changedElsewhere) continue;
      const by = f.elsewhere?.by ?? null;
      const mine = by !== null && by === getNodeName();
      const where = mine ? 'this machine' : 'another machine';
      const change = f.elsewhere ?? { kind: 'module' as const, by };
      if (change.kind === 'other') console.log(`[ModuleAutoUpdater] ${f.moduleName} was not updated: the installed modules changed on ${where} meanwhile; the next check tries again`);
      else if (change.kind === 'unread') console.log(`[ModuleAutoUpdater] ${f.moduleName} was not updated: installed.json changed on ${where} meanwhile, and this machine could not read the new list (${change.error})`);
      else if (change.kind === 'removed') console.log(`[ModuleAutoUpdater] ${f.moduleName} was not updated: it was uninstalled on ${mine || by === null ? where : by} meanwhile`);
      else console.log(`[ModuleAutoUpdater] ${f.moduleName} was updated on ${where} meanwhile; applying that version`);
    }
    const applied = updateResult.updated.filter(u => u.applied);
    for (const u of applied) {
      if (u.applied!.text) console.warn(`[ModuleAutoUpdater] ${u.applied!.text}`);
    }
    const loaded = applied.filter(u => u.applied!.outcome === 'applied').length;
    if (loaded > 0) console.log(`[ModuleAutoUpdater] Hot-reloaded ${loaded} module(s)`);

    const updatedNames = updateResult.updated.filter(u => !u.applied).map(u => u.moduleName);
    if (updatedNames.length === 0) return;
    console.log(`[ModuleAutoUpdater] Downloaded: ${updatedNames.join(', ')}. Hot-reloading...`);

    // Hot-reload the updated modules
    const reloadResult = await reloadModules(clientRef, updatedNames);
    if (reloadResult.success) {
      const unconfirmed = new Set(updateResult.updated.filter(u => !u.applied && u.listUnconfirmed).map(u => u.moduleName));
      const confirmed = reloadResult.reloaded.filter(name => !unconfirmed.has(name)).length;
      if (confirmed > 0) console.log(`[ModuleAutoUpdater] Hot-reloaded ${confirmed} module(s) in ${reloadResult.totalDuration}ms`);
    } else {
      console.error(`[ModuleAutoUpdater] Reload partial: ${reloadResult.reloaded.length} OK, ${reloadResult.failed.length} failed`);
      for (const f of reloadResult.failed) {
        console.error(`[ModuleAutoUpdater]   Failed: ${f.moduleName}: ${f.error}`);
      }
    }
    for (const u of updateResult.updated) if (!u.applied && u.listUnconfirmed) console.error(`[ModuleAutoUpdater] ${u.listUnconfirmed}`);
  } catch (error) {
    console.error('[ModuleAutoUpdater] Error during auto-update check:', error);
  }
}

/**
 * Start the module auto-update scheduler.
 * Must be called after the Discord client is ready.
 */
export function startModuleAutoUpdater(client: Client): void {
  if (intervalHandle) return;

  clientRef = client;
  console.log(`[ModuleAutoUpdater] Started (interval: ${CHECK_INTERVAL_MS / 1000 / 60}min, enabled: ${isAutoUpdateEnabled()})`);

  intervalHandle = setInterval(() => {
    if (isMaintenanceGateClosed() || stoppedServing()) return;
    runAcceptedOp(runModuleUpdateCheck).catch(err => {
      console.error('[ModuleAutoUpdater] Tick error:', err);
    });
  }, CHECK_INTERVAL_MS);
}

/**
 * Stop the module auto-update scheduler.
 */
export function stopModuleAutoUpdater(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    clientRef = null;
    console.log('[ModuleAutoUpdater] Stopped');
  }
}
