// Which version of each module a machine runs: its row running:<node id> of smdb_data.meta, a JSON object { "<module>": "<sha>" }.
// An entry counts only beside the machine's shared_module_status row for the module.

export const RUNNING_KEY_PREFIX = 'running:';

const STRING = String.raw`"(?:[^"\\\x01-\x1f]|\\["\\/bfnrt]|\\[u]00(?:0[1-9a-fA-F]|[1-7][0-9a-fA-F]))*"`;
const SPACE = String.raw`[ \t\n\r]*`;
const PAIR = `${STRING}${SPACE}:${SPACE}${STRING}${SPACE}`;

/** A JSON object of strings, as the statements below write it. Postgres 13 cannot ask whether a text is JSON, and the cast of one that is not fails the statement. */
export const RUNNING_VALUE = `^${SPACE}\\{${SPACE}(?:${PAIR}(?:,${SPACE}${PAIR})*)?\\}${SPACE}$`;

/** The jsonb of a row's value; an empty object for any other text, and for no row. */
const versionsIn = (value: string): string => `(CASE WHEN ${value} ~ '${RUNNING_VALUE}' THEN ${value}::jsonb ELSE '{}'::jsonb END)`;

/** The version that the running row `r` gives for a module, null for none. */
export const runningIn = (r: string, module: string): string => `${versionsIn(`${r}.value`)} ->> ${module}`;

/** The join of a machine's running row to its status row. */
export const runningJoin = (r: string, status: string): string => `LEFT JOIN smdb_data.meta ${r} ON ${r}.key = '${RUNNING_KEY_PREFIX}' || ${status}.node_id`;

/**
 * Sets the entry of module $1 in the row of machine $2 to version $3, or takes it out for null, while the machine has a
 * status row for the module. That row is locked first: an uninstall that deletes it at the same time leaves no entry.
 */
export const RUNNING_SQL = `INSERT INTO smdb_data.meta AS t (key, value)
  SELECT '${RUNNING_KEY_PREFIX}' || s.node_id, jsonb_strip_nulls(jsonb_build_object(s.module, $3::text))::text
  FROM smdb_data.shared_module_status s WHERE s.module = $1::text AND s.node_id = $2::text FOR UPDATE
  ON CONFLICT (key) DO UPDATE SET value = ((${versionsIn('t.value')} - $1::text) || EXCLUDED.value::jsonb)::text, updated_at = now()`;

/** Takes the entry of module $1 out of every machine's row. */
export const RUNNING_DELETE_SQL = `UPDATE smdb_data.meta AS t SET value = (${versionsIn('t.value')} - $1::text)::text, updated_at = now()
  WHERE t.key LIKE '${RUNNING_KEY_PREFIX}%' AND ${versionsIn('t.value')} ? $1::text`;
