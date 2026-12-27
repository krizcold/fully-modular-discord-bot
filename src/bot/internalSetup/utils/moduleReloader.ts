/**
 * Module Reloader
 *
 * Orchestrates the hot-reload cycle for modules:
 * recompile → unload → clear cache → re-import → register → re-attach events/panels
 *
 * Delegates actual module loading to ModuleLoader.loadModule(), single source of truth.
 * Handles both single module and bulk reload.
 */

import { Client, ApplicationCommandType } from 'discord.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { dropModuleFiles, readAhead } from './moduleFileCache';
import { getModuleRegistry } from './moduleRegistry';
import { getModuleEventManager } from './moduleEventManager';
import { filesThatDidNotLoad, foldersOnOldMain, lastLoadedBefore, ModuleLoader, hotLoadRefusal, waitsForRestart, type FileNotLoaded } from './moduleLoader';
import { outsideModules, runAsModule } from './moduleHandlers';
import { beginHotLoad, endHotLoad } from './moduleHooks';
import type { LeftOut } from '../fleet/discordState';
import { getNodeName } from '../fleet/nodeName';
import { dataPath } from '../../../utils/dataRoot';
import { LoadedModule, ModuleManifest } from '../../types/moduleTypes';
import { getPanelManager } from './panelManager';
import {
  findModuleManifests,
  getModuleDataPath,
  getModulesDir,
  getSourceModulesDir,
  getBuildRoot
} from './pathHelpers';
import { applyComponentToggleState } from './ipcToggleHandler';
import { reRegisterSlashCommands } from './commandUtils';
import getLocalCommands from './getLocalCommands';
import { skipCommand } from '../events/clientReady/registerCommands';
import { clearSchemaCache, getModulesWithSettings } from './settings/settingsDiscovery';
import { createAllSettingsPanels } from './settings/settingsPanelFactory';
import { STOPPED_SERVING_TEXT, stoppedServing } from './servingGate';
import { getMetricsCollector } from './metrics/metricsCollector';
import { resolveClientApplication } from './clientApplication';
import { beginReload, endReload, getLoadFailures, recordHeldBack, recordLoadFailure } from './loadFailures';
import { buildMarkOf, errnoText, leaveBuildMarkOff, putBuildMarkBack, readBuildMark, syncWithin, takeBuildMark, type TakenMark } from './buildMark';
import { compileEnded, compileStarted } from './compileRecord';
import { dropCompiledNotes, endedChangeNotes } from './moduleChangeNote';
import { dropPreviousVersion, previousVersionOf } from './previousVersion';
import { forgetIntentLeftOut, intentLeftOut, namesOf } from './privilegedIntents';
import { keptText, otherMachines, runningHere, runsOn, tellRunning } from './moduleMachines';
import {
  applyOfStart, applyTails, closeWindow, endStart, INITIALIZER_LATE_MS, INITIALIZER_WAIT_MS, markLate, openWindow, startEndFailed, startModule,
  startFailureOf, startShaOf, startStateOf, type ModuleStart, type StartResult, type StartState,
} from './moduleCrashes';

/** T31 (decisions 93, 104 and 109): a reload refused while the module's start is open or its last change unfinished. */
export function reloadRefusedText(module: string, state: StartState): string {
  switch (state) {
    case 'a':
      return `${module} was not reloaded: this machine is still running its start-up code, and waits for it for at most 10 minutes after it began. Try again once it finishes.`;
    case 'c':
      return `${module} was not reloaded: this machine is still starting it. Its start-up code runs once the bot has connected to Discord, loaded its data and started the modules before it, and the bot waits for it for at most 10 minutes. Try again after that.`;
    case 'd':
      return `${module} was not reloaded: this machine is loading it right now. Try again once that load finishes.`;
    case 'e':
      return `${module} was not reloaded: finishing its last change failed on this machine (see the bot's log), and the bot finishes it at its next start. Restart the bot, then try again.`;
    case 'f':
      return `${module} was not reloaded: this machine is still finishing its last change of ${module}. Try again in a few minutes.`;
  }
}

/** T24's running forms (decision 92): a reload of a version held back in place. */
export function heldBackText(module: string, version: string): { log: string; answer: string } {
  return {
    log: `[Reloader] ${module} ${version} was not loaded: this machine holds it back after the bot stopped twice while it was starting it (see smdb appstore installed)`,
    answer: `${module} ${version} was not loaded: this machine holds it back after the bot stopped twice while it was starting it. Update ${module}, or uninstall and install it again, to load it on this machine.`,
  };
}

/** Why a module start refused a load: T24's answer for a held version, T31's for a start that is open. */
function refusedLoad(module: string, version: string, answer: 'held' | 'starting'): string {
  if (answer === 'held') {
    const text = heldBackText(module, version);
    recordHeldBack(module);
    console.error(text.log);
    return text.answer;
  }
  return reloadRefusedText(module, startStateOf(module) ?? 'd');
}

/** T31 (e) or (f): the entry's `applying` set with no start open and no apply running (decision 101). */
function unfinishedChange(module: string): string | null {
  const state = startStateOf(module);
  return state === 'e' || state === 'f' ? reloadRefusedText(module, state) : null;
}

/** A hot load that failed after the module's copy was unloaded; `elsewhere` names the other machines that run the module. */
export function notRunningText(module: string, error: string, elsewhere: string[] = []): string {
  if (elsewhere.length > 0) return `${module} does not run on this machine (${getNodeName()}) now, because it failed to load (${error}). It runs on ${namesOf(elsewhere)}. Reload it, update it or restart this machine's bot to try again.`;
  return `${module} does not run now, because it failed to load (${error}). Reload it, update it or restart the bot to try again.`;
}

/** The files of the module that did not load at its last load, each with its reason; null when all did. */
export function filesText(module: string): string | null {
  const files = filesThatDidNotLoad(module).map(({ file, error }) => `${file} (${error})`);
  return files.length === 0 ? null : `${files.join(', ')} did not load`;
}

/** What a load that succeeded left out, as sentences; null when the module runs whole. */
function noteOf(module: string): string | null {
  const files = filesText(module);
  const folders = foldersOnOldMain(module).map(folder => (folder ? `${module}/${folder}` : module));
  const sentences = [
    ...(files === null ? [] : [`${module} runs without a part of it: ${files}.`]),
    ...(folders.length === 0 ? [] : [`The main file in the package.json of ${namesOf(folders)} changed, but Node keeps the one it read first until the bot process ends, so this change needs a restart of the bot.`]),
  ];
  if (sentences.length === 0) return null;
  console.warn(`[Reloader] ${sentences.join(' ')}`);
  return sentences.join(' ');
}

export interface CapturedCommand {
  name: string;
  description?: string;
  type: number;
  testOnly: boolean;
}

export function commandsOf(module: LoadedModule): CapturedCommand[] {
  return module.commands
    .filter((c: any) => c && typeof c.name === 'string')
    .map((c: any) => ({
      name: c.name,
      description: c.description,
      type: (c.type ?? ApplicationCommandType.ChatInput) as number,
      testOnly: !!c.testOnly
    }));
}

const keyOf = (c: { name: string; type?: number; testOnly?: boolean }): string => `${c.type ?? ApplicationCommandType.ChatInput}:${!!c.testOnly}:${c.name}`;

