/** What a JSON.parse error says of the text, never quoting it (it may hold keys). */
export function jsonProblem(error: unknown): string {
  const where = /at position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(error instanceof Error ? error.message : '');
  if (!where) return 'it is not valid JSON';
  return where[2] ? `it is not valid JSON (line ${where[2]}, column ${where[3]})` : `it is not valid JSON (at character ${where[1]})`;
}
