/**
 * Managed Updater (Bot Manager API)
 *
 * This updater is used when the bot runs under Bot Manager.
 * It requests updates from the Bot Manager service instead of handling updates directly.
 * The bot receives BOT_MANAGER_UPDATE_TOKEN via environment variable.
 *
 * Also provides combined update checking for both base code and modules.
 */

import {
  getAppStoreManager,
  ModuleUpdateCheck,
  ModuleUpdatesResult,
  type ModuleUpdateResult as StoreUpdateResult
} from '@bot/internalSetup/utils/appStoreManager';

export interface UpdateCheckResult {
  success: boolean;
  hasUpdates: boolean;
  message?: string;
  currentVersion?: string;
  latestVersion?: string;
  currentVersionDate?: string;
  latestVersionDate?: string;
  currentCommit?: string;
  latestCommit?: string;
  commitsBehind?: number;
  error?: string;
}

/** Combined update check result for base code + modules */
export interface CombinedUpdateCheckResult {
  success: boolean;
  partial?: boolean;
  lastChecked: string;
  baseCode: {
    checked: boolean;
    hasUpdates: boolean;
    commitsBehind?: number;
    error?: string;
  };
  modules: {
    checked: boolean;
    hasUpdates: boolean;
    totalInstalled: number;
    updatesAvailable: number;
    unchecked?: number;
    updates: ModuleUpdateCheck[];
    errors: Array<{ moduleName: string; error: string }>;
  };
  summary: {
    totalUpdatesAvailable: number;
    hasAnyUpdates: boolean;
  };
}

/**
 * Result of updating a single module; on a Postgres bot `applied` is the apply's answer in the bot (NB6 decision 61), and
 * `published` the stored change the web UI hands to the bot's `module:apply` (44)
 */
export interface ModuleUpdateResult {
  success: boolean;
  moduleName: string;
  oldVersion?: string;
  newVersion?: string;
  /** Nothing was updated: the installed version is the repository's already. */
  upToDate?: true;
  /** An update to other files under the same number, for a reader: the number and both commits. */
  change?: string;
  error?: string;
  unconfirmed?: true;
  applied?: StoreUpdateResult['applied'];
  published?: StoreUpdateResult['published'];
  /** The new version is in place, but the list of installed modules can't be confirmed as saved (NB19 T9). */
  listUnconfirmed?: string;
}

/** Result of bulk module updates */
export interface BulkModuleUpdateResult {
  success: boolean;
  totalAttempted: number;
  totalUpdated: number;
  updated: Array<{ moduleName: string; oldVersion: string; newVersion: string; change?: string; applied?: StoreUpdateResult['applied']; published?: StoreUpdateResult['published']; listUnconfirmed?: string }>;
  failed: Array<{ moduleName: string; error: string; unconfirmed?: true; changedElsewhere?: true }>;
  checkErrors: Array<{ moduleName: string; error: string }>;
  skipped: Array<{ moduleName: string; reason: string }>;
}

/**
 * Operator-facing sentence for a bulk module update; names every module that was not updated, then the clause when
 * given. An update the database did not answer is told by its own can't confirm text (NB6 decision 35), and an update
 * whose list of installed modules can't be confirmed as saved by its T9 (NB19), after the sentence.
 */
export function describeBulkModuleUpdate(result: BulkModuleUpdateResult, clause?: string): string {
  const parts = [`Updated ${result.totalUpdated} module(s)`];
  const failed = result.failed.filter(f => !f.unconfirmed);
  if (failed.length > 0) {
    parts.push(`failed: ${failed.map(f => `${f.moduleName} (${f.error})`).join(', ')}`);
  }
  if (result.skipped.length > 0) {
    parts.push(`not updated: ${result.skipped.map(s => `${s.moduleName} (${s.reason})`).join(', ')}`);
  }
  if (result.checkErrors.length > 0) {
    parts.push(`could not check: ${result.checkErrors.map(e => `${e.moduleName} (${e.error})`).join(', ')}`);
  }
  if (clause) parts.push(clause);
  const unconfirmed = [
    ...result.failed.filter(f => f.unconfirmed).map(f => f.error),
    ...result.updated.flatMap(u => (u.listUnconfirmed ? [u.listUnconfirmed] : [])),
  ];
  return unconfirmed.length > 0 ? `${parts.join('; ')}. ${unconfirmed.join(' ')}` : parts.join('; ');
}