/** Those of `commands`, each once, that neither the framework nor a registered module has. */
function withoutOwner(commands: CapturedCommand[]): CapturedCommand[] {
  const standing = new Set(getLocalCommands().map(keyOf));
  return [...new Map(commands.map(c => [keyOf(c), c])).values()].filter(c => !standing.has(keyOf(c)));
}

/** Deletes those of a module's unloaded commands that no module has any more from Discord, whatever Auto Cleanup says. */
export async function deleteModuleCommandsFromDiscord(
  client: Client,
  unloaded: CapturedCommand[]
): Promise<void> {
  if (unloaded.length === 0) return;

  try {
    const commands = withoutOwner(unloaded);
    if (commands.length === 0) return;
    const guildId = process.env.GUILD_ID;
    const application = await resolveClientApplication(client);
    if (!application) {
      console.error(`[Reloader] Commands not deleted from Discord (${commands.map(c => c.name).join(', ')}): the bot application could not be resolved`);
      return;
    }
    const globalCommands = await application.commands.fetch();
    const hasTestOnly = commands.some(c => c.testOnly);
    if (hasTestOnly && !guildId) {
      console.error('[Reloader] Test-only commands not deleted from Discord: GUILD_ID is not set');
    }
    const guildCommands = hasTestOnly && guildId ? await application.commands.fetch({ guildId }) : undefined;

    for (const cmd of commands) {
      if (skipCommand(cmd)) continue;
      const list = cmd.testOnly ? guildCommands : globalCommands;
      if (!list) continue;

      const match = list.find(c => c.name === cmd.name && c.type === cmd.type);
      if (!match) continue;

      try {
        await application.commands.delete(match.id, cmd.testOnly ? guildId : undefined);
        console.log(`[Reloader] Deleted ${cmd.testOnly ? 'local' : 'global'} command "${cmd.name}" from Discord`);
      } catch (err: any) {
        if (err?.code === 10063) {
          console.debug(`[Reloader] Command "${cmd.name}" already gone on Discord (10063)`);
        } else {
          console.error(`[Reloader] Failed to delete command "${cmd.name}":`, err);
        }
      }
    }
  } catch (err) {
    console.error('[Reloader] Failed during targeted command cleanup:', err);
  }
}

/** The modules under a reload mark; the text says what one waits for. */
const reloadingModules = new Map<string, string | undefined>();

/** Decision 60: the apply holds a module's reload mark through its whole run. */
export function isReloading(module: string): boolean {
  return reloadingModules.has(module);
}

/** `waits`: why a reload asked for meanwhile is refused, when the module only waits for its turn. */
export function markReloading(module: string, waits?: string): void {
  reloadingModules.set(module, waits);
}

function busyText(module: string): string {
  const waits = reloadingModules.get(module);
  return waits === undefined ? 'Module is already being reloaded' : `${module} was not reloaded: ${waits}`;
}

export function unmarkReloading(module: string): void {
  reloadingModules.delete(module);
}

function isDisabled(module: string): boolean {
  return [getSourceModulesDir(), getModulesDir()].some(dir => {
    if (fs.existsSync(path.join(dir, `${module}.disabled`))) return true;
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, module, 'module.json'), 'utf-8')).enabled === false;
    } catch {
      return false;
    }
  });
}

/**
 * The modules installed.json lists that are not registered, with those this start left out for an intent, and the
 * registered ones with files that did not load. A disabled module and one being reloaded are in neither. Throws when
 * installed.json cannot be read.
 */
export function leftOutModules(): LeftOut {
  const registered = getModuleRegistry().getAllModules().map(m => m.manifest.name);
  const file = dataPath('global', 'appstore', 'installed.json');
  const installed = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8')).modules ?? {}) : [];
  const forIntent = intentLeftOut();
  const notInstalled = [...forIntent].filter(([name, { dir }]) => !installed.includes(name) && dir !== null && fs.existsSync(dir)).map(([name]) => name);
  const modules = [...installed, ...notInstalled].filter(name => !registered.includes(name) && !isReloading(name) && !isDisabled(name)).sort();
  const byReason = new Map<string, string[]>();
  for (const name of modules) {
    const reason = forIntent.get(name)?.reason.replace(/\.$/, '');
    if (reason) byReason.set(reason, [...(byReason.get(reason) ?? []), name]);
  }
  return {
    modules,
    partOf: registered.filter(name => !isReloading(name) && filesThatDidNotLoad(name).length > 0).sort(),
    ...(byReason.size > 0 ? { reasons: [...byReason].map(([reason, names]) => `${namesOf(names)}: ${reason}`) } : {}),
  };
}

export interface ReloadResult {
  success: boolean;
  moduleName: string;
  error?: string;
  duration?: number;
  /** On a success: the files that did not load and why, and a change that waits for a restart of the bot. */
  note?: string;
  /** On a failure: the module was just updated, its new version did not load, and the files and list entry from before are back. */
  putBack?: true;
}

export interface BulkReloadResult {
  success: boolean;
  reloaded: string[];
  failed: Array<{ moduleName: string; error: string; putBack?: true }>;
  /** The `note` of each reloaded module that has one. */
  notes?: Array<{ moduleName: string; note: string }>;
  compileDuration: number;
  totalDuration: number;
}

const execAsync = promisify(exec);

/**
 * Recompile TypeScript (incremental, non-blocking).
 * Uses async exec so the event loop stays alive (Discord heartbeats, etc.).
 * Serialized: only one recompile runs at a time.
 */
const ASSET_EXTENSIONS = new Set(['.json', '.css', '.html', '.jsx', '.js']);

/** A file, or a folder that could not be read, that was not copied to dist: relative to the build root ('.' for the root), '/'-separated. */
export interface FileNotInDist {
  file: string;
  error: string;
}

function copyBuildAssetsToDist(): FileNotInDist[] {
  const buildRoot = getBuildRoot();
  const distRoot = path.join(process.cwd(), 'dist');
  const notCopied: FileNotInDist[] = [];
  if (!fs.existsSync(buildRoot) || buildRoot === distRoot) return notCopied;

  const walk = (rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(buildRoot, rel), { withFileTypes: true });
    } catch (error) {
      notCopied.push({ file: rel || '.', error: errnoText(error) });
      return;
    }
    for (const entry of entries) {
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(file);
      } else if (ASSET_EXTENSIONS.has(path.extname(entry.name))) {
        const dstPath = path.join(distRoot, file);
        try {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(path.join(buildRoot, file), dstPath);
        } catch (error) {
          notCopied.push({ file, error: errnoText(error) });
        }
      }
    }
  };

  walk('');
  if (notCopied.length > 0) console.error(`[Reloader] ${assetsText(notCopied)}`);
  return notCopied;
}

function assetsText(list: FileNotInDist[], done: 'copied' | 'written' = 'copied'): string {
  return `${list[0].file} could not be ${done} to dist: ${list[0].error}${list.length > 1 ? `, and ${list.length - 1} more` : ''}`;
}

