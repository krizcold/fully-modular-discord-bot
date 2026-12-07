import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

import { LOG_VERSION, requestsArgs, requestsSql } from '../oracle/oracle.mjs';

const ORACLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../oracle/oracle.mjs');

const GUILD = '123456789012345678';
const RUN = 'rq1';
const SPAN = { from: '2026-11-09T10:00:00.000Z', to: '2026-11-09T10:05:00.000Z' };
const SALT = '0123456789abcdef0123456789abcdef';

const TODAY = `WITH l AS (SELECT r.created_at, r.id, json_build_object('id', r.id, 'op', r.op, 'state', r.state, 'k', (r.b ->> 'filename'), 'c', (r.b ->> 'contentJson'), 'taken', r.taken_at IS NOT NULL, 'reply', r.reply) AS line FROM (SELECT q.*, NULLIF(q.body, '')::jsonb AS b FROM smdb_data.guild_requests q WHERE q.guild_id = '123456789012345678' AND q.op IN ('write', 'delete')) r WHERE (r.b IS NOT NULL AND (r.b ->> 'module') = 'oracle' AND left((r.b ->> 'filename'), 4) = 'rq1-') OR (r.b IS NULL AND r.taken_at IS NOT NULL AND r.created_at >= '2026-11-09T10:00:00.000Z'::timestamptz - interval '30 seconds' AND r.created_at <= '2026-11-09T10:05:00.000Z'::timestamptz + interval '30 seconds')) SELECT s.line FROM (SELECT 0 AS o, l.created_at, l.id, l.line FROM l UNION ALL SELECT 1, NULL, NULL, json_build_object('snapshot', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'rows', (SELECT count(*) FROM l))) s ORDER BY s.o, s.created_at, s.id`;

describe('sql requests --sender', () => {
  it('without senders the SQL is the text it was before NB69', () => {
    expect(requestsSql(GUILD, RUN, SPAN)).toBe(TODAY);
    expect(requestsSql(GUILD, RUN, SPAN, [])).toBe(TODAY);
  });

  it('with senders only the keyless clause gains one digest test per salt', () => {
    const sql = requestsSql(GUILD, RUN, SPAN, [{ salt: SALT, digest: 'aaaaaaaaaaaa' }, { salt: SALT, digest: 'bbbbbbbbbbbb' }, { salt: 'other_salt', digest: 'cccccccccccc' }]);
    const test = (salt: string, list: string) => `left(encode(sha256(convert_to('${salt}:' || r.requested_by, 'UTF8')), 'hex'), 12) IN (${list})`;
    expect(sql).toContain(`+ interval '30 seconds' AND (${test(SALT, "'aaaaaaaaaaaa', 'bbbbbbbbbbbb'")} OR ${test('other_salt', "'cccccccccccc'")}))`);
    expect(sql.replace(/ AND \(left\(encode.*?\)\)\)\) SELECT/, ')) SELECT')).toBe(TODAY);
  });

  it('refuses a malformed salt or digest', () => {
    const bad = (salt: string, digest: string) => () => requestsSql(GUILD, RUN, SPAN, [{ salt, digest }]);
    expect(bad('short', 'aaaaaaaaaaaa')).toThrow(/salt/);
    expect(bad("abcdefgh'; DROP", 'aaaaaaaaaaaa')).toThrow(/salt/);
    expect(bad('abcdefgh\\x', 'aaaaaaaaaaaa')).toThrow(/salt/);
    expect(bad('x'.repeat(129), 'aaaaaaaaaaaa')).toThrow(/salt/);
    expect(bad(SALT, 'AAAAAAAAAAAA')).toThrow(/digest/);
    expect(bad(SALT, 'aaaaaaaaaaa')).toThrow(/digest/);
    expect(bad(SALT, "aaaaaaaaaaa'")).toThrow(/digest/);
    expect(() => requestsArgs(['--sender', 'nocolon'])).toThrow(/salt>:<digest/);
  });

  it('parses two --sender options beside --log', () => {
    expect(requestsArgs(['--log', 'a.jsonl', '--sender', `${SALT}:aaaaaaaaaaaa`, '--log', 'b.jsonl', '--sender', 'other_salt:bbbbbbbbbbbb'])).toEqual({
      logs: ['a.jsonl', 'b.jsonl'],
      senders: [{ salt: SALT, digest: 'aaaaaaaaaaaa' }, { salt: 'other_salt', digest: 'bbbbbbbbbbbb' }],
    });
    expect(requestsArgs(['--log', 'a.jsonl'])).toEqual({ logs: ['a.jsonl'], senders: [] });
  });

  it('the command line passes both senders into the SQL it prints', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb69-'));
    try {
      const log = path.join(dir, 'writer.jsonl');
      fs.writeFileSync(log, [
        JSON.stringify({ t: 'start', v: LOG_VERSION, run: RUN, guild: GUILD, module: 'oracle', seed: 1, startedAt: SPAN.from }),
        JSON.stringify({ t: 'end', at: 1, endedAt: SPAN.to }),
      ].join('\n') + '\n');
      const run = (extra: string[]) => {
        const r = spawnSync(process.execPath, [ORACLE, 'sql', 'requests', '--log', log, ...extra], { encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout;
      };
      const out = run(['--sender', `${SALT}:aaaaaaaaaaaa`, '--sender', 'other_salt:bbbbbbbbbbbb']);
      for (const text of [`convert_to('${SALT}:' || r.requested_by`, "convert_to('other_salt:' || r.requested_by", "'aaaaaaaaaaaa'", "'bbbbbbbbbbbb'"]) {
        expect(out).toContain(text);
      }
      expect(run([])).toBe(`${requestsSql(GUILD, RUN, SPAN)}\n`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