// Re-export module types for convenience
export type { ModuleUpdateCheck, ModuleUpdatesResult };

export interface UpdateTriggerResult {
  success: boolean;
  outcome: 'accepted' | 'refused' | 'unknown';
  /** The update's id, when the manager gave one. */
  updateId?: string;
  /** When the update was requested, in ms since the epoch. */
  since?: number;
  message?: string;
  /** The reason of a refusal; for `unknown` the whole "can't confirm" sentence. */
  error?: string;
}

/** Which update is asked about: its id, or the moment it was requested; neither asks for the last update. */
export interface UpdateTarget {
  id?: string;
  since?: number;
}

export type UpdateProgress =
  | { state: 'running'; phase: string; text: string }
  | { state: 'ended'; result: string; text: string }
  | { state: 'cant-confirm'; text: string; noRoute?: true }
  | { state: 'no-answer'; cause: string; answered: boolean }
  | { state: 'none' };

export interface UpdateStatus {
  inProgress: boolean;
  mode: 'none' | 'basic' | 'relative' | 'full' | 'first';
  lastCheck?: number;
  lastError?: string;
  lastErrorCode?: string;
  /** What the running update does now, once the manager said so. */
  phaseText?: string;
  /** How the last update ended. */
  lastUpdate?: string;
}

/** The sentence for an update request that was not accepted. */
export function describeUpdateTrigger(result: { outcome?: UpdateTriggerResult['outcome']; error?: string }): string {
  if (result.outcome === 'unknown' && result.error) return result.error;
  return `The update did not start: ${result.error || 'no reason was given'}`;
}

// Bot Manager API configuration
// BOT_MANAGER_INTERNAL_URL = internal Docker network URL (preferred for container-to-container calls)
// BOT_MANAGER_API = external URL (fallback)
const BOT_MANAGER_URL = process.env.BOT_MANAGER_INTERNAL_URL || process.env.BOT_MANAGER_API || 'http://bot-manager:8080';
const BOT_ID = process.env.BOT_ID || '';
const UPDATE_TOKEN = process.env.BOT_MANAGER_UPDATE_TOKEN || '';

/** The bot's id at its manager; null for a bot without one. */
export const managedBotId = (): string | null => (BOT_ID && UPDATE_TOKEN ? BOT_ID : null);

const REQUEST_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 15_000;
const FOLLOW_INTERVAL_MS = 5_000;
const NO_ANSWER_LIMIT_MS = 5 * 60_000;

let updateStatus: Pick<UpdateStatus, 'mode' | 'lastCheck' | 'lastError' | 'lastErrorCode' | 'lastUpdate'> = {
  mode: 'none'
};

/**
 * Make HTTP request to Bot Manager
 */
export async function botManagerRequest(
  endpoint: string,
  method: string,
  timeoutMs: number,
  body?: object
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const http = require('http');
  const https = require('https');

  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (answer: { ok: boolean; status: number; data?: unknown; error?: string }) => {
      clearTimeout(timer);
      resolve(answer);
    };
    try {
      const url = new URL(`${BOT_MANAGER_URL}${endpoint}`);
      const client = url.protocol === 'https:' ? https : http;
      const text = body ? JSON.stringify(body) : undefined;

      const options = {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Bot-Token': UPDATE_TOKEN,
          ...(text === undefined ? {} : { 'Content-Length': Buffer.byteLength(text) })
        }
      };

      const req = client.request(options, (res: any) => {
        let data = '';
        res.on('error', (error: Error) => finish({ ok: false, status: 0, error: error.message }));
        res.on('data', (chunk: any) => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            finish({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              data: parsed
            });
          } catch {
            finish({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              data
            });
          }
        });
      });

      req.on('error', (error: Error) => {
        finish({ ok: false, status: 0, error: error.message });
      });

      timer = setTimeout(() => {
        finish({ ok: false, status: 0, error: `Bot Manager did not answer within ${timeoutMs / 1000} seconds` });
        req.destroy();
      }, timeoutMs);
      req.end(text);
    } catch (error) {
      finish({ ok: false, status: 0, error: String(error) });
    }
  });
}

