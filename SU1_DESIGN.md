# SU1 design: setup that asks only for the bot token

Job SU1 of the build list, filed on 2026-12-15 for after the data redesign. This file is a design only. Nothing here has been built, and no call in it has been made against Discord.

On 2026-12-20 the owner answered the decisions in section 6, and the design below follows them. One firm requirement came with D8: the bot manager must always be able to make an invite link, so the owner can add the bot right away (section 2, "Invite link in the bot manager"). The only part of D8 still open is whether setup also fills in the Developer Portal's Install Link setting.

Code read: the bot at `main` 521d7e4 and the bot manager (github.com/krizcold/docker-discord-bot-manager) at `main` d4ee8f3. File and line references below are to those commits.

## Summary

- The operator still makes an application in the Developer Portal and copies its bot token. That stays manual: no endpoint I read creates an application.
- Everything else comes from the token: the application id, the bot's name, the three privileged intents, an "Add to server" link with the permissions the installed modules need, and the main server, picked from a list of the servers the bot has joined.
- Two findings change the row as filed:
  1. `CLIENT_ID` is stored, checked and shown, but no code reads it while the bot runs. discord.js gets the application from the gateway session. Dropping the field removes no behaviour.
  2. Discord changed its privileged intent rule on June 10, 2026. The rule is now "fewer than 10,000 users", not "under 100 servers". The application flags table still says "under 100 servers". Section 3 quotes both pages.
- The bot manager asks for `CLIENT_ID` and `GUILD_ID` only because the bot's own `docker-compose.yml` marks them `# required` (lines 74 and 75). Removing those two lines makes the manager's install wizard ask for the token alone, with no manager code change.
- The guild web UI's OAuth secret and redirect address stay manual, as the row says. The PATCH parameter list has no field for either (section 3).

## Sources, and what I did not check

Discord documentation. The documentation site is docs.discord.com. This session's network refused that host from the shell, so I read each page's source in Discord's own documentation repository, github.com/discord/discord-api-docs, at commit f97af66 (2026-12-18), which is what the site is built from. I also opened https://docs.discord.com/developers/resources/application.md with a fetch tool, and its text matched the repository for the parts I compared (the flags table, Get Current Application, Edit Current Application). Quotes below are the page text with link markup and formatting marks (bold, code) removed and nothing else changed.

Pages read, by site address and source file:

| Page | Source file at f97af66 |
|------|------------------------|
| https://docs.discord.com/developers/resources/application | `developers/resources/application.mdx` |
| https://docs.discord.com/developers/events/gateway | `developers/events/gateway.mdx` |
| https://docs.discord.com/developers/gateway/getting-started-with-privileged-intent-review | `developers/gateway/getting-started-with-privileged-intent-review.mdx` |
| https://docs.discord.com/developers/change-log | `developers/change-log.mdx` (entry "June 10, 2026") |
| https://docs.discord.com/developers/topics/oauth2 | `developers/topics/oauth2.mdx` |
| https://docs.discord.com/developers/resources/user | `developers/resources/user.mdx` |
| https://docs.discord.com/developers/topics/permissions | `developers/topics/permissions.mdx` |
| https://docs.discord.com/developers/topics/opcodes-and-status-codes | `developers/topics/opcodes-and-status-codes.mdx` |
| https://docs.discord.com/developers/reference | `developers/reference.mdx` |
| https://docs.discord.com/developers/topics/teams | `developers/topics/teams.mdx` |

Claims I did not check:

- The row's note that BotGhost's guide asks for the token plus three intent toggles. I did not open that guide.
- What `PATCH /applications/@me` does with the `flags` value in detail: whether a limited bit left out of the sent value is switched off, and whether sending a bit that the API cannot change (such as `1 << 23`) is refused or ignored. The page says only which bits can be changed. Section 5 lists the tries that settle this.
- What `PATCH /applications/@me` answers for an app that needs privileged intent review (over 10,000 users, or under review). No page I read says. Computer 1 cannot test it with a small test bot.
- Whether a new application's install link type is "Discord Provided Link" or "None", and whether `install_params` can be saved while the type is "None". The page says the default install settings appear only with "Discord Provided Link" selected, and the PATCH parameters have no field for the link type.
- Which Discord permissions the framework itself needs beyond what modules declare. Section 3 gives a starting set to confirm.
- Whether App Store modules fill in `requiredPermissions` in `module.json`. The only `module.json` on `main` is `src/bot/modules/examples/module.json`, and its list is empty.
- What the operator sees today when Discord closes the login with code 4014. I traced the error only as far as `src/bot/internalSetup/ingest/ingestService.ts:117-133`, which rethrows a login failure that no stop caused.

## 1. Today's setup, step by step

### What the operator does in Discord

`README.md:739-768` ("Registering the Bot Account") lists the portal steps:

