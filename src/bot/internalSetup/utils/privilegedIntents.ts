// The gateway intents this start of the bot can have: for a start that logs in, the privileged ones switched on for the
// application in the Discord Developer Portal; for a start that adopts a session, the ones that session was opened with.

import { ApplicationFlagsBitField, IntentsBitField, REST, Routes, type BitFieldResolvable, type GatewayIntentsString } from 'discord.js';

type Intents = BitFieldResolvable<GatewayIntentsString, number>;

const FLAGS_READ_MS = 8_000;
const FLAGS = ApplicationFlagsBitField.Flags;

/** Each privileged intent: its name in the Developer Portal, and the application flags that say it is on, for 100 servers or more and for fewer. */
const SWITCHES = new Map<string, { label: string; flags: number[] }>([
  ['GuildMembers', { label: 'Server Members', flags: [FLAGS.GatewayGuildMembers, FLAGS.GatewayGuildMembersLimited] }],
  ['GuildPresences', { label: 'Presence', flags: [FLAGS.GatewayPresence, FLAGS.GatewayPresenceLimited] }],
  ['MessageContent', { label: 'Message Content', flags: [FLAGS.GatewayMessageContent, FLAGS.GatewayMessageContentLimited] }],
]);

export const isPrivileged = (intent: string): boolean => SWITCHES.has(intent);

/** The Developer Portal's name for a privileged intent. */
export const portalLabel = (intent: string): string => SWITCHES.get(intent)?.label ?? intent;

export const namesOf = (names: string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];

/** The step for privileged intents that are off: their switches by the names the Developer Portal shows. */
export const switchOnStep = (intents: string[]): string =>
  `switch on ${namesOf(intents.map(intent => `${portalLabel(intent)} Intent`))} there, then restart the bot`;

/** Whether the application's flags say that the Developer Portal has the intent on. */
export function switchedOn(intent: string, flags: number): boolean {
  return (SWITCHES.get(intent)?.flags ?? []).some(flag => (flags & flag) !== 0);
}

/** The application's flags read with the bot token, within 8 s; null when they cannot be read. */
export async function fetchApplicationFlags(token = (process.env.DISCORD_TOKEN ?? '').trim()): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!token) throw new Error('DISCORD_TOKEN is not set');
    // The REST client waits a rate limit out past its own timeout.
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${FLAGS_READ_MS / 1000} s`)), FLAGS_READ_MS);
    });
    const read = new REST({ version: '10', timeout: FLAGS_READ_MS }).setToken(token).get(Routes.currentApplication());
    const app = await Promise.race([read, bound]) as { flags?: number };
    if (typeof app?.flags !== 'number') throw new Error('the answer holds no flags');
    return app.flags;
  } catch (error) {
    console.warn(`[Intents] Could not check which privileged gateway intents are switched on in the Discord Developer Portal (${error instanceof Error ? error.message : String(error)}); no module is left out of this start for one that is off`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let session: IntentsBitField | null = null;
let flagsRead: Promise<number | null> | null = null;
let unread = false;
const leftOut = new Map<string, { reason: string; dir: string | null }>();

/** The start begins: `adopted` is the intents of the session it adopts, null when it logs in by itself. */
export function beginIntents(adopted: Intents | null): void {
  session = adopted === null ? null : new IntentsBitField(adopted);
  flagsRead = null;
  unread = false;
  leftOut.clear();
}

export function adoptedSession(): IntentsBitField | null {
  return session;
}

/** The application's flags, read once for the whole start. */
export function applicationFlags(): Promise<number | null> {
  flagsRead ??= fetchApplicationFlags().then(flags => {
    unread = flags === null;
    return flags;
  });
  return flagsRead;
}

/** This start tried to read the switches and could not. */
export function switchesUnread(): boolean {
  return unread;
}

/** The privileged intents of `intents` that are switched off; none when the switches cannot be read. */
export async function switchedOff(intents: string[]): Promise<string[]> {
  const privileged = [...new Set(intents)].filter(isPrivileged);
  if (privileged.length === 0) return [];
  const flags = await applicationFlags();
  return flags === null ? [] : privileged.filter(intent => !switchedOn(intent, flags));
}

/** A module this start left out for an intent; `dir` is the folder it was not loaded from, null for a version set aside. */
export function noteIntentLeftOut(module: string, reason: string, dir: string | null): void {
  leftOut.set(module, { reason, dir });
}

export function forgetIntentLeftOut(module: string): void {
  leftOut.delete(module);
}

export function intentLeftOut(): ReadonlyMap<string, { reason: string; dir: string | null }> {
  return leftOut;
}

/** Discord's close code 4014 for a session that asked for `asked`. */
export function intentsRefusedText(asked: Intents): string {
  const names = [...SWITCHES.keys()].filter(intent => new IntentsBitField(asked).has(intent as GatewayIntentsString));
  const what = names.length > 1
    ? `the privileged gateway intents ${namesOf(names)}, and at least one of them is`
    : names.length === 1 ? `the privileged gateway intent ${names[0]}, which is` : 'a privileged gateway intent that is';
  const step = names.length > 0 ? switchOnStep(names) : 'switch it on there, then restart the bot';
  return `Discord refused the login (close code 4014): the bot asked for ${what} not switched on, or not approved, for the application in the Discord Developer Portal. S${step.slice(1)}.`;
}
