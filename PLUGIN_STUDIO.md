# Plugin Studio

Branch: `claude/plugin-dev-tab`, cut from `main` at `680500e`. Nothing on `main` was changed.

Plugin Studio is part of the **Dev Modules** tab of the bot's admin web UI. The tab now has
two sub-tabs: **Code modules** (the existing modulesDev list, unchanged) and **Plugin
Studio**, where the owner builds bot features without code on a block canvas: pick a
trigger, drag blocks under it, edit messages in a rich editor with a live Discord-style
preview, save. Plugins run inside the bot through a new module, `plugin-runtime`.

## Plugins and modules

The two words already meant different things, so I kept both:

- A **module** is a code folder with a `module.json` (`src/bot/modules/*`, the App Store,
  `modulesDev/<repo>/Modules/*`). It is loaded at boot, registers commands and events, and
  declares its intents.
- A **plugin** is a JSON definition the owner builds in Plugin Studio. It has no folder and
  no manifest; every plugin runs inside the one `plugin-runtime` module.

Before this branch the word "plugin" did not appear in the bot repo. In
`docker-discord-bot-manager` it only names the Docker Compose plugin and Lavalink plugins,
which are unrelated. If "no-code modules" reads better to users, that is only a label change
in the UI.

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

### The editor

- **Canvas.** Each trigger is a tab above the canvas. Its blocks stack under it; a
  condition splits into Yes and No paths side by side. Blocks are dragged from the palette
  or between places, added with the + between blocks, duplicated or deleted from the block.
- **Inspector.** Clicking a block or the trigger opens its settings on the right. Channels,
  roles and members are picked from lists of the test server's channels and roles
  (`GET /api/plugins/guild-info`), with "the channel where it happened", the command's own
  options and a custom ID as the other choices.
- **Rich message editor.** Message text is edited like a word processor: bold, italic,
  underline, strikethrough, code, spoiler, headings, quote and lists from a toolbar or
  Ctrl+B/I/U. Values such as the user's name are added from an **Insert value** menu,
  grouped and searchable, and show as chips, not `{braces}`. A Visual / Markdown / Both
  switch shows the rich view, the raw Discord markdown, or both. The plugin still stores
  plain Discord markdown with `{placeholders}`, so the JSON and the engine did not change.
- **Preview.** Message blocks show a Discord-style preview with sample values, the embed,
  the buttons and the "Only you can see this" note.
- **Problems.** Check (and a quiet re-check while you edit, once a check has run) lists
  problems by trigger and block name. Clicking one opens that block; the block is marked red.
- **Home.** Your plugins with their command scope badges, a Publish commands bar, intent
  warnings, and a gallery of starting points, including no-code versions of the
  Example Commands module (ping, ping button, ping a user) to learn from.

The JSON view, import and export, and the run log of the last 30 runs per plugin stay.

### Test server and all servers

Every slash command trigger has a **Where it works** choice: **Test server only** (the
default, registered in the `GUILD_ID` server, updates in seconds) or **All servers**
(registered globally; Discord can take up to an hour to show it). Publish commands applies
both. The home list badges each command with its scope.

### Intents

The bot logs in with the union of the loaded modules' `requiredIntents`, read once at boot,
and Discord refuses the login if a privileged intent is requested while the portal switch
is off. So the module still asks only for `Guilds` and `GuildMessages`, and Plugin Studio
shows a warning triangle when a turned-on plugin needs more:

1. Message triggers need **Message Content**; member join triggers need **Server Members**.
2. `plugins:list` returns `intentNeeds`: for each need, the plugins that use it, whether the
   bot asked for it at login, and whether the Developer Portal has it on (read from the
   application flags, or unknown), plus the link to the bot's portal page.
3. The warning lists the two fix steps with live status: turn it on in the portal, then
   have the bot ask for it at login. Until the setup system handles this, the second step
   is to add the intent to `plugin-runtime/module.json` and restart.

For the reworked setup system: it can read `intentNeeds` (or the same check in
`runtime/ipc.ts`, `intentNeeds(client)`) and offer both steps, since it already plans to
derive intents from the installed modules. Administrator permission does not grant gateway
intents, so that case needs no special handling.

## Safety defaults I picked

- Messages ping users only. Roles, `@everyone` and `@here` are never pinged, whatever a
  placeholder expands to.
- Every channel, role and member a run touches must belong to the server the trigger fired
  in. Plugins work in servers only, not in DMs.