/** The module's own files the compiler could not write, as a text; null when it wrote them all. */
export function notWrittenText(compile: CompileResult, module: string): string | null {
  const own = (compile.notWritten ?? []).filter(({ file }) => file.startsWith(`bot/modules/${module}/`));
  return own.length > 0 ? assetsText(own, 'written') : null;
}

/** The module's own files a compile did not write or copy to dist, as a text; null when all are there. */
export function notInDistText(compile: CompileResult, module: string): string | null {
  const dir = `bot/modules/${module}/`;
  const own = (compile.notCopied ?? []).filter(({ file }) => file === '.' || file.startsWith(dir) || dir.startsWith(`${file}/`));
  return notWrittenText(compile, module) ?? (own.length > 0 ? assetsText(own) : null);
}

/** One tsc error: `file` relative to the working directory, '/'-separated (decision 46). */
export interface CompileDiagnostic {
  file: string;
  line: number;
  code: number;
  text: string;
}

export interface CompileResult {
  success: boolean;
  error?: string;
  duration: number;
  diagnostics: CompileDiagnostic[];
  /** What was not copied beside the compiled files; absent when everything was. */
  notCopied?: FileNotInDist[];
  /** The outputs the compiler could not write, relative to dist; absent when it wrote them all. */
  notWritten?: FileNotInDist[];
}

const DIAGNOSTIC_LINE = /^(.+)\((\d+),(\d+)\): error TS(\d+): (.*)$/;

/** tsc's `<file>(<line>,<col>): error TS<code>: <text>` lines of its stdout and stderr. */
export function parseDiagnostics(output: string, cwd: string = process.cwd()): CompileDiagnostic[] {
  const out: CompileDiagnostic[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC_LINE.exec(raw.trim());
    if (!match) continue;
    const file = path.relative(cwd, path.resolve(cwd, match[1])).split(path.sep).join('/');
    out.push({ file, line: Number(match[2]), code: Number(match[4]), text: match[5] });
  }
  return out;
}

const NOT_WRITTEN_LINE = /^error TS5033: Could not write file '(.+?)': (.*)$/;

function parseNotWritten(output: string, cwd: string): FileNotInDist[] {
  const out: FileNotInDist[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const match = NOT_WRITTEN_LINE.exec(raw.trim());
    if (match) out.push({ file: path.relative(path.join(cwd, 'dist'), path.resolve(cwd, match[1])).split(path.sep).join('/'), error: match[2] });
  }
  return out;
}

/** With its record tsc repeats the same error at the next compile and does not try the file again, so the record goes. */
function noteNotWritten(list: FileNotInDist[], cwd: string): void {
  console.error(`[Reloader] The compiler could not write these files to dist: ${list.map(({ file }) => file).join(', ')} (${list[0].error}); until a compile writes them, each is missing, incomplete or the one from before`);
  const record = path.join(cwd, 'dist', '.tsbuildinfo');
  try {
    fs.rmSync(record, { force: true });
  } catch (error) {
    console.error(`[Reloader] Could not delete the compiler's record ${record} (${errnoText(error)}); the next compile does not try those files again`);
  }
}

// A compile with no incremental record (after any module's dist folder is deleted) is a full one: the boot's bound.
const COMPILE_TIMEOUT_MS = 600_000;

// exec's own time limit answers only once the process has ended, and one that waits for the disk cannot be killed.
const syncDist = (onLate: (answer: Promise<string | null>) => void): Promise<string | null> =>
  syncWithin(() => execAsync('sync -f dist', { cwd: process.cwd() }).then(() => null), onLate);

let compilesBegun = 0;
let lateMark: Promise<void> | null = null;

/** Writes the mark back once a sync that outlasted its wait ends well, unless another compile has begun by then. */
async function markWhenSynced(mark: TakenMark, notes: string[], synced: Promise<string | null>, compile: number): Promise<void> {
  const why = await synced;
  if (compile !== compilesBegun) return;
  if (why !== null) {
    leaveBuildMarkOff(mark, `the sync of the compiled files failed (${why})`);
    return;
  }
  dropCompiledNotes(notes);
  lateMark = putBuildMarkBack(mark).then(onDisk => {
    lateMark = null;
    if (onDisk) console.log(`[Reloader] The compiled files are on disk now and ${mark.file} was written back; the container's next start uses them`);
  });
}

async function compileOnce(timeoutMs: number): Promise<CompileResult> {
  const start = Date.now();
  const compile = ++compilesBegun;
  if (lateMark) await lateMark;
  const dist = path.join(process.cwd(), 'dist');
  const onWindows = process.platform === 'win32';
  let mark: TakenMark | null = null;
  try {
    const text = onWindows ? null : readBuildMark(dist);
    if (text !== null) mark = await takeBuildMark(dist, text);
  } catch (error) {
    const why = `nothing was compiled, because ${buildMarkOf(dist)} could not be removed first: ${errnoText(error)}`;
    console.error(`[Reloader] ${why}`);
    return { success: false, error: why, duration: Date.now() - start, diagnostics: [] };
  }

  const notes = endedChangeNotes(dist);
  compileStarted();
  let run: TscRun;
  try {
    run = await compileTsc(timeoutMs);
  } finally {
    compileEnded();
  }
  const { result } = run;
  let unsure = run.unfinished;
  const late: { sync?: Promise<string | null> } = {};
  if (unsure === null && !onWindows) {
    const why = await syncDist(answer => { late.sync = answer; });
    if (why !== null) {
      console.warn(`[Reloader] The compile ${result.success ? 'succeeded' : 'ended with type errors'}, but can't confirm that its files in ${dist} are on disk (${why}); a power cut now can leave some of them incomplete`);
      unsure = "can't confirm that the compiled files are on disk";
    }
  }
  if (unsure === null && result.notCopied) unsure = assetsText(result.notCopied);
  if (unsure === null) dropCompiledNotes(notes);
  if (mark) {
    const [first] = result.diagnostics;
    if (first) mark.typeError = `${first.file}(${first.line}): error TS${first.code}: ${first.text}`;
    const synced = result.notCopied || mark.unsynced !== null ? undefined : late.sync;
    if (unsure === null && mark.unsynced !== null) unsure = "can't confirm that its removal is on disk";
    if (unsure === null) await putBuildMarkBack(mark);
    else {
      leaveBuildMarkOff(mark, unsure, synced !== undefined);
      if (synced) void markWhenSynced(mark, notes, synced, compile);
    }
  }
  return { ...result, duration: Date.now() - start };
}

interface TscRun {
  result: Omit<CompileResult, 'duration'>;
  /** Why the compiler may not have written all its files; null when it did. */
  unfinished: string | null;
}

