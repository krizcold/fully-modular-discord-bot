/**
 * Settings Text - Discord's length limits for the texts and ids of the settings panel
 */

export const DISCORD_LIMITS = {
  customId: 100,
  optionValue: 100,
  optionLabel: 100,
  optionDescription: 100,
  selectPlaceholder: 150,
  /** Options one select menu holds, and the entries it shows as defaults */
  selectOptions: 25,
  inputLabel: 45,
  inputPlaceholder: 100,
  inputValue: 4000,
  modalTitle: 45,
  labelText: 45,
  labelDescription: 100,
  textDisplay: 4000,
  /** All text displays of one message together */
  messageText: 4000,
  /** The content of a plain message */
  messageContent: 2000,
} as const;

/** Cut a text to a limit, ending in "..." when it was cut; never splits a surrogate pair. */
export function cutText(value: unknown, limit: number): string {
  const text = String(value);
  return text.length <= limit ? text : `${text.slice(0, limit - 3).replace(/\p{Surrogate}$/u, '')}...`;
}

/** Why Discord cannot take a section id or an option value in a select, and what to write instead; undefined when it can. */
export function selectValueProblem(noun: string, value: unknown): string | undefined {
  const limit = DISCORD_LIMITS.optionValue;
  if (typeof value === 'string' && value.length > limit) return `its ${noun} is too long for Discord. Shorten the ${noun} to at most ${limit} characters`;
  if (typeof value === 'string' && value !== '') return undefined;
  const problem = value === undefined || value === null ? 'missing' : value === '' ? 'empty' : 'not text';
  return `its ${noun} is ${problem}. Give it a text ${noun} of 1 to ${limit} characters`;
}

/** The highest per-text limit at which texts of these lengths fit in the total together. */
export function sharedTextLimit(lengths: number[], total: number): number {
  let left = total;
  let count = lengths.length;
  for (const length of [...lengths].sort((a, b) => a - b)) {
    const share = Math.floor(left / count);
    if (length > share) return share;
    left -= length;
    count--;
  }
  return total;
}
