/**
 * Drafts: the answers of a member whose form went back to them, so it opens again filled in.
 *
 *   /data/<guild>/plugin-runtime/drafts-<plugin>.json  "<form>/<user>" to the answers and when they were kept
 */
import { loadModuleData, updateModuleData } from '@internal/utils/dataManager';
import { LIMITS, storedBytes } from '../engine/limits';
import { FormAnswers } from '../engine/types';
import { MODULE_NAME } from './store';

interface DraftsDoc {
  drafts: Record<string, { at: number; answers: FormAnswers }>;
}

const EMPTY: DraftsDoc = { drafts: {} };
const fileOf = (pluginId: string) => `drafts-${pluginId}.json`;
const keyOf = (formId: string, userId: string) => `${formId}/${userId}`;
const TTL_MS = LIMITS.draftHours * 3600_000;

const clean = (doc: DraftsDoc | null): DraftsDoc => ({ drafts: doc && doc.drafts && typeof doc.drafts === 'object' ? doc.drafts : {} });

export function readDraft(pluginId: string, guildId: string, formId: string, userId: string, now = Date.now()): FormAnswers | undefined {
  const kept = clean(loadModuleData<DraftsDoc>(fileOf(pluginId), guildId, MODULE_NAME, EMPTY)).drafts[keyOf(formId, userId)];
  return kept && typeof kept.at === 'number' && now - kept.at < TTL_MS && kept.answers && typeof kept.answers === 'object' ? kept.answers : undefined;
}

function write(pluginId: string, guildId: string, change: (drafts: DraftsDoc['drafts']) => DraftsDoc['drafts']): void {
  const tracked = updateModuleData<DraftsDoc>(fileOf(pluginId), guildId, MODULE_NAME, EMPTY, current => ({ drafts: change(clean(current).drafts) }));
  if (tracked.outcome !== 'saved') throw new Error(`the answers were not kept (${tracked.outcome})`);
}

/** Keeps a draft; drafts older than a day are dropped, and past the count or the size limit the oldest. */
export function setDraft(pluginId: string, guildId: string, formId: string, userId: string, answers: FormAnswers, now = Date.now()): void {
  write(pluginId, guildId, drafts => {
    const key = keyOf(formId, userId);
    const kept = Object.entries(drafts).filter(([k, d]) => k !== key && d && typeof d.at === 'number' && now - d.at < TTL_MS);
    kept.push([key, { at: now, answers }]);
    kept.sort((a, b) => b[1].at - a[1].at);
    const out = kept.slice(0, LIMITS.draftsMax);
    let size = storedBytes({ drafts: Object.fromEntries(out) });
    while (out.length > 1 && size > LIMITS.storeBytesMax) {
      const [k, d] = out.pop()!;
      size -= storedBytes({ [k]: d }) - 4;
    }
    return Object.fromEntries(out);
  });
}

export function clearDraft(pluginId: string, guildId: string, formId: string, userId: string): void {
  const key = keyOf(formId, userId);
  const doc = clean(loadModuleData<DraftsDoc>(fileOf(pluginId), guildId, MODULE_NAME, EMPTY));
  if (!doc.drafts[key]) return;
  write(pluginId, guildId, drafts => {
    const { [key]: _gone, ...rest } = drafts;
    return rest;
  });
}
