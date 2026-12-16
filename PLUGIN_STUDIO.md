# Plugin Studio (first version)

Branch: `claude/plugin-dev-tab`, cut from `main` at `680500e`. Nothing on `main` was changed.

Plugin Studio is a tab in the bot's admin web UI where the owner builds bot features
without code, in the spirit of BotGhost's builder: pick a trigger, stack action blocks,
save. Plugins run inside the bot through a new module, `plugin-runtime`.

## The design in short

- **A plugin is JSON data, not generated code.** The `plugin-runtime` module reads plugin
  definitions and runs them with a small block interpreter. Saving a plugin needs no
  TypeScript compile and no module reload; the next run uses the saved version.
- **Slash commands go through the normal command system.** Plugin commands are built into
  `plugin-runtime`'s own entry in the module registry, so `getLocalCommands`, tier gating,
  `registerCommands` and `handleCommands` treat them like any module's commands. New,
  renamed or removed commands need **Publish commands**, which re-registers with Discord
  (`reRegisterSlashCommands` with orphan cleanup off) and deletes only the commands an
  earlier publish created and this one no longer has.
- **Data goes through `dataManager`**, so the JSON and Postgres backends, write rules and
  `confirmSaved` all apply:
  `global/plugin-runtime/plugins.json`, `global/plugin-runtime/published.json`,
  `global/plugin-runtime/vars-<plugin>.json` and `<guild>/plugin-runtime/vars-<plugin>.json`.
- **The web UI talks to the bot over IPC** (`plugins:*`, the same pattern as `panel:*` and
  `module:*`), through `botManager.panelIpc`. The tab needs the bot running.
- **The editor is drawn from a catalog the bot sends.** A new block type is added in the
  engine only (types, validate, executor, catalog); the frontend needs no change.

## What a plugin can do today

