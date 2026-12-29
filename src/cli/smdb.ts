/**
 * smdb - console control for the Fully Modular Discord Bot.
 * An HTTP client over the bot's local socket, run inside the bot's container. Every verb maps to an existing route of
 * the web process, plus `cmd invoke` (synthetic slash-command dispatch) and dev fault hooks.
 */

import { parseArgs, unknownFlags } from './args';
import { resolveTarget, Client } from './client';
import { dispatch } from './commands';
import { fail, EXIT_USAGE } from './output';

const HELP = `smdb - Fully Modular Discord Bot console

Usage: smdb [--json] <command> [args]
Runs inside the bot's container and reaches the bot over its local socket ($SMDB_SOCKET, else /app/run/smdb.sock).

Bot:       status | start | restart | shutdown [--emergency] | restart-server
           logs [--webui] [--limit N] [--follow] | logs clear
Setup:     setup status | credentials set --body '{...}' | deployment-mode
Config:    config list|get|backups [--file F] [--guild ID] | config update|restore --body '{...}'
           data get <file> [--guild ID] | data update --body '{...}'
AppStore:  appstore bundle|repos|modules|installed|queue | appstore module <name>
           appstore install <name> --repo <id> [--wait] | appstore uninstall <name> [--wait]
           premium tiers
           appstore repo-add --stdin | repo-set <repoId> --stdin | repo-remove <repoId> | repo-refresh <repoId>
           appstore credentials | credentials-set <module> --stdin | credentials-clear <module>
           (body for credentials-set: {"credentials":{"KEY":"value","OLD_KEY":null}}; a string sets a key, null removes it)
Key files: keyfiles list | keyfiles get <path> | keyfiles put --stdin   (body: {"path":...,"text":...,"sha":...})
Panels:    panels list [--guild ID] | exec <panelId> | press <panelId> <buttonId> | select <panelId> <dropdownId> --values a,b
           panels modal <panelId> <modalId> --fields '{...}'   [--guild ID] [--user ID] [--channel ID]
Command:   cmd invoke <command> --guild ID [--user ID] [--channel ID] [--options '{...}'] [--force] [--repeat N] [--interval MS]
Dev:       devmodules list | reload <name> | reload-all
Update:    update status|check|trigger|check-all|loaded-modules|backups | update module <name> | update all-modules
Usage:     usage global | usage guilds | usage guild <guildId>
Fleet:     fleet state
Data:      bundle export <guildId> <file> | bundle import <file>
           data migrate --to postgres|file   (bot stopped; exits 0 only when the migration is done)
           data provision   (creates an empty store in the database DATA_BACKEND_URL names, without serving it)
           data change-schema [--backup-made]   (says whether the database needs this bot's schema version; with the
            flag, which says that you made a backup of the database, it changes the database to that version)
           graveyard list | graveyard restore <guildId> [retiredAt | --retired-at MS] [--replace]
Backups:   backups list | backups restore <name> | backups settings --body '{"enabled":true,"hour":4,"expected":{...}}'
           (backups restore waits until the restore ends or stops on a disk error, at most 2 hours; exits 0 only when it finished;
            with --no-wait it prints the start request's answer and exits)
           backups export <name> > <name>.tar.gz   (prints {"sha256":...,"bytes":...} on stderr at the end)
           backups restore-file < <name>.tar.gz   (adds the archive's backup and starts its restore)
Raw:       api <METHOD> <path> [--body JSON] | events [--filter PREFIX] [--timeout S]
           wait --get <path> --until <expr> [--interval MS] [--timeout S] | health

Global flags:
  --json            force JSON output (also implied when stdout is not a TTY)
  --wait            block on the terminal WebSocket event for async verbs (install/uninstall)
  --timeout S       seconds before --wait / wait / SSE gives up
  --stdin           read the request body (one JSON value, at most 64 KiB) from stdin in place of --body,
                    so a key or token never shows in the process list; a pop-up's submit, sent with
                    api POST /api/panels/modal, takes at most 16 KiB

The appstore repo-*, credentials* and keyfiles verbs, backups restore --no-wait and backups restore-file print one
line {"status":<HTTP status or null>,"body":<the answer>}; status null means no whole answer came, so the outcome
can't be confirmed. They exit 0 only when the status is 2xx and the answer says success true.
`;

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));

  if (flags.help || positionals.length === 0) {
    process.stdout.write(HELP);
    process.exit(positionals.length === 0 ? EXIT_USAGE : 0);
  }

  const unknown = unknownFlags(flags);
  if (unknown.length > 0) fail(`unknown flag: ${unknown.map((f) => `--${f}`).join(', ')} (try 'smdb --help')`, EXIT_USAGE);

  await dispatch(new Client(resolveTarget()), positionals, flags);
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
