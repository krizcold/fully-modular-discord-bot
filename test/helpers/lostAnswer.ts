import { DiscordAPIError } from 'discord.js';
import { vi } from 'vitest';

/** Discord's answer to a first answer that came too late. */
export const unknownInteraction = () =>
  new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', '/interactions/1/t/callback', {});

/** Reads the lines for lost first answers printed from now on; the caller restores the mocks. */
export function lostLines(): () => string[] {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  return () => warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[Interaction]'));
}