1. Create an application ("New Application").
2. On the Bot page, turn on Presence Intent, Server Members Intent and Message Content Intent, then Save Changes.
3. Copy the token (Bot page, Reset Token), the application id (General Information), and the server id (turn on Developer Mode in the Discord app, right-click the server, Copy Server ID).
4. Make an invite link in OAuth2 URL Generator with the `bot` and `applications.commands` scopes and pick permissions ("or Administrator for testing").

### Bot, standalone (its own web UI)

| Step | Where |
|------|-------|
| The Credentials tab shows the three fields with help text. Token help: `CredentialsPanel.jsx:36-46`. Application id help: `:48-56`. Server id help, including "Navigate to "Advanced" and enable "Developer Mode"": `:58-67` | `src/webui/public/components/CredentialsPanel.jsx` |
| The fields themselves: token `:37-49`, `GUILD_ID` `:54-64`, `MAIN_GUILD_ID` `:70-80`, `CLIENT_ID` `:85-95`; managed notice `:15`, `:33` | `src/webui/public/components/credentials/BotCredentialsSection.jsx` |
| The three are write-only and restart the bot on change | `CredentialsPanel.jsx:272-274` |
| `POST /api/setup/credentials` reads `DISCORD_TOKEN, CLIENT_ID, GUILD_ID` from the body (`:123`), checks `CLIENT_ID` and `GUILD_ID` are 17 or more digits when given (`:155-166`), keeps them only in standalone mode (`:239-247`), and saves | `src/webui/routes/setup.ts:113-339` |
| A change of any of the three is classed `bot-reconnect` | `setup.ts:47` |
| `GET /api/setup/status` sets `mainCredentialsConfigured` only when all three are set (`:73-77`) and returns `GUILD_ID` and `MAIN_GUILD_ID` for the web UI's server menus (`:80-83`) | `setup.ts:67-100` |
| `GET /api/setup/instructions` names the three as owned by the bot manager | `setup.ts:364-372` |
| The routes' access rows | `src/webui/middleware/accessTable.ts:88` |
| Values are read from the container env, then `/data/.env` | `src/utils/envLoader.ts:106-114` |
| `MAIN_GUILD_ID` falls back to `GUILD_ID` | `envLoader.ts:206-208` |
| The masked status of each field | `envLoader.ts:918-940` |
| The keys kept write-only in the stored env view | `src/webui/utils/storedEnv.ts:8-9` |
| The start gate: `validateCredentials` requires all three (`envLoader.ts:831-850`); without them the bot stays in standby with `credentials_missing` | `src/webui/botManager.ts:760-770` |
| The bot child copies the values into `process.env` | `src/bot/internalSetup/clientInitializer.ts:57-62` |
| App Store providers may not touch the three | `src/webui/routes/appstore.ts:2417` |
| Compose files: `docker-compose.yml:73-75` (`GUILD_ID: ''   # required`, `CLIENT_ID: ''  # required`), `docker-compose.standalone.yml:29-31`, `docker-compose.remote.yml:47-49` | repository root |
| Setup script hint | `setup.sh:412` |
| README text: `:91-103` (first start), `:117-119` (env table), `:477-486` (guild ids), `:739-768` (portal steps), `:792-794` | `README.md` |

A side finding, not part of SU1: `src/webui/public/app.jsx:288` passes `setupStatus?.configured` to the dashboard, but `GET /api/setup/status` never sends a `configured` field. `BotControlPanel.jsx:24` then treats the missing value as "can start". SU1 adds that field (section 2).

### Who reads each value while the bot runs

`DISCORD_TOKEN`: the login (`ingestService.ts:67`, `:117`), `GET /gateway/bot` (`src/bot/internalSetup/fleet/placement.ts:39-62`), the shard boot (`fleet/shardBoot.ts:219`, `:251`, `:264`, `:270`, `:463`, `:484`, `:514`), maintenance mode (`utils/maintenance.ts:1224`, `:1255`), the standby node (`fleet/standbyBoot.ts:175`), ingest start (`clientInitializer.ts:962`), and the Discord payment provider (`utils/payment/discordProvider.ts:243`, `:314`, `:549`). SU1 does not change these.

`CLIENT_ID`: no reader. Its only uses are the copy into `process.env` (`clientInitializer.ts:60`), the checks and status above, the web UI fields and the compose files. The application comes from discord.js: `utils/clientApplication.ts:9-15`, `utils/temporaryEmojis.ts:228`, `utils/consoleInteraction.ts:115`, `registerCommands.ts:654`. The payment provider's `DISCORD_APPLICATION_ID` (`discordProvider.ts:243-316`) is a separate field of that provider and is out of scope.

`GUILD_ID` (the test server):

| Reader | What it does |
|--------|--------------|
| `src/bot/internalSetup/events/clientReady/registerCommands.ts:99` | Read once, when the file loads |
| `registerCommands.ts:269-273` | With no `GUILD_ID`, logs "GUILD_ID environment variable is not set." and registers no commands at all, global ones included |
| `registerCommands.ts:277`, `:308-316`, `:533` | Cleans up an earlier test server's commands; registers `testOnly` commands in this server |
| `events/interactionCreate/handleCommands.ts:43`, `:97` | Refuses a `testOnly` command used outside this server |
| `utils/moduleReloader.ts:96-105` | Deletes a removed module's test commands from this server |
| `utils/ipcToggleHandler.ts:136` | Turns a test command on or off in this server |
| `panels/systemInfo.ts:95-101` | Lists the system servers |

