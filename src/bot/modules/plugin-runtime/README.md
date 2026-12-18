# plugin-runtime

Runs the no-code plugins built in the web UI's **Plugin Studio** (under the Dev Modules tab). A plugin is
JSON data, not code: this module reads it and acts on it, so saving a plugin needs
no compile and no module reload.

## Layout

| Path | What it holds |
| --- | --- |
| `engine/` | Pure logic with no discord.js import: the plugin format (`types.ts`), its limits, `validate.ts`, the `{placeholder}` renderer, the block runner (`executor.ts`), flows shared by several triggers with their inputs (`flows.ts`), both message layouts and their counts (`message.ts`) and the catalog the editor is drawn from. Unit-tested in `test/unit/pluginRuntimeEngine.test.ts`. |
| `runtime/store.ts` | Plugins, the published command list and plugin variables and saved-list records, through `dataManager` (JSON or Postgres). Adding only when nothing matches and changing every match are checked and written in one save. |
| `runtime/discordHost.ts` | The executor's host for Discord: replies, sends, DMs, roles, variables. Keeps every channel, role and member inside the server the trigger fired in. |
| `runtime/panels.ts` | Registers each plugin panel with `PanelManager`, runs its Panel opened and Panel button pressed triggers, and draws what they show with `createV2Response` and `listUtils`. `engine/panels.ts` builds and reads the custom ids; `engine/panelUpgrade.ts` turns round 5 panels into triggers and flows. |
| `runtime/settings.ts` | Turns a plugin's settings into a settings schema, registers it with the settings system (`registerSettingsSchema`) and its panel with `PanelManager`, and reads a server's values for runs. `engine/settings.ts` checks ids, formats values as `{setting.x}` and names the settings module (`plg-` and a short hash, so the panel's custom ids fit). |
| `runtime/forms.ts` | Turns a plugin form into Discord's modal (labels, round buttons, tick boxes, menus of members, roles or channels) and reads the answers back. `engine/forms.ts` checks the answers, words what to fix and makes `{form.*}`. |
| `runtime/drafts.ts` | The answers of a form that went back to the member, kept per server for a day, so Fix my answers opens it filled in. |
| `runtime/dispatch.ts` | Turns a command, button, message or member join into a run, and records it in the run log. |
| `runtime/commands.ts` | Builds slash commands from plugin triggers into this module's registry entry, and Publish commands. |
| `runtime/ipc.ts` | The `plugins:*` IPC requests the web UI sends. |
| `hooks.ts` | Registers the IPC handler, the `plg_` and `plgd_` (Fix my answers) button prefixes and the plugin commands. |

## Triggers and blocks

Triggers: slash command, message received, member joined, button pressed, menu,
form, panel triggers, planned time reached and every N minutes.

Blocks: reply, send message, send DM, add role, remove role, change variable,
set temp value, random choice, calculate, add to a text, if / otherwise, repeat,
wait, stop, debug log, send the form back, the saved list blocks and the panel blocks. `engine/math.ts`
holds the number reading and the operations of Calculate. The time blocks (work out a
time, plan a run, cancel planned runs, wait between uses) use `engine/time.ts`, and
`runtime/timers.ts` stores planned runs and waits and runs the one shared clock. The
message blocks (change, reply to, delete a message, remove buttons) read message links with
`readMessageRef` in `engine/message.ts`; the Discord side is `messages` in `runtime/discordHost.ts`.

To add a block: add its type to `engine/types.ts`, a check to `engine/validate.ts`,
a case to `engine/executor.ts` and an entry to `engine/catalog.ts`. The editor
needs no change, as it draws its forms from the catalog.

## Limits

Set in `engine/limits.ts`: 50 plugins, 25 triggers each, 200 steps per run, 30
seconds of waits per run, 6 levels of nesting, regexes up to 200 characters.
Messages ping users only, never roles, `@everyone` or `@here`.

## Intents

The module asks for `Guilds` and `GuildMessages` only. Message triggers need the
Message Content intent to read message text, and member join triggers need the
Server Members intent. Both are privileged, so this module does not ask for them:
the bot has them when another module asks, or when they are added to this
module's `requiredIntents` after turning them on in the Discord Developer Portal
(then restart the bot). Plugin Studio shows a warning when either is missing.