async function compileTsc(timeoutMs: number): Promise<TscRun> {
  try {
    const tscBin = path.join(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    await execAsync(`"${tscBin}" -p tsconfig.json`, {
      cwd: process.cwd(),
      timeout: timeoutMs
    });
    const notCopied = copyBuildAssetsToDist();
    return { result: { success: true, diagnostics: [], ...(notCopied.length > 0 ? { notCopied } : {}) }, unfinished: null };
  } catch (error: any) {
    const stderr = error.stderr?.toString() || error.message || 'Unknown compilation error';
    const output = `${error.stdout?.toString() ?? ''}\n${error.stderr?.toString() ?? ''}`;
    const diagnostics = parseDiagnostics(output);
    // tsconfigprod.json has no noEmitOnError: with type errors the JS is still emitted, and its assets go beside it.
    const notCopied = diagnostics.length > 0 ? copyBuildAssetsToDist() : [];
    const notWritten = parseNotWritten(output, process.cwd());
    if (notWritten.length > 0) noteNotWritten(notWritten, process.cwd());
    return {
      result: { success: false, error: stderr, diagnostics, ...(notCopied.length > 0 ? { notCopied } : {}), ...(notWritten.length > 0 ? { notWritten } : {}) },
      unfinished: unfinishedText(error, output, diagnostics, timeoutMs),
    };
  }
}

/** An error tsc gives no file for, such as TS5033 for an output it could not write. */
const FILELESS_ERROR = /^error TS\d+: .*$/m;

function unfinishedText(error: any, output: string, diagnostics: CompileDiagnostic[], timeoutMs: number): string | null {
  if (error.killed) return `the compiler was stopped at its limit of ${timeoutMs / 1000} s`;
  const fileless = FILELESS_ERROR.exec(output);
  if (fileless) return `the compiler may not have written all its files (${fileless[0].trim()})`;
  // A string code is Node's own (a start that failed, an output over its limit); tsc's exit code is a number.
  if (diagnostics.length === 0 || error.signal || typeof error.code === 'string') {
    return `the compiler did not finish (${String(error.message ?? error).split('\n')[0]})`;
  }
  return null;
}

let compileRun: Promise<CompileResult> | null = null;
let compileNext: { timeoutMs: number; result: Promise<CompileResult> } | null = null;

function startCompile(timeoutMs: number): Promise<CompileResult> {
  const run = compileOnce(timeoutMs).finally(() => {
    if (compileRun === run) compileRun = null;
  });
  compileRun = run;
  return run;
}

/**
 * Recompile TypeScript (incremental, non-blocking). A call while a compile runs waits for it to end and shares the
 * next one, which starts after every call that joined it, so every caller gets a compile that started after its call
 * (decision 46). A shared compile runs with the largest `timeoutMs` of its callers (81).
 */
export function recompileTypeScript(opts: { timeoutMs?: number } = {}): Promise<CompileResult> {
  const timeoutMs = opts.timeoutMs ?? COMPILE_TIMEOUT_MS;
  if (compileNext) {
    compileNext.timeoutMs = Math.max(compileNext.timeoutMs, timeoutMs);
    return compileNext.result;
  }
  if (!compileRun) return startCompile(timeoutMs);
  const next: { timeoutMs: number; result: Promise<CompileResult> } = { timeoutMs, result: Promise.resolve(null as unknown as CompileResult) };
  next.result = compileRun.then(() => undefined, () => undefined).then(() => {
    compileNext = null;
    return startCompile(next.timeoutMs);
  });
  compileNext = next;
  return next.result;
}

const ownFile = (file: string, moduleName: string): boolean => `/${file}`.includes(`/bot/modules/${moduleName}/`);

/** Files that do not compile are then what keeps the module from loading, whatever intent the version before them needed. */
function dropIntentReason(moduleName: string, compile: CompileResult): void {
  if (compile.diagnostics.some(diag => ownFile(diag.file, moduleName))) forgetIntentLeftOut(moduleName);
}

/**
 * Find a module's manifest by name and pass it through the boot loader's gates.
 * Two manifests with one name are refused: boot would load only the first, and
 * a reload by name cannot tell which copy is meant.
 */
function resolveHotLoad(
  client: Client,
  moduleName: string
): { manifest: ModuleManifest; modulePath: string } | { error: string; refused?: 'intent' } {
  const matches: Array<{ manifest: ModuleManifest; manifestPath: string }> = [];
  for (const manifestPath of findModuleManifests()) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (manifest.name === moduleName) matches.push({ manifest, manifestPath });
    } catch {
      continue;
    }
  }
  if (matches.length === 0) return { error: 'Module manifest not found' };
  if (matches.length > 1) {
    return {
      error: `Two modules are named "${moduleName}" (${matches.map(m => path.dirname(m.manifestPath)).join(', ')}); remove or rename one, then restart the bot`
    };
  }
  const refusal = hotLoadRefusal(matches[0].manifest, client);
  if (refusal) return { error: refusal, ...(waitsForRestart(refusal) ? { refused: 'intent' as const } : {}) };
  forgetIntentLeftOut(moduleName);
  return { manifest: matches[0].manifest, modulePath: path.dirname(matches[0].manifestPath) };
}

/**
 * After loading a module, register its events/panels/commands and call lifecycle hooks.
 * ModuleLoader.loadModule() only creates the LoadedModule, it doesn't attach to the client.
 */
function registerReloadedModule(client: Client, module: LoadedModule, start: ModuleStart): Promise<void> {
  return outsideModules(() => registerCopy(client, module, start));
}

async function registerCopy(client: Client, module: LoadedModule, start: ModuleStart): Promise<void> {
  // NB4 decision 6: a compile or load that ran across the deadline or a loss registers nothing and calls no module code.
  if (stoppedServing()) throw new Error(STOPPED_SERVING_TEXT);
  const registry = getModuleRegistry();
  beginHotLoad(module);
  registry.register(module);

  // Register event listeners via EventManager
  const eventManager = getModuleEventManager();
  for (const [eventName, handlers] of module.events) {
    for (const handler of handlers) {
      if (typeof handler === 'function') {
        eventManager.registerListener(module.manifest.name, eventName, handler);
      }
    }
  }

  // Register module-defined panels
  try {
    const panelManager = getPanelManager();
    for (const panel of module.panels) {
      if (panel?.id) {
        panelManager.registerPanel(panel);
      }
    }

    // Generate and register auto-created settings panels from settingsSchema.json
    clearSchemaCache();
    const modulesWithSettings = getModulesWithSettings(true);
    const thisModule = modulesWithSettings.find(m => m.name === module.manifest.name);
    if (thisModule) {
      const settingsPanels = createAllSettingsPanels([thisModule]);
      for (const panel of settingsPanels) {
        panelManager.registerPanel(panel);
      }
    }
  } catch {
    // panelManager may not be initialized
  }

  // Run command initializers (button/dropdown/modal handlers). Their promises are settled together from the calls on
  // (decision 99), so one that rejects while onLoad runs has a handler; the turn awaits them after the hooks.
  const initializing: Promise<unknown>[] = [];
  for (const command of module.commands) {
    if (typeof command.initialize === 'function') {
      if (start.turnAt === null) start.turnAt = Date.now();
      try {
        const returned: unknown = runAsModule(module.manifest.name, () => command.initialize(client));
        if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') initializing.push(Promise.resolve(returned));
      } catch (error) {
        console.error(`[Reloader] Command initialize failed for ${module.manifest.name}:`, error);
      }
    }
  }
  const settled = Promise.allSettled(initializing);

  // Call onLoad hook
  if (module.hooks?.onLoad) {
    try {
      await runAsModule(module.manifest.name, () => module.hooks!.onLoad!({
        client,
        manifest: module.manifest,
        modulePath: module.path,
        dataPath: getModuleDataPath(module.manifest.name)
      }));
    } catch (error) {
      console.error(`[Reloader] onLoad hook failed for ${module.manifest.name}:`, error);
    }
  }

  if (stoppedServing()) throw new Error(STOPPED_SERVING_TEXT);
  // Call onReady hook; one that comes before the first login waits for runReadyHooks
  if (endHotLoad(client, module)) {
    try {
      await runAsModule(module.manifest.name, () => module.hooks!.onReady!({
        client,
        manifest: module.manifest,
        modulePath: module.path,
        dataPath: getModuleDataPath(module.manifest.name)
      }));
    } catch (error) {
      console.error(`[Reloader] onReady hook failed for ${module.manifest.name}:`, error);
    }
  }

  // Re-apply component toggle state (keep disabled components off after reload)
  await applyComponentToggleState(client, module);

  await initializerTurn(module.manifest.name, start, settled);

  console.log(`[Reloader] Reloaded: ${module.manifest.displayName} v${module.manifest.version} (${module.commands.length} commands, ${module.events.size} event types, ${module.panels.length} panels)`);
}

