import express, { Router, Request, Response } from 'express';
import * as path from 'path';
import * as fs from 'fs';
import type { BotManager, ModuleApplyAnswer } from '../botManager';
import type { PublishedChange } from '../../bot/internalSetup/utils/appStoreManager';
import { getSafetyManager } from '../../utils/updateSafety';
import { dataPath } from '../../utils/dataRoot';
import { resolveDataBackend } from '../../utils/envLoader';

import {
  checkForUpdates,
  triggerUpdate,
  readUpdateProgress,
  describeUpdateTrigger,
  getUpdaterType,
  checkForAllUpdates,
  triggerModuleUpdate,
  triggerAllModuleUpdates,
  describeBulkModuleUpdate,
  type BulkModuleUpdateResult
} from '../../updater';

/** The time a request takes to arrive makes the moment worked out from its `ago` too late by as much. */
const AGO_SLACK_MS = 5_000;

const COPY_OPTIONS = { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true } as const;

const MODULES_ONLY_TEXT = "This backup holds only App Store modules. This bot keeps its modules in its database, so nothing was restored; an install from the App Store takes only the version each module's repository holds now.";
const MODULES_KEPT_TEXT = "Rollback restored /app/custom. The App Store modules in this backup were not restored: this bot keeps its modules in its database, and an install from the App Store takes only the version each module's repository holds now. Please restart the bot.";
const ROLLBACK_CHILD_LEFT_TEXT = "The bot was told to stop, but its process did not end within 50 seconds, so no file was changed. Try again; if the process still does not end, restart the bot's container first.";
const ROLLBACK_EXITING_TEXT = 'The web panel is shutting down, so no file was changed. Run the rollback again once it is back.';

type BackupLookup = { status: 400 | 404; error: string } | { dir: string };

// Only a listed backup: a whole-number id naming a folder directly under the
// backups folder that holds its metadata.json.
function lookUpBackup(timestamp: string): BackupLookup {
  if (!/^\d+$/.test(timestamp)) return { status: 400, error: 'Invalid backup id' };
  const backupsDir = dataPath('backups');
  const dir = path.join(backupsDir, `backup-${timestamp}`);
  if (path.dirname(dir) !== backupsDir || !fs.existsSync(path.join(dir, 'metadata.json'))) {
    return { status: 404, error: 'Backup not found' };
  }
  return { dir };
}

async function emptyDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  for (const name of await fs.promises.readdir(dir)) {
    await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
  }
}

type Published = { published?: PublishedChange; applied?: unknown };

/** NB6 decisions 44 and 61: the change a stored update in the web UI hands to the bot's `module:apply`; none in the bot or on a JSON bot. */
const toApply = (result: Published): PublishedChange | null => (result.published && !result.applied ? result.published : null);

/** On a Postgres bot, a successful update that stored no version: the installed one is the repository's already. */
const nothingStored = (result: Published): boolean => resolveDataBackend() === 'postgres' && !result.published && !result.applied;

const nothingStoredText = (name: string, version: string | undefined): string => `${name} is already installed at version ${version}, so nothing was updated.`;

/** An update result as the route answers it: the staged folder and the writer stay inside the process. */
function shown<T extends Published>(result: T): Omit<T, 'published'> {
  const { published: _published, ...rest } = result;
  return rest;
}

/** The sentence, then each apply's text (decision 61), as sentences. */
function withTexts(head: string, texts: string[]): string {
  if (texts.length === 0) return head;
  return `${head.endsWith('.') ? head : `${head}.`} ${texts.join(' ')}`;
}

/** The bot child applies each stored update in turn (decision 44); its answers by module, for the routes' answers. */
async function applyEach(botManager: BotManager, updated: Array<Published & { moduleName: string }>): Promise<Array<ModuleApplyAnswer & { moduleName: string }>> {
  const answers: Array<ModuleApplyAnswer & { moduleName: string }> = [];
  for (const u of updated) {
    const change = toApply(u);
    if (change) answers.push({ moduleName: u.moduleName, ...(await botManager.applyModule(change)) });
  }
  return answers;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else total += (await fs.promises.lstat(full)).size;
  }
  return total;
}