`MAIN_GUILD_ID` (falls back to `GUILD_ID`): `commands/systemPanel.ts:35`, `utils/panel/panelPermissions.ts:93`, `utils/panel/adminPanelUI.ts:39`, `utils/panel/panelWebUIAdapter.ts:241`, and in the web UI `ConfigPanel.jsx:111-112` and `PanelsPanel.jsx:98-99`.

Intents: `clientInitializer.ts:708-713` builds the login intents from modules, internal events and payment providers. When that list is empty it uses defaults that include two privileged intents, `GuildMembers` and `MessageContent` (`:711`). `utils/moduleLoader.ts:565-583` tells the operator to restart, and to switch a privileged intent on in the portal, when a module loaded later needs an intent the session lacks.

### Bot manager

The manager knows nothing about this bot in particular. Its install wizard builds its form from what the bot's repository declares.

| Step | Where |
|------|-------|
| The wizard builds one row per hint; with no hints it shows a single "Discord Bot Token" row | `src/cli/tui/install.ts:267-275` |
| The hints come from `.env.example` and compose `environment:` keys | `src/env/envList.ts:109-233`, `src/env/manager.ts:833-884` |
| A compose key is required when its line ends in `# required` or `# MANDATORY` | `manager.ts:803-818` |
| The compose file read is the first of `docker-compose.yml`, `docker-compose.yaml`, `compose.yml`, `compose.yaml` | `manager.ts:747-753` |
| `CLIENT_ID`, `APPLICATION_ID`, `APP_ID` and `GUILD_ID` always stay visible in the form | `envList.ts:84-86` |
| Field labels | `manager.ts:593-597`; env editor `src/cli/tui/envedit.ts:55-60` |
| The start check requires only the token variable | `manager.ts:403-425` |
| The manager already calls Discord with a bot token to check ids in config forms (`GET /users/{id}`, `GET /guilds/{id}`, roles, channels), with caching and a memory of rejected tokens | `src/discord/validator.ts`, route `src/webui/routes/discord.ts` (`POST /api/discord/validate`), used by `src/cli/tui/guided.ts` |

So the manager asks for `GUILD_ID` and `CLIENT_ID` as required because of the bot's `docker-compose.yml:74-75`.

## 2. What replaces each step

### Where each part runs

- The token check, the application read, the server list and the install link run in the bot's web UI server (`src/webui`), which holds the token through `loadCredentials()` and can call Discord's HTTP API while the bot process is stopped or in standby.
- Turning on the privileged intents runs in the bot process at boot, between building the intent list (`clientInitializer.ts:708-713`) and the login. Only there is the exact intent set known, plugins included. It is the same code in standalone and managed mode.
- In managed mode the manager keeps owning the token. Its install wizard shows the token row alone once the compose markers are gone. Optionally, a new `kind: 'token'` in `validator.ts` gives it the same live check (section 4 texts).

### Field changes

| Today | After SU1 |
|-------|-----------|
| `DISCORD_TOKEN` | Unchanged. The only field the operator types. |
| `CLIENT_ID` | Removed from forms, compose files, checks and README. A value already set is ignored. |
| `GUILD_ID` | No typed field. The test server is the main server unless the operator picks another on the same screen, in a visible line marked optional (decision D3). Read through one getter. |
| `MAIN_GUILD_ID` | No typed field. Set by the server picker and stored in the bot's global data (decision D4). |
| `DEVS` | Still a field, now filled in from the application owner or team when empty, and still editable (decision D6). |
| Three intent toggles in the portal | Switched on by the bot for the intents its modules need (decision D1). |
| Invite link from OAuth2 URL Generator | An invite link made from the token, always offered by the bot manager and by the bot's web UI (required). Filling in the portal's Install Link setting is a separate extra (decision D8). |

Existing installs keep working: a set `GUILD_ID` or `MAIN_GUILD_ID` is read as the picked server, and the picker shows it selected (decision D9).

### Screens

Standalone mode, Credentials tab, first run. Each screen appears when the one before it is done; later visits show all four as a status list.

1. **Connect your bot.** Text: "1. Open the Discord Developer Portal and press New Application. 2. Give it a name and press Create. 3. Open the Bot page and press Reset Token. 4. Copy the token and paste it here." One field, "Bot token", and one button, "Check and save". On success: "Connected to {application name}. The bot's account is {bot name}." The token is saved.
   Under it, when `DEVS` is empty, a "Developers" field appears already filled in, visible and editable (decision D6): the application owner's user id, or for a team app the ids of the team owner and the accepted members with the admin or developer role. Its line says where the ids came from: "Filled in from your application's owner on Discord. These people can use dev-only commands and the System panels. Change or remove any id before saving." Saving writes `DEVS`. A `DEVS` that is already set is shown as it is and never replaced.
