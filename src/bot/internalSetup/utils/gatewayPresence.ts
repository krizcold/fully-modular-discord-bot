import type { Client, PresenceData } from 'discord.js';

type PresenceInternals = { presence: { _parse(data: PresenceData): object; set(data: PresenceData): unknown } };

/** Sets the Discord status now, and where a new identify (a shard spawned later, a new gateway manager) reads it. Throws what discord.js throws. */
export function writePresence(client: Client, data: PresenceData): void {
  client.options.presence = data;
  const packet = (client as unknown as PresenceInternals).presence._parse(data);
  (client.options as { ws?: { presence?: object } }).ws!.presence = packet;
  const live = (client.ws as unknown as { _ws?: { options: { initialPresence: object | null } } })._ws;
  if (live) live.options.initialPresence = packet;
  client.user?.setPresence(data);
}

/** A shard that identified or resumed again lost the status Discord held for its old session: current() is sent again, when it answers one. */
export function watchShards(client: Client, current: () => PresenceData | null, tag: string): void {
  const resend = (shardId: number) => {
    const data = current();
    if (!data) return;
    try {
      (client as unknown as PresenceInternals).presence.set({ ...data, shardId });
    } catch (error) {
      console.error(`[${tag}] Could not set the Discord status on shard ${shardId}:`, error instanceof Error ? error.message : error);
    }
  };
  client.on('shardReady', shardId => resend(shardId));
  client.on('shardResume', shardId => resend(shardId));
}