const firstRejection = (results: PromiseSettledResult<unknown>[]): PromiseRejectedResult | undefined =>
  results.find((r): r is PromiseRejectedResult => r.status === 'rejected');

/**
 * The turn of a running bot (decisions 67, 78, 89, 99 and 101): the initializers' promises awaited up to 60 s. All
 * settled: the start ends there, a rejection being the module's load failure. Past 60 s: T27, the window closes, the
 * start is late, and a task nothing awaits ends it when they settle or at 10 minutes from the turn's begin (T29).
 */
async function initializerTurn(name: string, start: ModuleStart, settled: Promise<PromiseSettledResult<unknown>[]>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<'bound'>(resolve => {
    timer = setTimeout(() => resolve('bound'), INITIALIZER_WAIT_MS);
  });
  const outcome = await Promise.race([settled, bound]);
  clearTimeout(timer);
  if (outcome !== 'bound') {
    const rejected = firstRejection(outcome);
    if (rejected) {
      console.error(`[Reloader] Command initialize failed for ${name}:`, rejected.reason);
      recordLoadFailure(name);
      await endStart(start, { rejected: rejected.reason });
    } else {
      await endStart(start, 'ok');
    }
    return;
  }
  const tails = applyTails(start);
  console.warn(`[Reloader] ${name}'s initializers did not finish within 60 s; the reload goes on and waits up to 10 minutes for them${tails.t27}`);
  closeWindow(start);
  markLate(start);
  const lateAt = (start.turnAt ?? Date.now()) + INITIALIZER_LATE_MS;
  void (async () => {
    try {
      let lateTimer: NodeJS.Timeout | undefined;
      const lateBound = new Promise<'bound'>(resolve => {
        lateTimer = setTimeout(() => resolve('bound'), Math.max(0, lateAt - Date.now()));
        lateTimer.unref?.();
      });
      const late = await Promise.race([settled, lateBound]);
      clearTimeout(lateTimer);
      let result: StartResult = 'ok';
      if (late === 'bound') {
        console.error(`[Reloader] ${name}'s initializers did not finish within 10 minutes; the bot counts ${name} as started${tails.t29}`);
        result = 'bound';
      } else {
        const rejected = firstRejection(late);
        if (rejected) {
          result = { rejected: rejected.reason };
          if (!applyOfStart(start)) console.error(`[Reloader] Command initialize failed for ${name}:`, rejected.reason);
        }
      }
      await endStart(start, result);
    } catch (error) {
      startEndFailed(start, error);
    }
  })();
}

/**
 * The step before every hot load, for one module or several: the registered copy is unloaded, and no file under the
 * module's folder stays in require.cache, also when no copy is registered (a version whose load failed leaves its files
 * there). Answers the unloaded copy's commands.
 */
async function clearForLoad(moduleName: string, modulePath: string): Promise<CapturedCommand[]> {
  const registry = getModuleRegistry();
  const existing = registry.getModule(moduleName);
  if (existing) {
    await registry.unloadModule(moduleName);
    getMetricsCollector().dropModule(moduleName);
  }
  dropModuleFiles(modulePath);
  return existing ? commandsOf(existing) : [];
}

/**
 * After a hot load that threw: what the new copy had registered is unloaded, and its commands join `unloaded`. Answers
 * whether no copy of the module is registered. A process that stopped serving runs no module code and restarts, so
 * there it does nothing.
 */
async function clearFailedLoad(moduleName: string, unloaded: CapturedCommand[]): Promise<boolean> {
  if (stoppedServing()) return false;
  const registry = getModuleRegistry();
  try {
    const partial = registry.getModule(moduleName);
    if (partial) {
      await registry.unloadModule(moduleName);
      unloaded.push(...commandsOf(partial));
      getMetricsCollector().dropModule(moduleName);
    }
  } catch (error) {
    console.error(`[Reloader] Could not remove what the failed load of ${moduleName} left:`, error);
  }
  return !registry.getModule(moduleName);
}

/** Commands of unloaded copies that may still be the module's: see keepForLater. */
const undecided = new Map<string, CapturedCommand[]>();

/** Notes commands of an unloaded copy for the module's next removeDeadCommands or unload, while it is not known which the module keeps. */
export function keepForLater(moduleName: string, commands: CapturedCommand[]): void {
  if (commands.length > 0) undecided.set(moduleName, [...(undecided.get(moduleName) ?? []), ...commands]);
}

/** The reason last logged for each module whose commands another machine keeps on Discord. */
const keptLogged = new Map<string, string>();

/**
 * Deletes commands that this machine no longer has from Discord, where every machine of the bot shares them. While
 * another machine runs a version of the module that this one does not, or may run one, or while that cannot be read,
 * they wait for removeUnservedCommands. Answers whether they were dealt with.
 */
async function deleteUnserved(client: Client, moduleName: string, commands: CapturedCommand[]): Promise<boolean> {
  const standing = withoutOwner(commands);
  const others = standing.length > 0 ? await otherMachines(moduleName) : null;
  if (others) {
    keepForLater(moduleName, standing);
    const why = keptText(moduleName, others, !!getModuleRegistry().getModule(moduleName));
    if (keptLogged.get(moduleName) !== why) console.log(`[Reloader] Kept the commands of ${moduleName} on Discord (${standing.map(c => c.name).join(', ')}): ${why}`);
    keptLogged.set(moduleName, why);
    return false;
  }
  keptLogged.delete(moduleName);
  await deleteModuleCommandsFromDiscord(client, commands);
  return true;
}

/** The pass's look at the commands that deleteUnserved left on Discord. */
export async function removeUnservedCommands(client: Client): Promise<void> {
  for (const moduleName of [...undecided.keys()]) {
    if (isReloading(moduleName) || startStateOf(moduleName)) continue;
    await removeDeadCommands(client, moduleName, []);
  }
}

function takeUndecided(moduleName: string): CapturedCommand[] {
  const commands = undecided.get(moduleName) ?? [];
  undecided.delete(moduleName);
  return commands;
}

/**
 * Removes the commands of unloaded copies from Discord, as at an uninstall, except those that a registered module has.
 * An apply calls it only once the previous version had its turn: Discord keeps a command's permissions under its id, and
 * a command that is deleted and created again gets a new one. A copy whose command file did not load, or that says its commands
 * are unknown, does not tell which it has, so there they wait for its next load. Commands another machine may serve wait too.
 */