2. **Gateway access.** No input. One line per privileged intent that the installed modules need, with its state: "On", "Turned on by the bot", "Discord needs to approve this first", or "Off: switch it on in the Developer Portal". A link, "Open the Bot page", goes to `https://discord.com/developers/applications/{application id}/bot`, and a "Restart the bot" button applies a change made there. This screen fills in after the first boot, since the bot process does the work.
3. **Add the bot to your server.** A button, "Add to server", opens the install link (section 3). Below it: "Discord will ask you to pick a server. You need the Manage Server permission there." When `bot_public` is false and the operator may not be the owner: "Only the owner of this application can add the bot to servers, because Public Bot is off on the Bot page."
4. **Choose your main server.** A list of the servers the bot has joined, with icon and name, and a "Refresh" button. One server is selected for you when it is the only one. Below the list, one quiet line, always visible: "Test server (optional): the same as the main server. Change", which opens a second list (decision D3). Saving restarts the bot when the choice changed.

Then: "Your bot is ready." with the dashboard's Start button enabled.

Managed mode: screen 1 is the manager's install wizard (token row only). The manager also offers the invite link (below). Screens 2 to 4 are the same in the bot's web UI. `MAIN_GUILD_ID` is already editable there in managed mode (`setup.ts:248-251` is not limited to standalone), so the picker can write in both modes.

### Invite link in the bot manager (required)

The owner's requirement: from the bot manager, the owner can always get a link that adds the bot to a server, right after entering the token, without opening the Developer Portal. This does not depend on D8 or on anything set in the portal.

- Where: the manager's bot screen gets an "Invite link" row (and the install wizard shows it once the token is saved). It shows the link, ready to copy or open. In the manager's terminal application this is one more key and row.
- How: the manager calls `GET /applications/@me` with the token it already stores, takes `id`, and builds `https://discord.com/oauth2/authorize?client_id={id}&scope=bot%20applications.commands&permissions={P}`. The manager already makes Discord calls with the bot token (`src/discord/validator.ts`), so this is one more call of the same kind, and it works with the bot stopped.
- Permissions: the manager does not know the bot's modules. The bot reports its permission set `{P}` (section 3) to the manager over the existing bot-to-manager link (`BOT_MANAGER_INTERNAL_URL`, read in `src/webui/index.ts:37` and `src/updater/index.ts:131`), and the manager keeps the last one it got. Before any report, the manager uses the base set. I did not check what that link carries today or whether it can take this report.
- Failures: the token texts in section 4 apply. With no token saved yet: "Save the bot token first; the invite link is made from it."
- The bot's web UI shows the same link on screen 3, built the same way.

### Build changes, by file

- `envLoader.ts:831-850`: `validateCredentials` requires only `DISCORD_TOKEN`.
- `setup.ts:73-77`: `mainCredentialsConfigured` means the token is set; add `configured` for `app.jsx:288`.
- New routes in `setup.ts`, each with a row in `accessTable.ts:88`: `POST /api/setup/token-check`, `GET /api/setup/application`, `GET /api/setup/servers`, `PUT /api/setup/main-server`, `GET /api/setup/install-link`, `GET /api/setup/intents` (state written by the bot process at boot).
- One getter pair, `mainGuildId()` and `testGuildId()`, replacing the direct reads in `registerCommands.ts:99`, `handleCommands.ts:43`, `moduleReloader.ts:96`, `ipcToggleHandler.ts:136`, `systemInfo.ts:95-101`, `systemPanel.ts:35`, `panelPermissions.ts:93`, `adminPanelUI.ts:39`, `panelWebUIAdapter.ts:241`. Read at call time, not when a file loads, so a pick applies without stale values.
- `registerCommands.ts:269-273`: with no test server, register global commands and skip guild ones with a log line, instead of registering nothing.
- `handleCommands.ts:97`: with no test server, a `testOnly` command answers "Choose a main server in the web UI first."
- `clientInitializer.ts`, after `:713`: `ensurePrivilegedIntents(token, finalIntents)` (section 3), then build the client with the intents it returns (decision D2).
- `clientInitializer.ts:711`: the defaults ask for two privileged intents even when nothing needs them. Drop them from the defaults, so a bot with no modules asks Discord for nothing privileged.
- Remove `CLIENT_ID` and `GUILD_ID` from the three compose files, `setup.sh:412`, `README.md`, `CredentialsPanel.jsx` and `BotCredentialsSection.jsx`.
- `DEVS`: screen 1 writes it to the env, as `configManager.ts:171-176` reads it today; the prefill reads `owner` and `team` from the same application read (decision D6).
- OAuth: `DISCORD_CLIENT_ID` defaults to the application id from the token, and the help text in `setup.ts:399-410` and `CredentialsPanel.jsx:81-95` drops the separate application (decision D7).
- Manager: no change needed for the form. Required: the invite link (above): one call to `GET /applications/@me`, a link builder, a row on the bot screen and in the install wizard, and storing the bot's reported permission set. Optional: `validator.ts` `kind: 'token'` and its use in `install.ts` and `envedit.ts`.
- Bot: report the permission set to the manager at boot and after a module install or removal.