/**
 * Check for updates via Bot Manager
 */
export async function checkForUpdates(): Promise<UpdateCheckResult> {
  if (!BOT_ID) {
    return {
      success: false,
      hasUpdates: false,
      error: 'BOT_ID not configured - updates managed by Bot Manager'
    };
  }

  if (!UPDATE_TOKEN) {
    return {
      success: false,
      hasUpdates: false,
      error: 'BOT_MANAGER_UPDATE_TOKEN not configured'
    };
  }

  try {
    const response = await botManagerRequest(`/api/bots/${BOT_ID}/updates`, 'GET', REQUEST_TIMEOUT_MS);

    if (!response.ok) {
      updateStatus.lastError = response.error || `Bot Manager returned ${response.status}`;
      return {
        success: false,
        hasUpdates: false,
        error: updateStatus.lastError
      };
    }

    const data = response.data as { success?: boolean; checked?: boolean; hasUpdates?: boolean; behindBy?: number; message?: string; cantConfirm?: string; error?: string } | undefined;
    if (!data || typeof data !== 'object' || data.success === false || data.checked === false || data.cantConfirm) {
      const detail = data && typeof data === 'object' ? (data.error || data.cantConfirm || data.message) : undefined;
      updateStatus.lastError = detail || 'Bot Manager gave no update check result';
      return {
        success: false,
        hasUpdates: false,
        error: updateStatus.lastError
      };
    }

    updateStatus.lastCheck = Date.now();
    updateStatus.lastError = undefined;

    return {
      success: true,
      hasUpdates: data.hasUpdates || false,
      commitsBehind: data.behindBy || 0,
      message: data.hasUpdates ? `${data.behindBy || 0} commits behind` : 'Up to date'
    };
  } catch (error) {
    updateStatus.lastError = String(error);
    return {
      success: false,
      hasUpdates: false,
      error: String(error)
    };
  }
}

const PHASE_TEXTS: Record<string, string> = {
  building: 'Building the new version. The bot stays online meanwhile.',
  starting: 'Starting the new version',
  checking: 'Starting the new version',
  'going-back': 'Going back to the version from before'
};

const describeNoAnswer = (unusable?: string) => `Can't confirm how the update ended: the manager ${unusable
  ? `gave no usable answer for 5 minutes (${unusable}).`
  : 'has not answered for 5 minutes.'}`;

interface ManagerUpdate {
  id?: string;
  phase?: string;
  result?: string;
  startedAt?: string;
  text?: string;
}

const asUpdate = (value: unknown): ManagerUpdate | null => (value && typeof value === 'object' ? value as ManagerUpdate : null);

/**
 * Reads the manager's update-status once and says where the asked update stands.
 */