export async function removeDeadCommands(client: Client, moduleName: string, commands: CapturedCommand[]): Promise<void> {
  if (stoppedServing()) return;
  const dead = [...takeUndecided(moduleName), ...commands];
  if (dead.length === 0) return;
  const registered = getModuleRegistry().getModule(moduleName);
  if (registered && (registered.commandsUnknown || filesThatDidNotLoad(moduleName).some(({ file }) => file.startsWith('commands/')))) {
    keepForLater(moduleName, dead);
    return;
  }
  try {
    if (await deleteUnserved(client, moduleName, dead) && !registered) await reRegisterSlashCommands(client, { runOrphanCleanup: false });
  } catch (error) {
    console.error(`[Reloader] Could not remove the commands of ${moduleName} from Discord:`, error);
  }
}

/**
 * Before a registration: a machine on another version deletes commands that no row speaks for. `ran` is the version that
 * ran before the load.
 */
async function tellVersion(moduleName: string, ran: string | null): Promise<void> {
  if (runningHere(moduleName) === ran) return;
  const why = await tellRunning(moduleName);
  if (why !== null) console.error(`[Reloader] Could not record in the database which version of ${moduleName} runs on this machine (${why}); a later check tries again, and until then another machine may delete the commands of this version from Discord`);
}

/** A load of one module and its outcome; `start` and `late` when a start was opened (decision 91). */
export interface UnmarkedLoad extends ReloadResult {
  start?: ModuleStart;
  late?: boolean;
  /** startModule refused it: a version held back in place, or an open start of the module. 'intent': only this session's intents keep it from loading. */
  refused?: 'held' | 'starting' | 'intent';
  /** The load failed after the module's copy was unloaded, so no copy of it runs; `error` is the cause alone. */
  notRunning?: true;
  /** The commands of the copies this load unloaded; the caller hands them to removeDeadCommands once it is settled which version runs. */
  unloaded?: CapturedCommand[];
}

/**
 * Decision 60: the body of a reload after its compile, with no reload mark of its own (the caller holds it): the
 * module's start and its window opened, then inside the window the old copy's unload, the load, the registration and the
 * initializer turn. A load that throws leaves no copy of the module running. Its `finally` ends the start `{ failed }`
 * unless the turn ended it or made it late (99).
 */
export async function loadModuleUnmarked(client: Client, moduleName: string): Promise<UnmarkedLoad> {
  const t0 = Date.now();
  let start: ModuleStart | null = null;
  let failure: unknown;
  let unloaded: CapturedCommand[] | null = null;
  let loaded = false;
  try {
    if (stoppedServing()) return { success: false, moduleName, error: STOPPED_SERVING_TEXT, duration: Date.now() - t0 };
    const existingModule = getModuleRegistry().getModule(moduleName);
    const target = resolveHotLoad(client, moduleName);
    if ('error' in target) {
      recordLoadFailure(moduleName);
      return { success: false, moduleName, error: target.error, duration: Date.now() - t0, ...(target.refused ? { refused: target.refused } : {}) };
    }
    const { manifest, modulePath } = target;
    await readAhead(modulePath);
    if (stoppedServing()) return { success: false, moduleName, error: STOPPED_SERVING_TEXT, duration: Date.now() - t0 };
    const opened = startModule(moduleName, startShaOf(moduleName), manifest.version, modulePath);
    if (opened === 'held' || opened === 'starting') {
      return { success: false, moduleName, error: refusedLoad(moduleName, manifest.version, opened), duration: Date.now() - t0, refused: opened };
    }
    start = opened;
    openWindow(start);
    try {
      unloaded = await clearForLoad(moduleName, modulePath);
      const newModule = await new ModuleLoader().loadModule(manifest, modulePath);
      await registerReloadedModule(client, newModule, start);
      loaded = true;
    } finally {
      closeWindow(start);
    }

    await tellVersion(moduleName, existingModule?.sha ?? null);
    await reRegisterSlashCommands(client, { runOrphanCleanup: false });

    const action = existingModule ? 'Reloaded' : 'Loaded';
    console.log(`[Reloader] ${action}: ${moduleName} (${Date.now() - t0}ms)`);
    const note = noteOf(moduleName);
    return { success: true, moduleName, duration: Date.now() - t0, start, late: start.late, unloaded, ...(note === null ? {} : { note }) };
  } catch (error: any) {
    failure = error;
    recordLoadFailure(moduleName);
    const notRunning = unloaded !== null && !loaded && await clearFailedLoad(moduleName, unloaded);
    return {
      success: false, moduleName, error: error?.message || String(error), duration: Date.now() - t0,
      ...(start ? { start, late: start.late } : {}), ...(notRunning ? { notRunning } : {}), ...(unloaded ? { unloaded } : {}),
    };
  } finally {
    if (start && !start.late) await endStart(start, { failed: failure ?? new Error('the load did not finish') });
  }
}

/** Decision 60: `unloadModuleFromMemory`'s body after its reload-mark check. */
export async function unloadModuleUnmarked(client: Client, moduleName: string): Promise<ReloadResult> {
  const start = Date.now();
  const registry = getModuleRegistry();
  const existingModule = registry.getModule(moduleName);

  if (!existingModule) {
    await deleteUnserved(client, moduleName, takeUndecided(moduleName));
    return { success: true, moduleName, duration: Date.now() - start };
  }

  const capturedCommands = [...takeUndecided(moduleName), ...commandsOf(existingModule)];

  try {
    await registry.unloadModule(moduleName);
    getMetricsCollector().dropModule(moduleName);
    if (await deleteUnserved(client, moduleName, capturedCommands)) await reRegisterSlashCommands(client, { runOrphanCleanup: false });

    console.log(`[Reloader] Unloaded: ${moduleName} (${Date.now() - start}ms)`);
    return { success: true, moduleName, duration: Date.now() - start };
  } catch (error: any) {
    return { success: false, moduleName, error: error.message || String(error), duration: Date.now() - start };
  }
}

/**
 * Reload a single module by name.
 * Works for both existing modules (unload → reload) and fresh installs (just load).
 */
export async function reloadModule(client: Client, moduleName: string): Promise<ReloadResult> {
  beginReload();
  try {
    return await reloadModuleBody(client, moduleName);
  } finally {
    endReload();
  }
}

/** One module's compile and load; `cause` is the bare reason of a failure and `refused` a load that was not tried. */
interface OneLoad {
  success: boolean;
  error?: string;
  cause?: string;
  note?: string;
  refused?: true;
  /** A failure of the module's own files; one that has another reason can pass. */
  ownFiles?: boolean;
  /** The loader went on without the files that failed, so the new copy runs. */
  inPart?: true;
  /** The copy that a load counted as failed left registered. */
  failedCopy?: LoadedModule;
  unloaded: CapturedCommand[];
}

/** Whether the module's version from before its update is kept until the new files have loaded. */
const updateWaits = (moduleName: string): boolean => !stoppedServing() && previousVersionOf(moduleName) !== null;

/**
 * Why a module is not loaded after this compile; null when it is. With `besideOthers`, for an update and the version put
 * back after one, type errors count only in the module's own files, as in an apply (moduleApply.ts).
 */
