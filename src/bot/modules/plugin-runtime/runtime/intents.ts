/**
 * The privileged gateway intents that turned-on plugins need. The bot asks for them at boot
 * through the requiredIntents hook, but only those the Developer Portal has switched on:
 * asking for one that is off makes Discord refuse the whole login.
 */
import { ApplicationFlagsBitField, GatewayIntentBits, REST, Routes } from 'discord.js';
import { PluginDef } from '../engine/types';
import { listPlugins } from './store';

export type PrivilegedIntent = 'MessageContent' | 'GuildMembers';

export const PRIVILEGED: Record<PrivilegedIntent, {
  label: string;
  effect: string;
  bit: GatewayIntentBits;
  flags: number[];
  triggers: string[];
}> = {
  MessageContent: {
    label: 'Message Content',
    effect: 'Message triggers only see messages that mention the bot.',
    bit: GatewayIntentBits.MessageContent,
    flags: [ApplicationFlagsBitField.Flags.GatewayMessageContent, ApplicationFlagsBitField.Flags.GatewayMessageContentLimited],
    triggers: ['message'],
  },
  GuildMembers: {
    label: 'Server Members',
    effect: 'Member join, leave and change triggers do not run.',
    bit: GatewayIntentBits.GuildMembers,
    flags: [ApplicationFlagsBitField.Flags.GatewayGuildMembers, ApplicationFlagsBitField.Flags.GatewayGuildMembersLimited],
    triggers: ['memberJoin', 'memberLeave', 'memberUpdate'],
  },
};

/** Each privileged intent that a turned-on plugin needs, with the names of those plugins. */
export function neededIntents(plugins: PluginDef[] = listPlugins()): Array<{ intent: PrivilegedIntent; usedBy: string[] }> {
  const out: Array<{ intent: PrivilegedIntent; usedBy: string[] }> = [];
  for (const intent of Object.keys(PRIVILEGED) as PrivilegedIntent[]) {
    const usedBy = plugins.filter(p => p.enabled && p.triggers.some(t => PRIVILEGED[intent].triggers.includes(t.type))).map(p => p.name || p.id);
    if (usedBy.length) out.push({ intent, usedBy });
  }
  return out;
}

/** Whether the Developer Portal has the intent on, from the application's flags. */
export function portalAllows(intent: PrivilegedIntent, flags: number): boolean {
  const bits = new ApplicationFlagsBitField(flags);
  return PRIVILEGED[intent].flags.some(f => bits.has(f));
}

/** The application's flags read with the bot token; null when they cannot be read. */
export async function fetchApplicationFlags(token = process.env.DISCORD_TOKEN): Promise<number | null> {
  if (!token) return null;
  try {
    const app = await new REST({ version: '10', timeout: 8_000 }).setToken(token).get(Routes.currentApplication()) as { flags?: number };
    return typeof app?.flags === 'number' ? app.flags : null;
  } catch (error) {
    console.warn('[PluginRuntime] Could not read the application flags:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Intents to add at login: the needed ones that the portal allows. */
export async function intentsForLogin(
  plugins: PluginDef[] = listPlugins(),
  readFlags: () => Promise<number | null> = fetchApplicationFlags,
): Promise<string[]> {
  const needed = neededIntents(plugins);
  if (needed.length === 0) return [];
  const flags = await readFlags();
  const out: string[] = [];
  for (const { intent, usedBy } of needed) {
    if (flags !== null && portalAllows(intent, flags)) out.push(intent);
    else console.warn(`[PluginRuntime] ${usedBy.join(', ')} need the ${PRIVILEGED[intent].label} intent, but the Developer Portal ${flags === null ? 'could not be checked' : 'has it off'}; not asking for it`);
  }
  return out;
}