export async function readUpdateProgress(target: UpdateTarget = {}): Promise<UpdateProgress> {
  if (!BOT_ID || !UPDATE_TOKEN) return { state: 'none' };

  const response = await botManagerRequest(`/api/bots/${BOT_ID}/update-status`, 'GET', STATUS_TIMEOUT_MS);
  const asksForLast = target.id === undefined && target.since === undefined;
  const cantConfirm = (cause: string) => ({
    state: 'cant-confirm' as const,
    text: `Can't confirm how the ${asksForLast ? 'last update' : 'update'} ended: ${cause}`
  });

  if (response.status === 404) return { ...cantConfirm('this manager does not report how an update ends.'), noRoute: true };
  const data = response.data as { success?: boolean; running?: unknown; last?: unknown } | undefined;
  if (!response.ok || !data || typeof data !== 'object' || data.success !== true) {
    return { state: 'no-answer', cause: response.error || `Bot Manager returned ${response.status}`, answered: response.status !== 0 };
  }

  const running = asUpdate(data.running);
  const last = asUpdate(data.last);
  const ended = (update: ManagerUpdate): UpdateProgress => (update.text
    ? { state: 'ended', result: update.result || '', text: update.text }
    : cantConfirm('the manager recorded no text for it.'));

  if (target.id !== undefined && last?.id === target.id) return ended(last);
  if (running && (target.id === undefined || running.id === target.id)) {
    const phase = running.phase || '';
    return { state: 'running', phase, text: PHASE_TEXTS[phase] || 'Update in progress' };
  }
  if (target.id !== undefined) return cantConfirm('the manager does not know this update.');
  if (target.since !== undefined) {
    return last && Date.parse(last.startedAt || '') >= target.since
      ? ended(last)
      : cantConfirm('the manager has recorded no update that began after this request.');
  }
  return last ? ended(last) : { state: 'none' };
}

/** Takes over how the manager says the last update ended; without a usable answer `lastUpdate` stays as it was. */
export async function refreshLastUpdate(): Promise<void> {
  if (!BOT_ID || !UPDATE_TOKEN) return;
  const { ok, data } = await botManagerRequest(`/api/bots/${BOT_ID}/update-status`, 'GET', STATUS_TIMEOUT_MS);
  const body = data as { success?: boolean; last?: unknown } | undefined;
  const last = ok && body?.success === true ? asUpdate(body.last) : null;
  if (last?.text) updateStatus.lastUpdate = last.text;
}

interface Follow {
  target: UpdateTarget;
  answeredAt: number;
  /** What the manager returned since `answeredAt` that could not be used. */
  unusable?: string;
  locked: boolean;
  phaseText?: string;
  done: Promise<void>;
}

let requesting = 0;
let follow: Follow | null = null;
let listener: ((ended: boolean) => void) | null = null;

/** The one function called when a followed update changes phase (false) or its follow ends (true). */
export function setUpdateListener(fn: ((ended: boolean) => void) | null): void {
  listener = fn;
}

function tell(ended: boolean): void {
  try {
    listener?.(ended);
  } catch (error) {
    console.error('[Updater] The update listener failed:', error);
  }
}

const pause = () => new Promise<void>(resolve => { setTimeout(resolve, FOLLOW_INTERVAL_MS).unref(); });

async function runFollow(f: Follow, readNow: boolean): Promise<void> {
  if (!readNow) await pause();
  for (;;) {
    const target = f.target;
    const progress = await readUpdateProgress(target);
    if (f.target === target) {
      if (progress.state === 'no-answer' && progress.answered) f.unusable = progress.cause;
      if (progress.state === 'running') {
        f.answeredAt = Date.now();
        f.unusable = undefined;
        const changed = !f.locked || f.phaseText !== progress.text;
        f.locked = true;
        f.phaseText = progress.text;
        if (changed) tell(false);
      } else if (progress.state !== 'no-answer' || Date.now() - f.answeredAt >= NO_ANSWER_LIMIT_MS) {
        if (progress.state === 'no-answer') {
          console.warn(`[Updater] The manager gave no update status for 5 minutes: ${progress.cause}`);
          updateStatus.lastUpdate = describeNoAnswer(f.unusable);
        } else if (progress.state === 'cant-confirm' && progress.noRoute && !f.locked) {
          console.log('[Updater] This manager has no update status route, so the panels show no last update');
        } else if (progress.state !== 'none') {
          updateStatus.lastUpdate = progress.text;
        }
        follow = null;
        tell(true);
        return;
      }
    }
    await pause();
  }
}

/**
 * Follows an update to its end. One follow runs per process: a call while one runs joins it, and gives it the new
 * target unless it already follows a running update that no given id replaces. A target with neither id nor moment
 * asks for the last update and locks nothing until the manager says that an update runs.
 */
