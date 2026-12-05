/** NB62: meta 'store_lineage', a JSON array of store ids; any other value continues no store. */
export function lineageOf(value: unknown): string[] {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) && parsed.every(id => typeof id === 'string') ? parsed as string[] : [];
  } catch {
    return [];
  }
}