## 3. Each Discord call

All calls use the header form "Authorization: Bot {token}" that the reference page shows (its example token is left out here, because GitHub push protection reads it as a real token), and a user agent in the form "User-Agent: DiscordBot ($url, $versionNumber)" (https://docs.discord.com/developers/reference, `reference.mdx:122`, `:245`).

### Read the application: `GET /applications/@me`

Page: https://docs.discord.com/developers/resources/application, section "Get Current Application" (`application.mdx:248-251`): "Returns the application object associated with the requesting bot user."

One call gives the token check and every value setup needs. Fields used, with the page's words (`application.mdx:18-51`):

| Field | Quote | Used for |
|-------|-------|----------|
| `id` | "ID of the app" | Install link, portal link; replaces `CLIENT_ID` |
| `name`, `icon` | | Screen 1 |
| `bot` | "Partial user object for the bot user associated with the app" | Screen 1 |
| `bot_public` | "When `false`, only the app owner can add the app to guilds" | Screen 3 hint |
| `bot_require_code_grant` | "When `true`, the app's bot will only join upon completion of the full OAuth2 code grant flow" | Warn when true: the plain install link will not work |
| `owner`, `team` | "Partial user object for the owner of the app"; "If the app belongs to a team, this will be a list of the members of that team" | Decision D6 |
| `flags` | "App's legacy public flags" | Intent state |
| `approximate_guild_count` | "Approximate count of guilds the app has been added to" | Shown only; it does not decide the intent rule any more |
| `install_params`, `integration_types_config` | "Settings for the app's default in-app authorization link, if enabled"; "Default scopes and permissions for each supported installation context." | Decision D8 |
| `redirect_uris` | "Array of redirect URIs for the app" | Readable only; see below |

About `flags`, the same page (`application.mdx:154`): "The `flags` field is serialized as a number; however, this number will not grow beyond 31 bits. New flag bits beyond bit 30 will only appear in `flags_new`, a string-serialized integer containing the full set of flag bits." and "requests that accept flag values should continue to use the original `flags` field." The intent bits are 12 to 19, so `flags` holds them.

### Turn on privileged intents: `PATCH /applications/@me`

Page: the same, section "Edit Current Application" (`application.mdx:253-281`): "Edit properties of the app associated with the requesting bot user. Only properties that are passed will be updated." and, under the parameters table, "Only limited intent flags (GATEWAY_PRESENCE_LIMITED, GATEWAY_GUILD_MEMBERS_LIMITED, and GATEWAY_MESSAGE_CONTENT_LIMITED) can be updated via the API."

The bits (`application.mdx:160-167`):

| Bit | Name | Quote |
|-----|------|-------|
| `1 << 13` | `GATEWAY_PRESENCE_LIMITED` | "Intent required for bots in under 100 servers to receive presence_update events, found on the Bot page in your app's settings" |
| `1 << 15` | `GATEWAY_GUILD_MEMBERS_LIMITED` | "Intent required for bots in under 100 servers to receive member-related events like guild_member_add, found on the Bot page in your app's settings." |
| `1 << 19` | `GATEWAY_MESSAGE_CONTENT_LIMITED` | "Intent required for bots in under 100 servers to receive message content, found on the Bot page in your app's settings" |
| `1 << 12`, `1 << 14`, `1 << 18` | `GATEWAY_PRESENCE`, `GATEWAY_GUILD_MEMBERS`, `GATEWAY_MESSAGE_CONTENT` | "Intent required for bots in 100 or more servers to receive ..." |

The 100-server wording is out of date. The change log entry "June 10, 2026" (https://docs.discord.com/developers/change-log, `change-log.mdx:832-834`): "Previously, apps in fewer than 100 servers could access Privileged Intents by toggling them on in the Developer Portal, and apps in 100+ servers needed to apply for access." and "If your app has fewer than 10,000 users, you can continue accessing Privileged Intents by toggling them on in the Developer Portal. Once your app reaches 10,000 users, you'll need to apply for Privileged Intent access". The review guide (https://docs.discord.com/developers/gateway/getting-started-with-privileged-intent-review) adds: "That threshold is now based on the number of unique users who can see your app across all the servers it's in. If that number exceeds 10,000, your app needs to apply for Privileged Intent access." and, for apps over the line, "You will have 90 days from the date of the notification to apply."

So: the operator's app can switch the three on by itself while it reaches fewer than 10,000 users. The bot cannot count those users (no field I read gives that number), so it does not predict refusal; it tries, then reads the result.

Verified apps (https://docs.discord.com/developers/events/gateway, `gateway.mdx:453`): "Apps that qualify for verification must be approved for the privileged intent(s) before they can use them." What the PATCH answers for such an app is not on any page I read.

The call:

1. Wanted bits: for each privileged intent in the login list, its limited bit (`GuildPresences` to `1 << 13`, `GuildMembers` to `1 << 15`, `MessageContent` to `1 << 19`).
2. Read `flags` from `GET /applications/@me`. An intent counts as on when either its full bit or its limited bit is set. This is the same test the plugin runtime already makes on the Plugin Studio branch (`portalAllows` in `src/bot/modules/plugin-runtime/runtime/intents.ts:46-49`).
3. When something is missing, send `{"flags": current | wanted}`, with `current` read in step 2, so no bit that is on is sent as off. Whether that is needed, and whether the read-only bits in `current` are accepted, is try 3 and try 4 in section 5.
4. Read `flags` again. An intent whose bits are still both off is refused, whatever the HTTP answer was.
5. Log in with the intents that are on (decision D2).

What a login gets when an intent is off (`gateway.mdx:473`): "If you pass a privileged intent in the intents parameter without configuring it in your app's settings, or being approved for it during verification, your Gateway connection will be closed with a (4014 close code)." The close code table (https://docs.discord.com/developers/topics/opcodes-and-status-codes, `opcodes-and-status-codes.mdx:51`): "4014 | Disallowed intent(s) | You sent a disallowed intent for a Gateway Intent."

Discord's policy line on the same page (`gateway.mdx:457`): "You may only enable a privileged intent if your use case requires it to function and is consistent with our Developer Policy." The bot switches on only what an installed module asks for, never all three by default.

### The "Add to server" link and the default install link

Page: https://docs.discord.com/developers/topics/oauth2, "Bot Authorization Flow" (`oauth2.mdx:326-358`). Parameters: `client_id` "your app's client id", `scope` "needs to include `bot` for the bot flow", `permissions` "the permissions you're requesting", `guild_id` "pre-fills the dropdown picker with a guild for the user". Example: `https://discord.com/oauth2/authorize?client_id=157730590492196864&scope=bot&permissions=1`.

The button opens `https://discord.com/oauth2/authorize?client_id={id}&scope=bot%20applications.commands&permissions={P}`. On scopes (`oauth2.mdx:53`): `applications.commands` "allows your app to add commands to a guild - included by default with the bot scope". Both are listed anyway, to match the README and the default install settings.

`{P}` is a decimal string. Permissions page (https://docs.discord.com/developers/topics/permissions, `permissions.mdx:14`): "Permissions are stored in a variable-length integer serialized into a string". It is the union of:

- each installed module's `requiredPermissions` (`src/bot/types/moduleTypes.ts:130-131`, permission names as strings),
- each command's `botPermissions` (`src/bot/types/commandTypes.ts:76`, `:128`),
- a framework base set, to confirm in the build: `VIEW_CHANNEL`, `SEND_MESSAGES`, `SEND_MESSAGES_IN_THREADS`, `EMBED_LINKS`, `ATTACH_FILES`, `READ_MESSAGE_HISTORY`, `ADD_REACTIONS`, `USE_EXTERNAL_EMOJIS`.

On elevated permissions (`permissions.mdx:102`): "These permissions require the owner account to use two-factor authentication when used on a guild that has server-wide 2FA enabled." Screen 3 shows that line when `{P}` holds one of them.

Default install link: `PATCH /applications/@me` with `install_params` (`{"scopes": ["bot", "applications.commands"], "permissions": "{P}"}`), whose structure is (`application.mdx:173-178`) `scopes` "Scopes to add the application to the server with" and `permissions` "Permissions to request for the bot role". The example application object on the same page also carries `integration_types_config` with key `"0"` and `oauth2_install_params` of the same shape; the build writes both, as try 5 decides. The limits: "The Default Install Settings will appear on the Installation page when you have "Discord Provided Link" selected as your install link type." (`application.mdx:246`), and the parameters table has no field for the link type. So the button always uses the explicit link above, and the default install link is a best-effort extra.

### List the servers the bot has joined: `GET /users/@me/guilds`

Page: https://docs.discord.com/developers/resources/user, "Get Current User Guilds" (`user.mdx:274-311`): "Returns a list of partial guild objects the current user is a member of." Parameters: `after` "get guilds after this guild ID", `limit` "max number of guilds to return (1-200)", default 200. The `shard` parameter is needed only with large bot sharding, which `gateway.mdx:711` says applies "If your bot is in more than 150,000 guilds". The web UI pages with `after` until a page has fewer than 200.

This works with the bot process stopped. While it runs, the bot's own cache (`client.guilds.cache`, through the `Guilds` intent) holds the same list; the web UI uses the HTTP call so the picker works in standby.

### What stays manual

The guild web UI's OAuth fields. The PATCH parameters (`application.mdx:265-279`) are `custom_install_url`, `description`, `role_connections_verification_url`, `install_params`, `integration_types_config`, `flags`, `icon`, `cover_image`, `interactions_endpoint_url`, `tags`, `event_webhooks_url`, `event_webhooks_status` and `event_webhooks_types`. There is no `redirect_uris` (readable, not writable) and no client secret (the application object has no secret field). Decision D7 covers the OAuth client id.

## 4. Failures and what the operator sees

Status codes (`opcodes-and-status-codes.mdx:123-128`): "401 (UNAUTHORIZED) | The Authorization header was missing or invalid.", "403 (FORBIDDEN) | The Authorization token you passed did not have permission to the resource.", "429 (TOO MANY REQUESTS) | You are being rate limited". Close code `:42`: "4004 | Authentication failed | The account token sent with your identify payload is incorrect."

| Situation | How it is found | Text |
|-----------|-----------------|------|
| Empty field | Before any call | "Paste the bot token first." |
| Pasted with a `Bot ` prefix, quotes or spaces | Before any call | Cleaned without a message. |
| Not three parts joined by dots | Before any call | "This does not look like a bot token. Copy it from the Bot page with Reset Token." |
| Wrong or reset token | 401 | "Discord did not accept this token. It may have been reset. Press Reset Token on the Bot page, copy the new token and paste it here." |
| Slowed down | 429 | "Discord asked the bot to wait. Try again in {n} seconds." |
| No network | No answer | "The bot could not reach Discord. Check this machine's internet connection, then try again." |
| Discord error | 5xx | "Discord could not answer just now. Try again in a minute." |
| `bot_require_code_grant` is true | Application read | "The application asks for the full OAuth2 code grant, so Add to server will not work. Turn off Requires OAuth2 Code Grant on the Bot page." |
| PATCH refused, or the bit still off after it | PATCH answer and the second read | "Discord did not let the bot switch on {intent} by itself. Open the Bot page, switch on {portal name} under Privileged Gateway Intents and press Save Changes, then restart the bot." |
| The app needs Discord's review | The full bit is off and the PATCH is refused | "Discord needs to approve this bot for {intent} before it can use it. You can request it on the Bot page. Until then these modules stay off: {list}." (decision D2) |
| Login closed with 4014 anyway | Close code | "Discord refused the login because the bot asked for {intent}, which is off on the Bot page. Switch it on there, then restart the bot." |
| Saved token stopped working | 4004 at login, 401 on a call | "Discord no longer accepts the saved token. Paste a new one in Credentials." (Managed: "Change the token in the bot manager.") |
| The bot is in no server | Empty list | "The bot is not in any server yet. Press Add to server, pick your server, then press Refresh." |
| The picked server is gone | Not in the list at boot | "The bot is no longer in {server name}. Add it again, or choose another server." |
| A module needs a permission the bot's role lacks | Bot member permissions in the main server | "The bot's role in {server name} is missing {permission}, which {module} needs. Press Add to server again to grant it, or add it to the role in Server Settings." |
| The application owner or team cannot be read | Missing `owner` and `team` | The "Developers" field stays empty with: "Add your Discord user id here to use dev-only commands." |
| The token belongs to another application than before | Saved application id differs | "This token belongs to {new name}, not {old name}. Choose the main server again." |

## 5. Tests the build needs

Unit tests, with Discord answers faked (no network):

1. `validateCredentials` passes with the token alone and still passes with all three old values.
2. The token check maps each case in section 4 to its text, and never returns the token.
3. `ensurePrivilegedIntents`: no PATCH when each needed intent has its full or limited bit; a PATCH body of current flags with the missing limited bits added and no other change; never a full bit; the second read decides; a refused intent leaves the login list (or stops the boot, by D2); a bot with no modules sends nothing.
4. The permission union from manifests, commands and the base set, as a decimal string, with unknown names reported.
5. The install link builder, including `bot_public` false and `bot_require_code_grant` true.
6. The server list pages at 200 with `after`.
7. `registerCommands` with no test server registers global commands and no guild ones.
8. `handleCommands` answers a `testOnly` command with the "Choose a main server" text when no test server is set.
9. The getters: picked value, then old `MAIN_GUILD_ID`, then old `GUILD_ID`; read at call time.
10. `GET /api/setup/status` returns `configured`.
11. Access table rows for each new route.
12. Manager: a fixture compose file without the two markers gives a wizard with the token row only.
13. Web UI DOM test of the four screens, including the empty list and the refused intent states, and the optional test server line always shown on screen 4.
14. The `DEVS` prefill: an owner app gives the owner id; a team app gives the owner plus accepted admin and developer members; a set `DEVS` is left alone; the field stays editable and its source line is shown.
15. `DISCORD_CLIENT_ID` falls back to the application id, and a set value wins.
16. Manager: the invite link is built from a faked `GET /applications/@me` answer and the stored permission set; with no report it uses the base set; with no token it shows the "Save the bot token first" text; it never needs the portal's Install Link setting.

Tries for computer 1 on a fresh test application, before the build is merged. Each records the HTTP status and the body.

1. New application, no intent switched on in the portal. `GET /applications/@me`: record `flags`, `flags_new`, whether `install_params` and `integration_types_config` are present, `bot_public`, `bot_require_code_grant`.
2. `PATCH {"flags": current | 1<<15 | 1<<19}`. Check the answer's `flags`, a second GET, and the portal's Bot page switches.
3. With both on, `PATCH {"flags": current with 1<<19 removed}`. Does Message Content switch off? This decides whether "current |" is needed.
4. `PATCH` with a bit the API cannot change added (`1<<18`, and `1<<23` if the app has it). Refused or ignored, and with what error?
5. `PATCH install_params` with the install link type set to "None", then to "Discord Provided Link". Does it save in either case, does the type change, and does the portal show it? Repeat with `integration_types_config`.
6. Open the explicit install link; add the bot to a test server; check the bot role's permissions match `{P}`.
7. `GET /users/@me/guilds` with the bot in no server, then in one.
8. A wrong token on `GET /applications/@me`: the exact body.
9. Log in with the patched intents; confirm no 4014.
10. Switch Message Content off in the portal while a module needs it, then start the bot on today's `main`: what happens (crash loop, standby, message)? This is the baseline for D2.
11. Reset the token while the bot runs: what the bot does on 4004 today.

Computer 1 cannot try an application over 10,000 users or under review. The design treats every refusal the same way, so that case needs no special path.

## 6. Decisions for the owner

The owner answered on 2026-12-20. Each entry gives the situation, the options offered, and the answer.

**D1. Switching intents on without asking.** Settled: A. An operator installs a module that reads messages, and the portal switch is off. The bot switches it on at the next boot, and only what an installed module needs, and says so on screen 2 and in the log. (Not chosen: B, a "Turn on" button; C, never switch, show portal steps.)

**D2. An intent that cannot be switched on.** Settled: B. When Discord refuses, or the app needs review, the bot logs in without that intent, keeps the modules that need it off, and names them on screen 2 and in the System panel. (Not chosen: A, today's behaviour, where the login fails with 4014.) The plugin runtime already works this way for plugins (`runtime/intents.ts:66-75` on the Plugin Studio branch).

**D3. One server or two.** Settled, with a change. One pick sets both the main server and the test server. The separate test server is not hidden under Advanced: it is always visible on screen 4 as one quiet line, clearly marked optional, and the operator changes it only if they want to. (Not chosen: two full pickers; or main server only.)

**D4. Where the pick is stored.** Settled: B. In the bot's global data (the database on a Postgres bot), so every machine of a fleet agrees; `MAIN_GUILD_ID` and `GUILD_ID` in the env stay as overrides. This waits for the new data layer, as the row was filed. (Not chosen: A, `/data/.env` on each machine.)

**D5. Permissions in "Add to server".** Settled: C. The link asks for exactly what the installed modules and the base set need, and when a newly installed module needs more, the bot says so and offers the button again. (Not chosen: Administrator; or the exact set with no later notice.)

**D6. `DEVS` from the token.** Settled, with a change. When `DEVS` is empty, setup fills it in from `GET /applications/@me`: the `owner` id, or for a team app the team owner and members. The ids stay visible and editable before saving, and the screen says they came from the application on Discord (screen 1). A `DEVS` that is already set is never replaced. On the teams page (https://docs.discord.com/developers/topics/teams): the team object has `members`, "Members of the team", and `owner_user_id`, "User ID of the current team owner"; a member has `membership_state` (`INVITED` 1, `ACCEPTED` 2) and `role`, and "The owner role is not represented in the role field on the team member object." The design takes the owner plus accepted members whose role is `admin` or `developer`, and leaves out `read_only` members; that cut is a proposal, not something the owner decided.

**D7. The guild web UI's OAuth client id.** Settled: B. `DISCORD_CLIENT_ID` defaults to the bot's own application id, so only the client secret and the redirect address stay manual, on the bot's own OAuth2 page. The help text that asks for a separate application (`setup.ts:399-410`, `CredentialsPanel.jsx:81-95`) is rewritten to match. (Not chosen: A, keep the separate application.)

**D8. The Developer Portal's Install Link setting.** Partly settled. The owner's firm requirement: the bot manager always makes an invite link from the token, so the bot can be added right away (section 2). That link and the bot's own "Add to server" button spell out their permissions themselves, so they work whatever the portal says, and nothing here is manual.

What is still open is only the extra. Every Discord application has an Install Link setting on the Installation page of the Developer Portal. It is what the "Add App" button on the bot's profile in Discord (and in the App Directory, if listed) uses. The API can fill it in (`install_params`). It does not affect the manager's invite link or the bot's own button.
- A: Always fill it in with the current permissions.
- B: Fill it in only when the app has none, and leave an operator's own setting alone.
- C: Never touch it.
- Default unless the owner says otherwise: B. The profile button then works too, and an operator who set their own keeps it. Try 5 in section 5 may show the API cannot set it on a new app; then C is what happens anyway.

**D9. Bots already set up.** Settled: A. They stay as they are: the old values keep working, the old fields are gone from forms, and screen 4 shows the server already chosen. (Not chosen: B, ask once on the next start.)