export function followUpdate(target: UpdateTarget = {}): Promise<void> {
  if (!BOT_ID || !UPDATE_TOKEN) return Promise.resolve();
  const requested = target.id !== undefined || target.since !== undefined;
  if (follow) {
    if (requested && (target.id !== undefined || follow.phaseText === undefined)) {
      follow.target = target;
      follow.answeredAt = Date.now();
      follow.unusable = undefined;
      follow.locked = true;
      follow.phaseText = undefined;
    }
    return follow.done;
  }
  const started: Follow = { target, answeredAt: Date.now(), locked: requested, done: Promise.resolve() };
  follow = started;
  // The first read of a requested update waits, so the panel's answer to the press is shown before the follow can end.
  started.done = runFollow(started, !requested);
  return started.done;
}

/**
 * Request update from Bot Manager. An update that was accepted, or that may have been, is followed from here.
 */
export async function triggerUpdate(): Promise<UpdateTriggerResult> {
  if (!BOT_ID) {
    return {
      success: false,
      outcome: 'refused',
      error: 'BOT_ID not configured - updates managed by Bot Manager'
    };
  }

  if (!UPDATE_TOKEN) {
    return {
      success: false,
      outcome: 'refused',
      error: 'BOT_MANAGER_UPDATE_TOKEN not configured'
    };
  }

  console.log('[Updater] Requesting update from Bot Manager...');
  const since = Date.now();
  requesting += 1;
  try {
    const { ok, status, data } = await botManagerRequest(`/api/bots/${BOT_ID}/request-update`, 'POST', REQUEST_TIMEOUT_MS);
    const body = data && typeof data === 'object' ? data as { success?: boolean; updateId?: string; error?: string } : undefined;

    // A 500 is the manager failing on the way, before or after the update began.
    if ((status >= 400 && status < 500) || (status !== 500 && body?.success === false)) {
      updateStatus.lastError = body?.error || `Bot Manager returned ${status}`;
      return { success: false, outcome: 'refused', error: updateStatus.lastError };
    }

    const updateId = ok && typeof body?.updateId === 'string' ? body.updateId : undefined;
    void followUpdate({ id: updateId, since });

    if (!ok || !body) {
      const cause = status === 0
        ? 'the manager did not answer.'
        : `the manager returned ${status}${body?.error ? `: ${body.error}` : ' without an answer that can be read.'}`;
      updateStatus.lastError = `Can't confirm whether the update started: ${cause}`;
      return { success: false, outcome: 'unknown', since, error: updateStatus.lastError };
    }

    updateStatus.lastError = undefined;
    console.log('[Updater] Update request accepted by Bot Manager');
    return { success: true, outcome: 'accepted', updateId, since, message: 'Bot Manager accepted the update.' };
  } finally {
    requesting -= 1;
  }
}

/**
 * Get current update status
 */
export function getUpdateStatus(): UpdateStatus {
  return {
    ...updateStatus,
    inProgress: requesting > 0 || follow?.locked === true,
    phaseText: follow?.phaseText
  };
}

/**
 * Get updater type identifier
 */
export function getUpdaterType(): string {
  return 'managed';
}

// ============================================================================
// COMBINED UPDATE CHECKING (Base Code + Modules)
// ============================================================================

/**
 * Check for all updates (base code via Bot Manager + modules via AppStore)
 */
