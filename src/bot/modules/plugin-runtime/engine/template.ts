/**
 * {placeholder} substitution.
 *
 *   {user} {user.name} {user.id}          the member who fired the trigger
 *   {server.name} {server.id} {server.memberCount}
 *   {channel} {channel.id} {channel.name}
 *   {option.<name>}                       a slash command option
 *   {message.content}                     message triggers
 *   {var.<name>}                          a plugin variable (for the user who fired it, when user-scoped)
 *   {temp.<name>}                         set earlier in this run by Set temp, Random choice, Calculate or Add to a text
 *   {loop.number} {loop.count}            inside Repeat: this time's number and how many times in all
 *   {setting.<id>}                        this server's value of a plugin setting (see settings.ts)
 *   {random:1-100}                        a whole number in the range
 *
 * An unknown placeholder is left as written, so a typo shows up in the output.
 */

export type TemplateData = Record<string, string>;
export type VarResolver = (name: string) => Promise<string | undefined>;

const TOKEN = /\{([A-Za-z0-9_.:-]{1,64})\}/g;
const RANDOM = /^random:(-?\d{1,9})-(-?\d{1,9})$/;

export function randomInt(min: number, max: number, rand: () => number = Math.random): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(rand() * (hi - lo + 1));
}

/** Names of the {var.x} placeholders a text uses. */
export function varsUsed(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(TOKEN)) {
    if (m[1].startsWith('var.')) out.add(m[1].slice(4));
  }
  return [...out];
}

export async function renderTemplate(
  text: string,
  data: TemplateData,
  resolveVar?: VarResolver,
  rand: () => number = Math.random,
): Promise<string> {
  if (!text || !text.includes('{')) return text ?? '';
  const vars = new Map<string, string | undefined>();
  if (resolveVar) {
    for (const name of varsUsed(text)) vars.set(name, await resolveVar(name));
  }
  return text.replace(TOKEN, (whole, key: string) => {
    const random = RANDOM.exec(key);
    if (random) return String(randomInt(Number(random[1]), Number(random[2]), rand));
    if (key.startsWith('var.')) {
      const value = vars.get(key.slice(4));
      return value === undefined ? whole : value;
    }
    return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : whole;
  });
}