function notCompiled(moduleName: string, compile: CompileResult, besideOthers: boolean): { error: string; ownFiles: boolean } | null {
  if (!compile.success) {
    const own = compile.diagnostics.find(diag => ownFile(diag.file, moduleName));
    if (besideOthers && own) return { error: `${own.file}:${own.line} ${own.text}`, ownFiles: true };
    if (!besideOthers || compile.diagnostics.length === 0) return { error: `Compilation failed: ${compile.error}`, ownFiles: false };
  }
  const missing = notInDistText(compile, moduleName);
  return missing === null ? null : { error: missing, ownFiles: false };
}

/** The files of the registered copy whose failure its load recorded; none when no copy is registered. */
function recordedFiles(moduleName: string): FileNotLoaded[] {
  const module = getModuleRegistry().getModule(moduleName);
  if (!module) return [];
  const recorded = new Set(getLoadFailures().map(what => path.resolve(what)));
  return filesThatDidNotLoad(moduleName).filter(({ file }) => recorded.has(path.resolve(module.path, file)));
}

/** recordedFiles of the version from before a waiting update; none when that version is not the one that runs. */
function recordedBefore(moduleName: string): FileNotLoaded[] {
  const previous = previousVersionOf(moduleName);
  return previous && lastLoadedBefore(moduleName, previous.at) ? recordedFiles(moduleName) : [];
}

/** Why the load of an update counts as failed although the loader went on, as in an apply; null when it does not. `before`: its recordedBefore, read before the load. */
function failedUpdate(moduleName: string, before: FileNotLoaded[], start: ModuleStart | undefined): { cause: string; error: string } | null {
  if (!updateWaits(moduleName)) return null;
  const rejected = start && !start.late ? startFailureOf(start) : undefined;
  if (rejected !== undefined) return { cause: rejected, error: rejected };
  const fresh = recordedFiles(moduleName).filter(({ file }) => !before.some(f => f.file === file));
  if (fresh.length === 0) return null;
  return { cause: fresh.map(({ file, error }) => `${file}: ${error}`).join(', '), error: filesText(moduleName)! };
}

async function loadCompiled(client: Client, moduleName: string, compile: CompileResult, besideOthers = updateWaits(moduleName)): Promise<OneLoad> {
  const why = notCompiled(moduleName, compile, besideOthers);
  if (why) {
    dropIntentReason(moduleName, compile);
    recordLoadFailure(moduleName);
    return { success: false, ...why, unloaded: [] };
  }
  const running = getModuleRegistry().getModule(moduleName);
  const before = recordedBefore(moduleName);
  const loaded = await loadModuleUnmarked(client, moduleName);
  const failed = loaded.success ? failedUpdate(moduleName, before, loaded.start) : null;
  const registered = getModuleRegistry().getModule(moduleName);
  return {
    success: loaded.success && failed === null, unloaded: loaded.unloaded ?? [],
    // A load that threw with its copy registered failed at Discord's command list.
    ownFiles: failed !== null || loaded.unloaded === undefined || loaded.notRunning === true,
    ...(loaded.error === undefined ? {} : { error: loaded.notRunning ? notRunningText(moduleName, loaded.error, await runsOn(moduleName)) : loaded.error, cause: loaded.error }),
    ...(failed ? { ...failed, inPart: true as const } : {}),
    ...(registered && registered !== running ? { failedCopy: registered } : {}),
    ...(loaded.note === undefined ? {} : { note: loaded.note }),
    ...(loaded.refused === undefined ? {} : { refused: true as const }),
  };
}

/** Loads the version from before the update once it is back. When that fails too, the copy the failed update left does not go on running. */
async function loadPutBack(client: Client, moduleName: string, compile: CompileResult, failedCopy: LoadedModule | undefined): Promise<OneLoad> {
  const again = await loadCompiled(client, moduleName, compile, true);
  if (!again.success && failedCopy && getModuleRegistry().getModule(moduleName) === failedCopy) await clearFailedLoad(moduleName, again.unloaded);
  return again;
}