export async function checkForAllUpdates(): Promise<CombinedUpdateCheckResult> {
  const result: CombinedUpdateCheckResult = {
    success: true,
    lastChecked: new Date().toISOString(),
    baseCode: {
      checked: false,
      hasUpdates: false
    },
    modules: {
      checked: false,
      hasUpdates: false,
      totalInstalled: 0,
      updatesAvailable: 0,
      unchecked: 0,
      updates: [],
      errors: []
    },
    summary: {
      totalUpdatesAvailable: 0,
      hasAnyUpdates: false
    }
  };

  // Check base code updates via Bot Manager
  try {
    const baseCodeResult = await checkForUpdates();
    result.baseCode = {
      checked: baseCodeResult.success,
      hasUpdates: baseCodeResult.hasUpdates,
      commitsBehind: baseCodeResult.commitsBehind,
      error: baseCodeResult.error
    };
  } catch (error) {
    result.baseCode = {
      checked: false,
      hasUpdates: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  // Check module updates via AppStoreManager
  try {
    const appStoreManager = getAppStoreManager();
    const installedModules = appStoreManager.getInstalledModules();
    result.modules.totalInstalled = installedModules.length;

    if (installedModules.length > 0) {
      const moduleResult = await appStoreManager.checkAllModulesForUpdates();
      result.modules = {
        checked: true,
        hasUpdates: moduleResult.updatesAvailable > 0,
        totalInstalled: installedModules.length,
        updatesAvailable: moduleResult.updatesAvailable,
        unchecked: moduleResult.errors.length,
        updates: moduleResult.updates,
        errors: moduleResult.errors
      };
    } else {
      result.modules.checked = true;
    }
  } catch (error) {
    result.modules.checked = false;
    result.modules.errors.push({
      moduleName: '*',
      error: error instanceof Error ? error.message : String(error)
    });
  }

  // Calculate summary
  result.summary = {
    totalUpdatesAvailable:
      (result.baseCode.hasUpdates ? 1 : 0) + result.modules.updatesAvailable,
    hasAnyUpdates: result.baseCode.hasUpdates || result.modules.hasUpdates
  };

  result.partial = !result.baseCode.checked || !result.modules.checked || (result.modules.unchecked || 0) > 0;
  result.success = !result.partial;

  return result;
}

/**
 * Trigger update for a specific module
 */
export async function triggerModuleUpdate(moduleName: string): Promise<ModuleUpdateResult> {
  try {
    const appStoreManager = getAppStoreManager();
    const installedModules = appStoreManager.getInstalledModules();
    const installed = installedModules.find(m => m.name === moduleName);

    if (!installed) {
      return {
        success: false,
        moduleName,
        error: `Module ${moduleName} is not installed`
      };
    }

    const oldVersion = installed.version;
    const updateResult = await appStoreManager.updateModule(moduleName);

    return {
      success: updateResult.success,
      moduleName,
      oldVersion,
      newVersion: updateResult.newVersion,
      ...(updateResult.upToDate ? { upToDate: true as const } : {}),
      ...(updateResult.change ? { change: updateResult.change } : {}),
      error: updateResult.error,
      ...(updateResult.unconfirmed ? { unconfirmed: true as const } : {}),
      ...(updateResult.applied ? { applied: updateResult.applied } : {}),
      ...(updateResult.published ? { published: updateResult.published } : {}),
      ...(updateResult.listUnconfirmed ? { listUnconfirmed: updateResult.listUnconfirmed } : {})
    };
  } catch (error) {
    return {
      success: false,
      moduleName,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Trigger updates for all modules with available updates. `onStored` gets the modules that wait for one compile together.
 */
export async function triggerAllModuleUpdates(onStored?: (modules: string[]) => void): Promise<BulkModuleUpdateResult> {
  try {
    const appStoreManager = getAppStoreManager();
    const result = await appStoreManager.updateAllModules(false, onStored);

    return {
      success: result.failed.length === 0 && result.skipped.length === 0 && result.checkErrors.length === 0 && !result.updated.some(u => u.listUnconfirmed),
      totalAttempted: result.updated.length + result.failed.length + result.skipped.length,
      totalUpdated: result.updated.length,
      updated: result.updated,
      failed: result.failed,
      checkErrors: result.checkErrors,
      skipped: result.skipped
    };
  } catch (error) {
    return {
      success: false,
      totalAttempted: 0,
      totalUpdated: 0,
      updated: [],
      failed: [{
        moduleName: '*',
        error: error instanceof Error ? error.message : String(error)
      }],
      checkErrors: [],
      skipped: []
    };
  }
}
