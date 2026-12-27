import express, { Router, Request, Response } from 'express';
import * as path from 'path';
import * as fs from 'fs';
import { ROLLBACK_RESTART_TEXT, type BotManager, type ModuleApplyAnswer } from '../botManager';
import { backupCreationStart, backupDeletionStart, storeOperationStart, type OperationAnswer } from '../utils/rollbackGate';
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
  type BulkModuleUpdateResult,
  type ModuleUpdateResult
} from '../../updater';

/** The time a request takes to arrive makes the moment worked out from its `ago` too late by as much. */
const AGO_SLACK_MS = 5_000;

const COPY_OPTIONS = { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true } as const;

const MODULES_ONLY_TEXT = "This backup holds only App Store modules. This bot keeps its modules in its database, so nothing was restored; an install from the App Store takes only the version each module's repository holds now.";
const MODULES_KEPT_TEXT = `Rollback restored /app/custom. The App Store modules in this backup were not restored: this bot keeps its modules in its database, and an install from the App Store takes only the version each module's repository holds now. ${ROLLBACK_RESTART_TEXT}`;
const ROLLED_BACK_TEXT = `Rollback successful. ${ROLLBACK_RESTART_TEXT}`;
const ROLLBACK_CHILD_LEFT_TEXT = "The bot was told to stop, but its process did not end within 50 seconds, so no file was changed. Try again; if the process still does not end, restart the bot's container first.";
const ROLLBACK_EXITING_TEXT = 'The web panel is shutting down, so no file was changed. Run the rollback again once it is back.';
// Left in the build's place, so that smdb says why it cannot work until the container builds the bot again.
const CONSOLE_PATH = '/app/dist/cli/smdb.js';
const CONSOLE_TEXT = "smdb: a rollback removed the bot's build, so no smdb command works until the bot's container restarts, which builds the bot from the restored files. Restart it in the Bot Manager, or with docker restart <container> on the server.";

// Names beside an entry's place while it is exchanged, with a dot in front, so start.sh does not build what a cut
// rollback leaves of them; that goes when it is run again.
const INCOMING_SUFFIX = '.rollback-new';
const OUTGOING_SUFFIX = '.rollback-old';
/**
 * A name an unfinished rollback left beside an entry the backup holds itself: a backup taken after it has such names too,
 * and they are not part of it. Where the entry is missing, the name can hold its only copy and stays.
 */
const isLeftover = (name: string, held: { has(entry: string): boolean }): boolean => {
  const own = /^\.(.*)\.rollback-(?:new|old)$/.exec(name);
  return own !== null && held.has(own[1]);
};

const causeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The entry of a live folder that the folder itself opens under this name: on one that ignores case, File.ts for file.ts. */
async function entryNamed(dir: string, name: string, live: Map<string, fs.Dirent>): Promise<fs.Dirent | undefined> {
  const exact = live.get(name);
  if (exact) return exact;
  const statOf = (entry: string) => fs.promises.lstat(path.join(dir, entry), { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const own = await statOf(name);
  if (!own) return undefined;
  const same: fs.Dirent[] = [];
  for (const entry of live.values()) {
    const stat = await statOf(entry.name);
    if (stat && stat.dev === own.dev && stat.ino === own.ino) same.push(entry);
  }
  if (same.length === 1) return same[0];
  const found = (same.length > 0 ? same : [...live.values()]).find(entry => entry.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`${dir} opens a file under the name ${name} but lists none like it`);
  return found;
}

/** Two entries of one backup folder whose names differ only in case, as paths below it; null when there are none. */
function caseTwins(dir: string, below: string): [string, string] | null {
  const seen = new Map<string, string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const own = `${below}/${entry.name}`;
    const twin = seen.get(entry.name.toLowerCase());
    if (twin !== undefined) return [twin, own];
    seen.set(entry.name.toLowerCase(), own);
    const inside = entry.isDirectory() ? caseTwins(path.join(dir, entry.name), own) : null;
    if (inside) return inside;
  }
  return null;
}

/** Whether the folder opens a file under its name in the other case, tried with a file of its own. */
function ignoresCase(dir: string): boolean {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.case${INCOMING_SUFFIX}`);
  fs.rmSync(probe, { recursive: true, force: true });
  fs.writeFileSync(probe, '');
  try {
    fs.lstatSync(path.join(dir, path.basename(probe).toUpperCase()));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/** Why the live folder cannot hold every file of the backup's; null when it can. */
function caseRefusal(from: string, to: string, name: string): string | null {
  const twins = caseTwins(from, path.basename(from));
  if (!twins || !ignoresCase(to)) return null;
  return `The backup holds both ${twins[0]} and ${twins[1]}, and ${name} ignores upper and lower case, so it can hold only one of them. No file was changed. Rename or remove one of the two in the backup, then run the rollback again.`;
}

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

/**
 * Copies every entry of a backup folder over the live one: each is made whole beside its place, then renamed into it. A
 * folder that gave way to a file, or a file to a folder, stays beside it until removeOthers. A live entry whose name
 * differs only in case, on a folder that ignores case, first gets the backup's name.
 */
async function copyOver(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  const live = new Map((await fs.promises.readdir(to, { withFileTypes: true })).map(entry => [entry.name, entry]));
  const entries = await fs.promises.readdir(from, { withFileTypes: true });
  const held = new Set(entries.map(entry => entry.name));
  const placed = new Map<fs.Dirent, string>();
  for (const entry of entries) {
    if (isLeftover(entry.name, held)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    const present = await entryNamed(to, entry.name, live);
    if (present && present.name !== entry.name) {
      const twin = held.has(present.name) ? present.name : placed.get(present);
      if (twin !== undefined) throw new Error(`${to} ignores upper and lower case, and the backup holds both ${twin} and ${entry.name}`);
      await fs.promises.rename(path.join(to, present.name), target);
      live.delete(present.name);
    }
    live.set(entry.name, present ?? entry);
    placed.set(present ?? entry, entry.name);
    if (entry.isDirectory() && present?.isDirectory()) {
      await copyOver(source, target);
      continue;
    }
    const incoming = path.join(to, `.${entry.name}${INCOMING_SUFFIX}`);
    const outgoing = path.join(to, `.${entry.name}${OUTGOING_SUFFIX}`);
    let aside = false;
    try {
      await fs.promises.rm(incoming, { recursive: true, force: true });
      await fs.promises.cp(source, incoming, COPY_OPTIONS);
      // A folder and a file do not replace each other by a rename.
      const swap = present !== undefined && (entry.isDirectory() || present.isDirectory());
      if (swap) {
        await fs.promises.rm(outgoing, { recursive: true, force: true });
        await fs.promises.rename(target, outgoing);
        aside = true;
      }
      await fs.promises.rename(incoming, target);
      aside = false;
    } catch (error) {
      if (aside) await fs.promises.rename(outgoing, target).catch(() => undefined);
      await fs.promises.rm(incoming, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** Removes from the live folder what the backup folder does not hold. */
async function removeOthers(from: string, to: string): Promise<void> {
  const held = new Map((await fs.promises.readdir(from, { withFileTypes: true })).map(entry => [entry.name, entry]));
  const live = new Map((await fs.promises.readdir(to, { withFileTypes: true })).map(entry => [entry.name, entry]));
  const kept = new Map<string, fs.Dirent>();
  for (const entry of held.values()) {
    const own = isLeftover(entry.name, held) ? undefined : await entryNamed(to, entry.name, live);
    if (own) kept.set(own.name, entry);
  }
  for (const entry of live.values()) {
    const target = path.join(to, entry.name);
    const source = kept.get(entry.name);
    if (!source) await fs.promises.rm(target, { recursive: true, force: true });
    else if (source.isDirectory() && entry.isDirectory()) await removeOthers(path.join(from, source.name), target);
  }
}

/** Makes the live folder hold what the backup's holds, with no moment at which a file of both is missing. */
async function restoreDir(from: string, to: string, name: string): Promise<void> {
  try {
    await copyOver(from, to);
  } catch (error) {
    throw new Error(`The rollback did not finish: not every file of ${name} could be replaced (${causeOf(error)}). ${name} can now hold files of both versions. The backup is unchanged; run the rollback again to complete it.`);
  }
  try {
    await removeOthers(from, to);
  } catch (error) {
    throw new Error(`The rollback did not finish: ${name} has every file of the backup, but not every file the backup does not hold could be removed from it (${causeOf(error)}). The backup is unchanged; run the rollback again to complete it.`);
  }
}

/**
 * Before a rollback replaces the App Store modules: the list of installed modules no longer says which files they have,
 * so the next update check reads the folders. Mirrors forgetListedFiles in rollback.js.
 */
async function forgetListedFiles(): Promise<void> {
  const file = dataPath('global', 'appstore', 'installed.json');
  const incoming = `${file}${INCOMING_SUFFIX}`;
  try {
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const list = JSON.parse(text);
    for (const entry of Object.values<any>(list?.modules ?? {})) delete entry?.filesSha;
    await fs.promises.writeFile(incoming, JSON.stringify(list, null, 2), { flush: true });
    await fs.promises.rename(incoming, file);
  } catch (error) {
    await fs.promises.rm(incoming, { force: true }).catch(() => undefined);
    console.warn(`[Rollback] ${file} could not be changed (${causeOf(error)}), so an App Store module this rollback puts back may not be offered an update until its files in the repository change`);
  }
}

/** Removes the compiled bot. Its console's place gets a script that says so. */
async function removeDist(): Promise<void> {
  try {
    await fs.promises.rm('/app/dist', { recursive: true, force: true });
  } finally {
    try {
      await fs.promises.mkdir(path.posix.dirname(CONSOLE_PATH), { recursive: true });
      await fs.promises.writeFile(CONSOLE_PATH, `console.error(${JSON.stringify(CONSOLE_TEXT)});\nprocess.exitCode = 1;\n`);
    } catch (error) {
      console.warn(`[Rollback] smdb cannot say that the container has to restart: ${CONSOLE_PATH} could not be written (${causeOf(error)})`);
    }
  }
}

type Published = { published?: PublishedChange; applied?: unknown };

/** NB6 decisions 44 and 61: the change a stored update in the web UI hands to the bot's `module:apply`; none in the bot or on a JSON bot. */
const toApply = (result: Published): PublishedChange | null => (result.published && !result.applied ? result.published : null);

const updatedText = (name: string, result: ModuleUpdateResult): string =>
  `Module ${name} updated successfully${result.change ? `: ${result.change}` : ` from ${result.oldVersion} to ${result.newVersion}`}`;

const upToDateText = (name: string, version: string | undefined): string => `${name} is already installed at version ${version}, so nothing was updated.`;

/** An update result as the route answers it: the staged folder and the writer stay inside the process. */
function shown<T extends Published>(result: T): Omit<T, 'published'> {
  const { published: _published, ...rest } = result;
  return rest;
}

/** The updates whose new files did not load and whose version from before is back: they are failed updates. */
function withPutBack(result: BulkModuleUpdateResult, putBack: Array<{ moduleName: string; error: string }>): BulkModuleUpdateResult {
  if (putBack.length === 0) return result;
  const updated = result.updated.filter(u => !putBack.some(p => p.moduleName === u.moduleName));
  return { ...result, success: false, totalUpdated: updated.length, updated, failed: [...result.failed, ...putBack.map(({ moduleName, error }) => ({ moduleName, error }))] };
}

/** The sentence, then each apply's text (decision 61), as sentences. */
function withTexts(head: string, texts: string[]): string {
  if (texts.length === 0) return head;
  return `${head.endsWith('.') ? head : `${head}.`} ${texts.join(' ')}`;
}

const notesOf = (notes: Array<string | undefined>): string[] => notes.filter((note): note is string => typeof note === 'string');

/** What the reloaded modules run without, for a page that says nothing of a plain success. */
const noteField = (notes: Array<string | undefined>): { note?: string } => (notesOf(notes).length > 0 ? { note: notesOf(notes).join(' ') } : {});

/** Why the reload has no answer, when the bot process was asked and gave none (botManager's noAnswer). */
const unansweredReload = (reload: { noAnswer?: 'timeout' | 'stopped' } | undefined): string | null =>
  (!reload?.noAnswer ? null : reload.noAnswer === 'timeout' ? 'the bot did not answer in time' : 'the bot stopped before it answered');
const RELOAD_LOOK_TEXT = "The bot's log under Logs tells.";

/** The bot child applies the stored updates together (decision 44); its answers by module, for the routes' answers. */
async function applyStored(botManager: BotManager, updated: Array<Published & { moduleName: string }>): Promise<Array<ModuleApplyAnswer & { moduleName: string }>> {
  const stored = updated.flatMap(u => {
    const change = toApply(u);
    return change ? [{ moduleName: u.moduleName, change }] : [];
  });
  if (stored.length === 0) return [];
  const answers = await botManager.applyModules(stored.map(s => s.change));
  return stored.map((s, i) => ({ moduleName: s.moduleName, ...answers[i] }));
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

/** A route that is refused while a rollback runs, and that refuses a rollback until it has answered. */
const besideNoRollback = (begin: () => OperationAnswer) => (handler: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
  const operation = begin();
  if (!operation.ok) {
    res.status(operation.failed ? 500 : 409).json({ success: false, error: operation.error });
    return;
  }
  try {
    await handler(req, res);
  } finally {
    operation.end();
  }
};
const storeUpdate = besideNoRollback(storeOperationStart);
const backupCreation = besideNoRollback(backupCreationStart);
const backupDeletion = besideNoRollback(backupDeletionStart);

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
  router.post('/modules/:name', storeUpdate(async (req, res) => {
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
          res.json({ success: false, moduleName: result.moduleName, oldVersion: result.oldVersion, newVersion: result.newVersion, ...(result.change ? { change: result.change } : {}), apply: answer, error: answer.text });
          return;
        }
        res.json({
          success: true,
          moduleName: result.moduleName,
          oldVersion: result.oldVersion,
          newVersion: result.newVersion,
          ...(result.change ? { change: result.change } : {}),
          apply: answer,
          message: answer.text ?? updatedText(name, result)
        });
      } else if (result.success && result.listUnconfirmed) {
        res.json({ success: false, moduleName: result.moduleName, oldVersion: result.oldVersion, newVersion: result.newVersion, ...(result.change ? { change: result.change } : {}), error: result.listUnconfirmed });
      } else if (result.success) {
        res.json({
          success: true,
          moduleName: result.moduleName,
          oldVersion: result.oldVersion,
          newVersion: result.newVersion,
          ...(result.change ? { change: result.change } : {}),
          message: result.upToDate ? upToDateText(name, result.newVersion) : updatedText(name, result)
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
  }));

  /**
   * POST /api/update/modules
   * Update all modules with available updates
   */
  router.post('/modules', storeUpdate(async (req, res) => {
    try {
      const result = await triggerAllModuleUpdates();
      const applies = await applyStored(botManager, result.updated);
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
  }));

  // ============================================================================
  // COMBINED UPDATE + HOT-RELOAD ENDPOINTS
  // ============================================================================

  /**
   * POST /api/update/modules-and-reload
   * Download module updates AND hot-reload them in one step.
   * Returns both the download results and the reload results.
   */
  router.post('/modules-and-reload', storeUpdate(async (req, res) => {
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
      const applies = await applyStored(botManager, updateResult.updated);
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
          ...noteField(applies.map(a => a.note)),
          message: reload.success
            ? withTexts(describeBulkModuleUpdate(updateResult, 'reloaded the updated module(s)'), notesOf(applies.map(a => a.note)))
            : withTexts(describeBulkModuleUpdate(updateResult), [...reload.failed.map(f => f.error), ...notesOf(applies.filter(a => a.outcome === 'applied').map(a => a.note))])
        });
        return;
      }

      // Step 2: Hot-reload the updated modules
      const updatedNames = updateResult.updated.map(u => u.moduleName);
      const reloadResult = await botManager.reloadModules(updatedNames);
      const notes: Array<string | undefined> = (reloadResult?.notes ?? []).map((n: { note?: string }) => n.note);
      const notReloaded: Array<{ moduleName: string; error: string; putBack?: true }> = reloadResult?.failed ?? [];
      const settled = withPutBack(updateResult, notReloaded.filter(f => f.putBack));
      const reloaded = reloadResult?.success || (settled !== updateResult && notReloaded.every(f => f.putBack));
      const unanswered = unansweredReload(reloadResult);
      const clause = unanswered ? `can't confirm whether the updated module(s) were reloaded: ${unanswered}`
        : !reloaded ? 'reload had issues' : settled.totalUpdated > 0 ? 'reloaded the updated module(s)' : undefined;

      res.json({
        success: settled.success && (reloadResult?.success !== false),
        download: { ...settled, updated: settled.updated.map(shown) },
        reload: reloadResult,
        ...noteField(notes),
        message: withTexts(describeBulkModuleUpdate(settled, clause), [...(unanswered ? [RELOAD_LOOK_TEXT] : []), ...notesOf(notes)])
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  }));

  /**
   * POST /api/update/module-and-reload/:name
   * Download a single module update AND hot-reload it.
   */
  router.post('/module-and-reload/:name', storeUpdate(async (req, res) => {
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
          ...noteField([answer.note]),
          message: applied ? withTexts(`Updated and reloaded ${name}`, notesOf([answer.note])) : answer.text,
          ...(answer.outcome === 'failed' ? { error: answer.text } : {})
        });
        return;
      }

      if (updateResult.upToDate) {
        res.json({ success: true, download, reload: null, message: upToDateText(name, updateResult.newVersion) });
        return;
      }

      // Step 2: Hot-reload the module
      const reloadResult = await botManager.reloadModule(name);

      if (reloadResult?.putBack) {
        res.json({ success: false, download: { ...download, success: false, error: reloadResult.error }, reload: reloadResult, error: reloadResult.error });
        return;
      }

      const unanswered = unansweredReload(reloadResult);
      const notReloaded = reloadResult?.success ? null
        : unanswered ? `Updated ${name}, but can't confirm whether it was reloaded: ${unanswered}. ${RELOAD_LOOK_TEXT}`
        : `Updated ${name} but reload failed: ${reloadResult?.error}`;

      if (updateResult.listUnconfirmed) {
        res.json({ success: false, download, reload: reloadResult, error: withTexts(updateResult.listUnconfirmed, notReloaded ? [notReloaded] : []) });
        return;
      }

      res.json({
        success: reloadResult?.success !== false,
        download,
        reload: reloadResult,
        ...noteField([reloadResult?.note]),
        message: notReloaded ?? withTexts(`Updated and reloaded ${name}`, notesOf([reloadResult.note]))
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ success: false, error: errorMessage });
    }
  }));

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
  router.post('/backup', backupCreation(async (req, res) => {
    const timestamp = Date.now();
    const backupName = `backup-${timestamp}`;
    const backupPath = path.join(dataPath('backups'), backupName);
    try {
      const { description } = req.body;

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
      try {
        fs.rmSync(backupPath, { recursive: true, force: true });
      } catch (left) {
        console.warn(`[Update] The unfinished ${backupName} could not be removed (${left instanceof Error ? left.message : String(left)}); delete ${backupPath} by hand, since it restores nothing`);
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  }));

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

      const refusal = (kinds[0] === 'dir' ? caseRefusal(backupCustom, '/app/custom', '/app/custom') : null)
        ?? (kinds[1] === 'dir' && !modulesInDatabase ? caseRefusal(backupAppstore, dataPath('appstore-modules'), '/data/appstore-modules') : null);
      if (refusal) {
        res.status(409).json({ success: false, error: refusal });
        return;
      }

      const rollback = await botManager.runRollback(async buildGoing => {
        if (kinds[0] === 'dir') {
          await restoreDir(backupCustom, '/app/custom', '/app/custom');
        }
        if (kinds[1] === 'dir' && !modulesInDatabase) {
          await forgetListedFiles();
          await restoreDir(backupAppstore, dataPath('appstore-modules'), '/data/appstore-modules');
        }

        // Wipe ephemeral build outputs + the applied-version marker so the next
        // boot's buildId compare rebuilds /app/build and /app/dist from the
        // restored sources. The marker goes first: without it a build that is
        // only part removed is built again. Mirrors performRollback in rollback.js.
        try {
          await fs.promises.rm(dataPath('applied-version.json'), { force: true });
        } catch (error) {
          throw new Error(`The backup's files are restored, but /data/applied-version.json could not be removed (${causeOf(error)}), so a restarted container still starts the build from before. Run the rollback again to complete it.`);
        }
        buildGoing();
        try {
          await fs.promises.rm('/app/build', { recursive: true, force: true });
          await removeDist();
        } catch (error) {
          throw new Error(`The backup's files are restored, but the build from before could not be removed (${causeOf(error)}). ${ROLLBACK_RESTART_TEXT}`);
        }
      });
      if (!rollback.ran) {
        if ('busy' in rollback) {
          res.status(409).json({ success: false, error: `${rollback.busy}, so the rollback did not begin and nothing was changed. Try again once that has ended.` });
        } else if ('lockFailed' in rollback) {
          res.status(500).json({ success: false, error: `${rollback.lockFailed}, so the rollback did not begin and nothing was changed. Correct that, then run the rollback again.` });
        } else if ('exiting' in rollback) {
          res.status(409).json({ success: false, error: ROLLBACK_EXITING_TEXT });
        } else {
          res.status(500).json({ success: false, error: ROLLBACK_CHILD_LEFT_TEXT });
        }
        return;
      }

      res.json({
        success: true,
        message: modulesInDatabase && kinds[1] === 'dir' ? MODULES_KEPT_TEXT : ROLLED_BACK_TEXT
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
  router.delete('/backup/:timestamp', backupDeletion(async (req, res) => {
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
  }));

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