export function createUpdateRouter(botManager: BotManager): Router {
  const router = Router();
  const safetyManager = getSafetyManager();

  /**
   * GET /api/update/status
   * Get update status and safety information
   */
  router.get('/status', (req: Request, res: Response) => {
    try {
      const safetyStatus = safetyManager.getStatus();
      const botStatus = botManager.getStatus();

      res.json({
        success: true,
        safety: safetyStatus,
        bot: botStatus
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  router.post('/check', async (req: Request, res: Response) => {
    try {
      const result = await checkForUpdates();

      res.json({
        ...result,
        updaterType: getUpdaterType()
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage,
        hasUpdates: false
      });
    }
  });

  router.post('/trigger', async (_req: Request, res: Response) => {
    try {
      const result = await triggerUpdate();

      res.json({
        success: result.success,
        outcome: result.outcome,
        updateId: result.updateId,
        since: result.since,
        ...(result.success ? { message: result.message } : { error: describeUpdateTrigger(result) })
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * GET /api/update/progress?id=&since=&ago=
   * Where an update stands, read from the manager at each call; without parameters, the last update
   */
  router.get('/progress', async (req: Request, res: Response) => {
    try {
      const { id, since, ago } = req.query;
      if (ago !== undefined && !(typeof ago === 'string' && /^\d+$/.test(ago))) {
        res.status(400).json({ success: false, error: 'ago must be the milliseconds since the update was requested' });
        return;
      }
      const requestedAt = ago !== undefined
        ? Date.now() - Number(ago) - AGO_SLACK_MS
        : typeof since === 'string' && since ? Number(since) : undefined;
      res.json({
        success: true,
        ...(await readUpdateProgress({
          id: typeof id === 'string' && id ? id : undefined,
          since: Number.isFinite(requestedAt) ? requestedAt : undefined
        }))
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  // ============================================================================
  // COMBINED UPDATE ENDPOINTS (Base Code + Modules)
  // ============================================================================

  /**
   * POST /api/update/check-all
   * Check for all updates (base code + modules)
   */
  router.post('/check-all', async (req: Request, res: Response) => {
    try {
      const result = await checkForAllUpdates();

      res.json({
        ...result,
        updaterType: getUpdaterType()
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/update/modules/:name
   * Update a specific module.
   */
  router.post('/modules/:name', async (req: Request, res: Response) => {
    try {
      const { name } = req.params;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Module name is required'
        });
      }

      const result = await triggerModuleUpdate(name);
      const change = result.success ? toApply(result) : null;

      if (change) {
        const answer = await botManager.applyModule(change);
        if (answer.outcome === 'failed') {
          res.json({ success: false, moduleName: result.moduleName, oldVersion: result.oldVersion, newVersion: result.newVersion, apply: answer, error: answer.text });
          return;
        }
        res.json({
          success: true,
          moduleName: result.moduleName,
          oldVersion: result.oldVersion,
          newVersion: result.newVersion,
          apply: answer,
          message: answer.text ?? `Module ${name} updated successfully from ${result.oldVersion} to ${result.newVersion}`
        });
      } else if (result.success && result.listUnconfirmed) {
        res.json({ success: false, moduleName: result.moduleName, oldVersion: result.oldVersion, newVersion: result.newVersion, error: result.listUnconfirmed });
      } else if (result.success) {
        res.json({
          success: true,
          moduleName: result.moduleName,
          oldVersion: result.oldVersion,
          newVersion: result.newVersion,
          message: nothingStored(result)
            ? nothingStoredText(name, result.newVersion)
            : `Module ${name} updated successfully from ${result.oldVersion} to ${result.newVersion}`
        });
      } else {
        res.json({
          success: false,
          moduleName: result.moduleName,
          error: result.error || 'Failed to update module'
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/update/modules
   * Update all modules with available updates
   */
  router.post('/modules', async (req: Request, res: Response) => {
    try {
      const result = await triggerAllModuleUpdates();
      const applies = await applyEach(botManager, result.updated);
      const texts = applies.map(a => a.text).filter((text): text is string => text !== null);

      res.json({
        success: result.success && applies.every(a => a.outcome !== 'failed'),
        totalAttempted: result.totalAttempted,
        totalUpdated: result.totalUpdated,
        updated: result.updated.map(shown),
        failed: result.failed,
        checkErrors: result.checkErrors,
        skipped: result.skipped,
        ...(applies.length > 0 ? { apply: applies } : {}),
        message: withTexts(describeBulkModuleUpdate(result), texts)
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  // ============================================================================
  // COMBINED UPDATE + HOT-RELOAD ENDPOINTS
  // ============================================================================

  /**
   * POST /api/update/modules-and-reload
   * Download module updates AND hot-reload them in one step.
   * Returns both the download results and the reload results.
   */
  router.post('/modules-and-reload', async (req: Request, res: Response) => {
    try {
      // Step 1: Download module updates via AppStoreManager
      const updateResult = await triggerAllModuleUpdates();
      const download = { ...updateResult, updated: updateResult.updated.map(shown) };

      if (updateResult.totalUpdated === 0) {
        res.json({
          success: updateResult.success,
          download,
          reload: null,
          message: updateResult.success
            ? 'No modules were updated; nothing to reload'
            : describeBulkModuleUpdate(updateResult)
        });
        return;
      }

      // On a Postgres bot the web UI's stored updates are applied by the bot child, with no reload (NB6 decisions 44, 61)
      const applies = await applyEach(botManager, updateResult.updated);
      if (applies.length > 0) {
        const reload = {
          success: applies.every(a => a.outcome === 'applied'),
          reloaded: applies.filter(a => a.outcome === 'applied').map(a => a.moduleName),
          failed: applies.filter(a => a.outcome !== 'applied').map(a => ({ moduleName: a.moduleName, error: a.text ?? a.outcome }))
        };
        res.json({
          success: updateResult.success && reload.success,
          download,
          reload,
          apply: applies,
          message: reload.success
            ? describeBulkModuleUpdate(updateResult, 'reloaded the updated module(s)')
            : withTexts(describeBulkModuleUpdate(updateResult), reload.failed.map(f => f.error))
        });
        return;
      }

      // Step 2: Hot-reload the updated modules
      const updatedNames = updateResult.updated.map(u => u.moduleName);
      const reloadResult = await botManager.reloadModules(updatedNames);

      res.json({
        success: updateResult.success && (reloadResult?.success !== false),
        download,
        reload: reloadResult,
        message: reloadResult?.success
          ? describeBulkModuleUpdate(updateResult, 'reloaded the updated module(s)')
          : describeBulkModuleUpdate(updateResult, 'reload had issues')
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  /**
   * POST /api/update/module-and-reload/:name
   * Download a single module update AND hot-reload it.
   */
  router.post('/module-and-reload/:name', async (req: Request, res: Response) => {
    try {
      const { name } = req.params;

      // Step 1: Download module update
      const updateResult = await triggerModuleUpdate(name);

      const download = shown(updateResult);

      if (!updateResult.success) {
        res.json({
          success: false,
          download,
          reload: null,
          error: updateResult.error || 'Failed to download module update'
        });
        return;
      }

      // On a Postgres bot the web UI's stored update is applied by the bot child, with no reload (NB6 decisions 44, 61)
      const change = toApply(updateResult);
      if (change) {
        const answer = await botManager.applyModule(change);
        const applied = answer.outcome === 'applied';
        res.json({
          success: applied,
          download,
          reload: null,
          apply: answer,
          message: applied ? `Updated and reloaded ${name}` : answer.text,
          ...(answer.outcome === 'failed' ? { error: answer.text } : {})
        });
        return;
      }

      if (nothingStored(updateResult)) {
        res.json({ success: true, download, reload: null, message: nothingStoredText(name, updateResult.newVersion) });
        return;
      }

      // Step 2: Hot-reload the module
      const reloadResult = await botManager.reloadModule(name);

      if (updateResult.listUnconfirmed) {
        res.json({ success: false, download, reload: reloadResult, error: updateResult.listUnconfirmed });
        return;
      }

      res.json({
        success: reloadResult?.success !== false,
        download,
        reload: reloadResult,
        message: reloadResult?.success
          ? `Updated and reloaded ${name}`
          : `Updated ${name} but reload failed: ${reloadResult?.error}`
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  // ============================================================================
  // MODULE HOT-RELOAD ENDPOINTS (standalone: reload without downloading)
  // ============================================================================

  /**
   * POST /api/update/reload/:name
   * Hot-reload a single module (no restart needed)
   */
  router.post('/reload/:name', async (req: Request, res: Response) => {
    try {
      const result = await botManager.reloadModule(req.params.name);
      res.json(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  /**
   * POST /api/update/reload
   * Hot-reload multiple modules (no restart needed)
   * Body: { moduleNames: string[] }
   */
  router.post('/reload', async (req: Request, res: Response) => {
    try {
      const { moduleNames } = req.body as { moduleNames?: string[] };
      if (!moduleNames || !Array.isArray(moduleNames) || moduleNames.length === 0) {
        res.status(400).json({ success: false, error: 'moduleNames array is required' });
        return;
      }
      const result = await botManager.reloadModules(moduleNames);
      res.json(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  /**
   * GET /api/update/loaded-modules
   * Get list of currently loaded modules from bot process
   */
  router.get('/loaded-modules', async (req: Request, res: Response) => {
    try {
      const result = await botManager.getLoadedModules();
      res.json(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  });

  /**
   * GET /api/update/backups
   * List available backups
   */
  router.get('/backups', (req: Request, res: Response) => {
    try {
      const backups = safetyManager.getBackups();

      res.json({
        success: true,
        backups
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/update/backup
   * Create a manual backup
   */
  router.post('/backup', async (req: Request, res: Response) => {
    try {
      const { description } = req.body;
      const timestamp = Date.now();
      const backupName = `backup-${timestamp}`;
      const backupPath = path.join(dataPath('backups'), backupName);

      fs.mkdirSync(backupPath, { recursive: true });

      if (fs.existsSync('/app/custom')) {
        await fs.promises.cp('/app/custom', path.join(backupPath, 'custom'), COPY_OPTIONS);
      }
      if (fs.existsSync(dataPath('appstore-modules'))) {
        await fs.promises.cp(dataPath('appstore-modules'), path.join(backupPath, 'appstore-modules'), COPY_OPTIONS);
      }

      let version = 'unknown';
      try {
        const packageJson = JSON.parse(fs.readFileSync('/app/package.json', 'utf8'));
        version = packageJson.version || 'unknown';
      } catch (e) {
        // ignore
      }

      // Create metadata
      const metadata = {
        timestamp,
        version,
        description: description || 'Manual backup',
        type: 'manual',
        size: 0  // Will be calculated
      };

      try {
        metadata.size = await dirSize(backupPath);
      } catch (e) {
        // Ignore
      }

      // Save metadata
      fs.writeFileSync(
        path.join(backupPath, 'metadata.json'),
        JSON.stringify(metadata, null, 2)
      );

      res.json({
        success: true,
        backup: metadata
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/update/rollback/:timestamp
   * Restore from backup
   */
  router.post('/rollback/:timestamp', async (req: Request, res: Response) => {
    try {
      const found = lookUpBackup(req.params.timestamp);
      if (!('dir' in found)) {
        res.status(found.status).json({ success: false, error: found.error });
        return;
      }
      const backupPath = found.dir;

      const backupCustom = path.join(backupPath, 'custom');
      const backupAppstore = path.join(backupPath, 'appstore-modules');
      const kinds = [backupCustom, backupAppstore].map(subdir => {
        try {
          return fs.lstatSync(subdir).isDirectory() ? 'dir' : 'other';
        } catch {
          return 'missing';
        }
      });
      if (kinds.includes('other')) {
        res.status(400).json({
          success: false,
          error: 'Backup is corrupted (custom or appstore-modules is not a plain folder)'
        });
        return;
      }
      if (!kinds.includes('dir')) {
        res.status(400).json({
          success: false,
          error: 'Backup is corrupted (missing custom and appstore-modules)'
        });
        return;
      }

      // NB6 decision 32: a Postgres bot keeps its modules in the database, so only /app/custom is restored.
      const modulesInDatabase = resolveDataBackend() === 'postgres';
      if (modulesInDatabase && kinds[0] !== 'dir') {
        res.status(409).json({ success: false, error: MODULES_ONLY_TEXT });
        return;
      }

      const rollback = await botManager.runRollback(async () => {
        if (kinds[0] === 'dir') {
          await emptyDir('/app/custom');
          await fs.promises.cp(backupCustom, '/app/custom', COPY_OPTIONS);
        }
        if (kinds[1] === 'dir' && !modulesInDatabase) {
          await emptyDir(dataPath('appstore-modules'));
          await fs.promises.cp(backupAppstore, dataPath('appstore-modules'), COPY_OPTIONS);
        }

        // Wipe ephemeral build outputs + the applied-version marker so the next
        // boot's buildId compare rebuilds /app/build and /app/dist from the
        // restored sources. Mirrors performRollback in rollback.js.
        await fs.promises.rm('/app/build', { recursive: true, force: true });
        await fs.promises.rm('/app/dist', { recursive: true, force: true });
        try {
          if (fs.existsSync(dataPath('applied-version.json'))) {
            fs.unlinkSync(dataPath('applied-version.json'));
          }
        } catch {
          // best-effort
        }
      });
      if (!rollback.ran) {
        if ('busy' in rollback) {
          res.status(409).json({ success: false, error: `${rollback.busy}, so the rollback did not begin and nothing was changed. Try again once that has ended.` });
        } else if ('exiting' in rollback) {
          res.status(409).json({ success: false, error: ROLLBACK_EXITING_TEXT });
        } else {
          res.status(500).json({ success: false, error: ROLLBACK_CHILD_LEFT_TEXT });
        }
        return;
      }

      res.json({
        success: true,
        message: modulesInDatabase && kinds[1] === 'dir' ? MODULES_KEPT_TEXT : 'Rollback successful. Please restart the bot.'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * DELETE /api/update/backup/:timestamp
   * Delete a backup
   */
  router.delete('/backup/:timestamp', async (req: Request, res: Response) => {
    try {
      const found = lookUpBackup(req.params.timestamp);
      if (!('dir' in found)) {
        res.status(found.status).json({ success: false, error: found.error });
        return;
      }

      await fs.promises.rm(found.dir, { recursive: true, force: true });

      res.json({
        success: true,
        message: 'Backup deleted successfully'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/update/clear-crash-history
   * Clear crash history
   */
  router.post('/clear-crash-history', (req: Request, res: Response) => {
    try {
      safetyManager.clearCrashHistoryAndSafeMode();
      botManager.clearBootSafeMode();

      res.json({
        success: true,
        message: 'Crash history cleared'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  return router;
}