/** After an update failed: the version from before goes back in place. Null when there is none to put back. */
async function putBackFiles(moduleName: string, ownFiles: boolean): Promise<{ failed?: string } | null> {
  if (!updateWaits(moduleName)) return null;
  try {
    const { getAppStoreManager } = await import('./appStoreManager');
    return await getAppStoreManager().putBackPreviousVersion(moduleName, ownFiles);
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

function stillNewText(moduleName: string, error: string, failed: string): string {
  const text = `${error}${/[.!?]$/.test(error) ? '' : '.'} The version of ${moduleName} from before the update could not be put back (${failed}), so the new files stay in place.`;
  console.error(`[Reloader] ${text}`);
  return text;
}

function putBackText(moduleName: string, cause: string, again: OneLoad): string {
  const back = again.success ? 'is back and runs' : `is back, but it did not load either (${again.cause ?? again.error})`;
  const text = `${moduleName} was not updated: its new files did not load (${cause}). The version from before ${back}.${again.success && again.note ? ` ${again.note}` : ''}`;
  console.error(`[Reloader] ${text}`);
  return text;
}

async function reloadModuleBody(client: Client, moduleName: string): Promise<ReloadResult> {
  if (reloadingModules.has(moduleName)) {
    return { success: false, moduleName, error: busyText(moduleName) };
  }

  const unfinished = unfinishedChange(moduleName);
  if (unfinished) return { success: false, moduleName, error: unfinished };

  markReloading(moduleName);
  const start = Date.now();

  try {
    // Nothing is unloaded before the compile, so a compile that fails leaves the running copy in place.
    const loaded = await loadCompiled(client, moduleName, await recompileTypeScript());
    let { success, error } = loaded;
    let putBack = false;
    if (success) {
      dropPreviousVersion(moduleName);
    } else if (!loaded.refused) {
      const back = await putBackFiles(moduleName, loaded.ownFiles === true);
      if (back?.failed !== undefined) {
        error = stillNewText(moduleName, error!, back.failed);
      } else if (back) {
        const again = await loadPutBack(client, moduleName, await recompileTypeScript(), loaded.failedCopy);
        loaded.unloaded.push(...again.unloaded);
        error = putBackText(moduleName, loaded.cause ?? error!, again);
        putBack = true;
      } else if (loaded.inPart) {
        success = true;
        error = undefined;
      }
    }
    await removeDeadCommands(client, moduleName, loaded.unloaded);
    return {
      success, moduleName, ...(error === undefined ? {} : { error }), duration: Date.now() - start,
      ...(!success || loaded.note === undefined ? {} : { note: loaded.note }), ...(putBack ? { putBack: true as const } : {}),
    };
  } finally {
    reloadingModules.delete(moduleName);
  }
}

/**
 * Unload a module from memory (for uninstall).
 * Removes events, panels, commands, cache. Module is fully gone from runtime.
 */
export async function unloadModuleFromMemory(client: Client, moduleName: string): Promise<ReloadResult> {
  if (reloadingModules.has(moduleName)) {
    return { success: false, moduleName, error: 'Module is currently being reloaded' };
  }
  return unloadModuleUnmarked(client, moduleName);
}

/**
 * Reload multiple modules. Recompiles once, then reloads each module.
 */
export async function reloadModules(client: Client, moduleNames: string[]): Promise<BulkReloadResult> {
  beginReload();
  try {
    return await reloadModulesBody(client, moduleNames);
  } finally {
    endReload();
  }
}

async function reloadModulesBody(client: Client, moduleNames: string[]): Promise<BulkReloadResult> {
  // Filter out modules that are already being reloaded
  const available = moduleNames.filter(n => !reloadingModules.has(n));
  const skipped = moduleNames.filter(n => reloadingModules.has(n));

  const start = Date.now();
  const result: BulkReloadResult = {
    success: true,
    reloaded: [],
    failed: skipped.map(n => ({ moduleName: n, error: busyText(n) })),
    compileDuration: 0,
    totalDuration: 0
  };

  for (const name of available) markReloading(name);
  const starts: ModuleStart[] = [];
  let thrown: unknown;
  /** The updates that failed and whose files from before are back; those load last. */
  const back: Array<{ failure: BulkReloadResult['failed'][number]; cause: string; failedCopy?: LoadedModule }> = [];
  const unloaded = new Map<string, CapturedCommand[]>();
  const fail = (moduleName: string, error: string): BulkReloadResult['failed'][number] => {
    const failure = { moduleName, error };
    result.failed.push(failure);
    return failure;
  };
  const putBack = async (failure: BulkReloadResult['failed'][number], cause: string, ownFiles: boolean, failedCopy?: LoadedModule): Promise<boolean> => {
    const answer = await putBackFiles(failure.moduleName, ownFiles);
    if (answer?.failed !== undefined) failure.error = stillNewText(failure.moduleName, failure.error, answer.failed);
    else if (answer) back.push({ failure, cause, failedCopy });
    return answer !== null;
  };
  const loadedWell = (name: string): void => {
    result.reloaded.push(name);
    dropPreviousVersion(name);
    const note = noteOf(name);
    if (note !== null) (result.notes ??= []).push({ moduleName: name, note });
  };

  try {
    // 1. Single recompile for all changes, so the gate reads the manifest the compile produced
    let compile = await recompileTypeScript();
    result.compileDuration = compile.duration;

    // The updates that do not compile go back first, so that their files keep no other module from loading.
    let left = available;
    for (;;) {
      const bad = left.flatMap(name => {
        const why = updateWaits(name) ? notCompiled(name, compile, true) : null;
        return why ? [{ name, why }] : [];
      });
      if (bad.length === 0) break;
      for (const { name, why } of bad) {
        dropIntentReason(name, compile);
        recordLoadFailure(name);
        await putBack(fail(name, why.error), why.error, why.ownFiles);
      }
      left = left.filter(name => !bad.some(b => b.name === name));
      compile = await recompileTypeScript();
    }

    // Each module's start opens before step 2's unloads (decision 89); a refused one is neither unloaded nor loaded.
    const targets = new Map<string, { manifest: ModuleManifest; modulePath: string; start: ModuleStart }>();
    /** The other updates that failed; their files go back once every load was tried. */
    const failedUpdates: Array<() => Promise<unknown>> = [];
    for (const name of left) {
      if (stoppedServing()) {
        fail(name, STOPPED_SERVING_TEXT);
        continue;
      }
      const unfinished = unfinishedChange(name);
      if (unfinished) {
        fail(name, unfinished);
        continue;
      }
      const why = notCompiled(name, compile, updateWaits(name));
      if (why) {
        dropIntentReason(name, compile);
        recordLoadFailure(name);
        fail(name, why.error);
        continue;
      }
      const target = resolveHotLoad(client, name);
      if ('error' in target) {
        recordLoadFailure(name);
        const failure = fail(name, target.error);
        if (!target.refused) failedUpdates.push(() => putBack(failure, target.error, true));
        continue;
      }
      await readAhead(target.modulePath);
      if (stoppedServing()) {
        result.failed.push({ moduleName: name, error: STOPPED_SERVING_TEXT });
        continue;
      }
      const opened = startModule(name, startShaOf(name), target.manifest.version, target.modulePath);
      if (opened === 'held' || opened === 'starting') {
        fail(name, refusedLoad(name, target.manifest.version, opened));
        continue;
      }
      starts.push(opened);
      targets.set(name, { ...target, start: opened });
    }
    const accepted = [...targets.keys()];

    // 2. Unload only the accepted modules, all before the first load: one may import another's files
    const before = new Map(accepted.map(name => [name, recordedBefore(name)]));
    const ran = new Map(accepted.map(name => [name, runningHere(name)]));
    for (const name of accepted) unloaded.set(name, await clearForLoad(name, targets.get(name)!.modulePath));

    // 3. Reload each module via ModuleLoader
    const loader = new ModuleLoader();
    for (const name of accepted) {
      const { manifest, modulePath, start: begun } = targets.get(name)!;
      try {
        openWindow(begun);
        try {
          await registerReloadedModule(client, await loader.loadModule(manifest, modulePath), begun);
        } finally {
          closeWindow(begun);
        }
        const failed = failedUpdate(name, before.get(name)!, begun);
        if (failed) {
          const failedCopy = getModuleRegistry().getModule(name);
          failedUpdates.push(async () => {
            const failure = { moduleName: name, error: failed.error };
            if (await putBack(failure, failed.cause, true, failedCopy)) result.failed.push(failure);
            else loadedWell(name);
          });
        } else {
          loadedWell(name);
        }
      } catch (error: any) {
        recordLoadFailure(name);
        const cause = error?.message || String(error);
        const notRunning = await clearFailedLoad(name, unloaded.get(name)!);
        const failure = fail(name, notRunning ? notRunningText(name, cause, await runsOn(name)) : cause);
        failedUpdates.push(() => putBack(failure, cause, true));
        if (!begun.late) await endStart(begun, { failed: error });
      }
    }

    // 4. Compile and load what was put back
    const compiled = back.length;
    for (const settle of failedUpdates) await settle();
    if (back.length > compiled) compile = await recompileTypeScript();
    for (const { failure, cause, failedCopy } of back) {
      const again = await loadPutBack(client, failure.moduleName, compile, failedCopy);
      unloaded.set(failure.moduleName, [...(unloaded.get(failure.moduleName) ?? []), ...again.unloaded]);
      failure.error = putBackText(failure.moduleName, cause, again);
      failure.putBack = true;
    }

    // Discord is asked only now: the modules after a failed one are unloaded until their own load.
    for (const [name, sha] of ran) await tellVersion(name, sha);
    for (const [name, commands] of unloaded) await removeDeadCommands(client, name, commands);
    if (result.reloaded.length > 0) {
      await reRegisterSlashCommands(client, { runOrphanCleanup: false });
    }

    result.success = result.failed.length === 0;
    result.totalDuration = Date.now() - start;
    return result;
  } catch (error) {
    thrown = error;
    throw error;
  } finally {
    // Decision 106: no start of this run stays open past it, whatever threw; a late one is its late task's.
    for (const begun of starts) {
      if (!begun.late) await endStart(begun, { failed: thrown ?? new Error('the load did not finish') });
    }
    for (const name of available) reloadingModules.delete(name);
  }
}