- Limits per run: 200 steps, 30 seconds of waits (10 per wait), 6 levels of nesting.
  At most 50 plugins, 25 triggers each, regexes up to 200 characters.
- New slash commands are **test server only** (the `GUILD_ID` server) until the owner
  picks All servers for a command.
- The plugin ids `catalog` and `guild-info` are refused, since the routes use them.
- At most 5 message triggers fire per message, and bots are ignored unless a trigger
  says otherwise.
- The module asks for the `Guilds` and `GuildMessages` intents only (see below).

## What changed, file by file

New files (nothing else uses them, so they cannot clash with work on `main`):

- `src/bot/modules/plugin-runtime/` - the module: `module.json`, `hooks.ts`, `engine/`,
  `runtime/`, `events/messageCreate/`, `events/guildMemberAdd/`, `README.md`.
- `src/webui/routes/plugins.ts` - `/api/plugins` routes.
- `src/webui/public/components/PluginStudioPanel.jsx` - Plugin Studio and the Dev Modules
  sub-tabs (`PsDevWorkspace`). All its top-level names start with `Ps`, `PS_` or `ps`, and
  its styles are injected as `ps-*` classes, so it does not touch the shared CSS.
- `test/unit/pluginRuntimeEngine.test.ts` - 23 tests for the engine and the editor's data.
- `PLUGIN_STUDIO.md` - this note.

Small edits to shared files (the places a merge can conflict):

| File | Change |
| --- | --- |
| `src/webui/server.ts` | One import and one `app.use('/api/plugins', requireAuth, createPluginRoutes(botManager))` after the dev modules route. |
| `src/webui/public/app.jsx` | One line: the Dev Modules tab renders `<PsDevWorkspace />` instead of `<DevModulesPanel />`. `DevModulesPanel.jsx` is not changed. |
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
2. Open the admin web UI, pick **Dev Modules**, then **Plugin Studio**.
3. Pick the **Hello command** card, then **Save**.
4. Press **Publish commands**. `/hello` appears in the test server.
5. Use `/hello` in Discord, then open the plugin's **Runs** view to see the run.

Engine tests: `npm run test:install` once, then `cd test && npx vitest run unit/pluginRuntimeEngine.test.ts`.

## What I could and could not check

- The whole bot type-checks cleanly (`tsc --noEmit -p tsconfig.json`) and `npm run build:webui` builds the admin bundle.
- The editor was driven in jsdom with the real engine behind a stand-in API: opening a
  plugin, chips in the rich editor, inserting a value at the caret, bold text reaching the
  preview, the three editor views, palette and + menus, a condition's Yes and No paths,
  the scope cards, Check, clicking a problem, Save, and the Markdown round trip. Not checked
  in a real browser: drag and drop and the toolbar's browser editing commands, which jsdom
  does not have.
- The fast test suite: 18,175 tests pass, including the 23 engine tests. Four tests fail in my workspace on untouched `main` too (`a11-1`, `buildStamp`, `mutationRanges`, `mutationRunner`). They need network access to discord.com, a non-root user and a full git clone, so they are not caused by this branch.
- Not checked: a run against a live Discord bot. Expect a few small fixes on the first real run.

## How to merge

1. When `main` is ready, rebase or merge `claude/plugin-dev-tab` onto it.
2. Conflicts can only come from the five shared files above. Each edit is a line or two:
   keep both sides. If `main` changed the Dev Modules render line in `app.jsx`, keep
   `main`'s version and render `<PsDevWorkspace />` there.
3. If `main` changed the admin bundle list, set the count in `s3Frontend.test.ts` to the
   new length.
4. Run `npm run build` and the test suite, then try the steps above on a test server.

## Open questions for you

1. **Built-in or App Store module?** `plugin-runtime` sits in `src/bot/modules/` next to
   `examples`, so Plugin Studio works out of the box. It could ship from your modules
   repository through the App Store instead.
2. **Fleet.** Plugin edits reach other nodes when their 30 second cache expires, and the
   run log is per process. You said 30 seconds is fine.
3. **Names.** A new module, the `plugins:` IPC prefix and `/api/plugins` routes are new
   (DEV.md asks to check). Happy with those?

## Ideas for later

Modal and dropdown blocks (the other two Example Commands), scheduled triggers, a saved
values viewer, permission checks on plugin commands, a test run with a fake event, sharing
plugins through the App Store.
