/**
 * The bot's Discord status line for modules. Each loaded module may want one status; the highest priority is shown,
 * and between equals the latest call. With none, the bot shows its default: online with no activity.
 * Per process and not stored: each instance of a fleet shows what its own modules set.
 */

import { ActivityType, type Client, type PresenceData } from 'discord.js';
import { getModuleRegistry } from './moduleRegistry';
import { isMaintenanceGateClosed } from './maintenanceGate';
import { watchShards, writePresence } from './gatewayPresence';

export type ActivityKind = 'playing' | 'listening' | 'watching' | 'competing' | 'custom' | 'streaming';
export type Activity = { type: ActivityKind; text: string; url?: string };
export type PresenceStatus = 'online' | 'idle' | 'dnd';
export type PresenceWant = { activity: Activity | null; status?: PresenceStatus };
export type PresenceAnswer = { shown: boolean; pending: boolean; by: string | null } | { refused: string };

export const MIN_SEND_GAP_MS = 4_000;
// Discord's activity object states no length; 128 is the custom status limit of Discord's own client.
export const MAX_TEXT_LENGTH = 128;
const DEFAULT_PRESENCE: PresenceData = { status: 'online', activities: [] };

const TYPES: Record<ActivityKind, ActivityType> = {
  playing: ActivityType.Playing,
  listening: ActivityType.Listening,
  watching: ActivityType.Watching,
  competing: ActivityType.Competing,
  custom: ActivityType.Custom,
  streaming: ActivityType.Streaming,
};
const STATUSES = new Set<PresenceStatus>(['online', 'idle', 'dnd']);

interface Entry { want: PresenceWant; priority: number; order: number }

let clientRef: Client | null = null;
const entries = new Map<string, Entry>();
let order = 0;
let lastSentAt = -Infinity;
let lastSentKey = JSON.stringify(DEFAULT_PRESENCE);
let failedKey: string | null = null;
let timer: NodeJS.Timeout | null = null;

/** Tests start each case from a bot with no module status. */
export function _resetModulePresence(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  clientRef = null;
  entries.clear();
  order = 0;
  lastSentAt = -Infinity;
  lastSentKey = JSON.stringify(DEFAULT_PRESENCE);
  failedKey = null;
}

function shownEntry(): [string, Entry] | null {
  let best: [string, Entry] | null = null;
  for (const pair of entries) {
    const [, entry] = pair;
    if (!best || entry.priority > best[1].priority || (entry.priority === best[1].priority && entry.order > best[1].order)) best = pair;
  }
  return best;
}

function presenceOf(want: PresenceWant): PresenceData {
  const status = want.status ?? 'online';
  const activity = want.activity;
  if (!activity) return { status, activities: [] };
  const type = TYPES[activity.type];
  if (activity.type === 'custom') return { status, activities: [{ name: 'Custom Status', type, state: activity.text }] };
  return { status, activities: [{ name: activity.text, type, ...(activity.url ? { url: activity.url } : {}) }] };
}

function shownPresence(): PresenceData {
  const shown = shownEntry();
  return shown ? presenceOf(shown[1].want) : DEFAULT_PRESENCE;
}

const copy = (data: PresenceData): PresenceData => ({ ...data, activities: data.activities?.map(activity => ({ ...activity })) });

/** Sends the shown state at most once every MIN_SEND_GAP_MS, the last wanted one after the gap; an unchanged state is not sent. */
function schedule(): void {
  const client = clientRef;
  if (!client || isMaintenanceGateClosed()) return;
  const data = shownPresence();
  const key = JSON.stringify(data);
  if (key === lastSentKey) return;
  const wait = lastSentAt + MIN_SEND_GAP_MS - Date.now();
  if (wait > 0) {
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        schedule();
      }, wait);
      timer.unref?.();
    }
    return;
  }
  lastSentAt = Date.now();
  try {
    writePresence(client, copy(data));
    lastSentKey = key;
    failedKey = null;
  } catch (error) {
    failedKey = key;
    console.error('[Presence] Could not set the Discord status:', error instanceof Error ? error.message : error);
  }
}

/** Wires the service to the bot's client once; a later shard session gets the shown status again. */
export function installModulePresence(client: Client): void {
  clientRef = client;
  watchShards(client, () => (clientRef === client && !isMaintenanceGateClosed() && lastSentAt > -Infinity ? copy(shownPresence()) : null), 'Presence');
  schedule();
}

function refusal(owner: string, want: PresenceWant, priority: number): string | null {
  if (typeof owner !== 'string' || !getModuleRegistry().isLoaded(owner)) return `"${String(owner)}" is not the name of a loaded module.`;
  if (!Number.isInteger(priority) || priority < -10 || priority > 10) return 'The priority must be a whole number from -10 to 10.';
  if (!want || typeof want !== 'object') return 'The status must be an object with an activity.';
  if (want.status !== undefined && !STATUSES.has(want.status)) return 'The status must be online, idle or dnd.';
  const activity = want.activity;
  if (activity === null) return null;
  if (!activity || typeof activity !== 'object' || !Object.prototype.hasOwnProperty.call(TYPES, activity.type)) {
    return 'The activity type must be playing, listening, watching, competing, custom or streaming.';
  }
  if (typeof activity.text !== 'string' || activity.text.trim() === '') return 'The activity needs a text.';
  if (activity.text.length > MAX_TEXT_LENGTH) return `The activity text is longer than ${MAX_TEXT_LENGTH} characters.`;
  if (activity.url !== undefined) {
    if (activity.type !== 'streaming') return 'Only a streaming activity takes a url.';
    if (typeof activity.url !== 'string' || !/^https:\/\//.test(activity.url)) return 'The streaming url must start with https://.';
  }
  return null;
}

/**
 * Sets this module's status. owner is the module's manifest name; priority runs from -10 to 10, default 0.
 * shown: Discord was sent this status and shows it now. pending: it is first in line and is sent when the 4 s gap
 * ends. Both false with by === owner: the maintenance gate is closed, or discord.js refused the send (logged) and the
 * next call tries again. by: whose status is first in line.
 */
export function setModulePresence(owner: string, want: PresenceWant, options: { priority?: number } = {}): PresenceAnswer {
  const priority = options?.priority ?? 0;
  const refused = refusal(owner, want, priority);
  if (refused) return { refused };
  const activity = want.activity ? { type: want.activity.type, text: want.activity.text.trim(), ...(want.activity.url ? { url: want.activity.url } : {}) } : null;
  entries.set(owner, { want: { activity, ...(want.status ? { status: want.status } : {}) }, priority, order: ++order });
  schedule();
  const by = shownEntry()?.[0] ?? null;
  if (by !== owner) return { shown: false, pending: false, by };
  if (isMaintenanceGateClosed()) return { shown: false, pending: false, by };
  const key = JSON.stringify(shownPresence());
  const sent = !!clientRef && key === lastSentKey;
  return { shown: sent, pending: !sent && (key !== failedKey || timer !== null), by };
}

/** Takes this module's status away; the next one is shown, or the bot's default. */
export function clearModulePresence(owner: string): void {
  if (!entries.delete(owner)) return;
  schedule();
}