| Triggers | Blocks |
| --- | --- |
| Slash command (with string, integer, number, boolean, user, channel and role options) | Reply (text, embed, buttons; can be ephemeral) |
| Message received (contains, equals, starts with, regex; optional channel) | Send message to a channel, send DM |
| Member joined | Add role, remove role |
| Button pressed (buttons made by the plugin's own messages) | Change saved variable (per user, per server or global), set temp value, random choice |
| | If / otherwise (equals, contains, greater than, has role and more), wait, stop, debug log |

Text fields take placeholders such as `{user}`, `{user.name}`, `{server.name}`,
`{option.NAME}`, `{message.content}`, `{var.NAME}`, `{temp.NAME}` and `{random:1-6}`.

Five starter templates: blank, a /hello command, a cookie counter (variable plus button),
a welcome message and a good-morning auto-responder.

The tab also has a JSON view, import and export of a plugin as a file, a Check button
(validation with errors and warnings), and a run log of the last 30 runs per plugin.

## Safety defaults I picked

- Messages ping users only. Roles, `@everyone` and `@here` are never pinged, whatever a
  placeholder expands to.
- Every channel, role and member a run touches must belong to the server the trigger fired
  in. Plugins work in servers only, not in DMs.
- Limits per run: 200 steps, 30 seconds of waits (10 per wait), 6 levels of nesting.
  At most 50 plugins, 25 triggers each, regexes up to 200 characters.
- New slash commands are **test server only** (the `GUILD_ID` server) until the owner
  turns that off for a command.
- At most 5 message triggers fire per message, and bots are ignored unless a trigger
  says otherwise.
- The module asks for the `Guilds` and `GuildMessages` intents only (see below).

## What changed, file by file

New files (nothing else uses them, so they cannot clash with work on `main`):

- `src/bot/modules/plugin-runtime/` - the module: `module.json`, `hooks.ts`, `engine/`,
  `runtime/`, `events/messageCreate/`, `events/guildMemberAdd/`, `README.md`.
- `src/webui/routes/plugins.ts` - `/api/plugins` routes.
- `src/webui/public/components/PluginStudioPanel.jsx` - the tab.
- `test/unit/pluginRuntimeEngine.test.ts` - 19 tests for the engine.
- `PLUGIN_STUDIO.md` - this note.

Small edits to shared files (the places a merge can conflict):

| File | Change |
| --- | --- |
| `src/webui/server.ts` | One import and one `app.use('/api/plugins', requireAuth, createPluginRoutes(botManager))` after the dev modules route. |
| `src/webui/public/app.jsx` | `'plugins'` added to `APP_TABS`, the label `Plugin Studio`, and one render line. |
| `scripts/buildFrontend.cjs` | `components/PluginStudioPanel.jsx` added to `ADMIN_FILES`, after `DevModulesPanel.jsx`. |
| `test/unit/s3Frontend.test.ts` | The admin bundle file count goes from 29 to 30. |
| `test/unit/nb78BootListeners.test.ts` | Skips IPC handlers under `src/bot/modules/`, since a module registers its handler when it loads and this test's boot loads no modules. |

Plugin bodies are sent as `application/x-plugin+json` and parsed by the router with a
256 kb limit, because the server's global JSON parser stops at 10 kb. That type is not one
a cross-site form can send, so it keeps the same CSRF protection as JSON.

`docker-discord-bot-manager` is unchanged. It is a bot-agnostic container manager, and
the plugins live in this bot's own data and UI, so nothing there needed to know about them.
A link or a capability flag there could come later if you want the tab reachable from the
manager.

## How to try it

1. `npm install` (or `npm ci`), then start the bot the usual way with `GUILD_ID` set.
2. Open the admin web UI and pick the **Plugin Studio** tab.
3. Pick the **Hello command** template, press **New plugin**, then **Save**.
4. Press **Publish commands**. `/hello` appears in the test server.
5. Use `/hello` in Discord, then open the plugin's **Runs** view to see the run.

Engine tests: `npm run test:install` once, then `cd test && npx vitest run unit/pluginRuntimeEngine.test.ts`.

## What I could and could not check

- The whole bot type-checks cleanly (`tsc --noEmit -p tsconfig.json`) and `npm run build:webui` builds the admin bundle with the new tab.
- The fast test suite: 18,174 tests pass, including the 19 new engine tests. Four tests fail in my workspace on untouched `main` too (`a11-1`, `buildStamp`, `mutationRanges`, `mutationRunner`). They need network access to discord.com, a non-root user and a full git clone, so they are not caused by this branch.
- Not checked: a run against a live Discord bot. Expect a few small fixes on the first real run.

## How to merge

1. When `main` is ready, rebase or merge `claude/plugin-dev-tab` onto it.
2. Conflicts can only come from the five shared files above. Each edit is a line or two:
   keep both sides.
3. If `main` changed the admin bundle list, set the count in `s3Frontend.test.ts` to the
   new length.
4. Run `npm run build` and the test suite, then try the steps above on a test server.

## Open questions for you

1. **Built-in or App Store module?** I put `plugin-runtime` in `src/bot/modules/` next to
   `examples`, so the tab works out of the box. It could instead ship from your modules
   repository through the App Store.
2. **Intents.** Message triggers need Message Content and member join triggers need Server
   Members. Both are privileged, so the module does not ask for them, and the tab warns
   when they are missing. Should it ask for them by default?
3. **Test server first.** New commands default to the `GUILD_ID` server only. Keep that?
4. **Fleet.** On a multi-node bot, plugin edits reach other nodes when their 30 second cache
   expires, and the run log is per process. Fine for a first version?
5. **DEV.md asks to check before adding something new**: a new module, a new tab and a new
   IPC prefix (`plugins:`) are all new. Happy with those names and places?

## Ideas for later

Modal and dropdown triggers, scheduled triggers, a variable viewer, permission checks on
plugin commands, a "test run" button with a fake event, drag and drop for blocks, sharing
plugins through the App Store.
