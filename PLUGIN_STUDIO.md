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
| Right-click command on a message or a member (under Apps) | |
| Reaction added or taken away, message deleted, channel deleted | |
| Member leaves, member gets or loses a role or changes nickname, bot started | |
| Message received (contains, equals, starts with, regex; optional channel) | Send message to a channel, send DM |
| Member joined | Add role, remove role |
| Button pressed (buttons made by the plugin's own messages) | Change saved variable (per user, per server or global), set temp value, random choice |
| Menu choice picked (dropdown menus made by the plugin's own messages) | Open a form (a Discord modal with up to 5 text fields) |
| Form submitted (defines the form's title and fields; answers insert as `{form.<field>}`) | If / otherwise (equals, contains, greater than, has role and more), wait, stop, debug log |
| | Saved lists: add to a list, find in a list (filters, order, at most 25, one path per record and one for none found), change a record, remove a record, count records |

Messages (Reply, Send message, Send DM) come in two layouts, drawn and edited in the
**message designer**:

- **Classic:** text, up to 10 embeds and up to 5 rows under them. A row holds up to 5
  buttons or one dropdown menu, so a message can carry 25 buttons. Embeds have every part
  Discord draws: author with picture and link, title with link, text, up to 25 fields
  (side by side or not), a small and a large picture, footer with picture, and the time.
- **Modern:** Discord's newer component layout. Text, text with a button or a small picture
  beside it, picture galleries, lines and spaces, rows, and colored boxes that hold the
  rest, in any order, up to 40 pieces and 4000 characters.

The checker counts what Discord counts (6000 characters across embeds, 40 pieces, 5 rows,
two buttons with the same name and value) and explains each limit. A DM keeps only link
buttons, since a press there would not reach the server. Older plugins with one `embed`, a
`buttons` list and a `menu` still load and run; the editor and the checker turn them into
`embeds` and `rows`. `{user.avatar}`, `{server.icon}` and `{bot.avatar}` give picture links.

Picks from a dropdown menu insert as
`{menu.value}`, `{menu.label}` and `{menu.values}`. Forms and menus follow Discord's rules,
which the checker explains: a form must be the first answer to a command, button or menu
(never after a Reply or Wait, and never from a message or member join), and has at most 5
fields.

A plugin can declare **saved lists** in Plugin details: each list has text, number or
user fields, and every server keeps its own records (`records-<plugin>.json` under the
server's `plugin-runtime` data, through dataManager like saved values). A record gets a
number that counts up from 1 and is never reused. After Add, Find or Change, the record
inserts as `{record.id}`, `{record.by}` and `{record.<field>}`; inside Find,
`{record.number}` is its position and `{found.count}` how many matched. Limits: 10 lists
per plugin, 10 fields per list, 1,000 records per list per server, 1,000 characters per
field, and 3 MB for all lists of one plugin in one server together. Past either limit, adding
a record or making one longer is refused with a message that the list is full. A plugin's
saved values in one server also share 3 MB, and a text value keeps up to 2,000 characters.
The "Suggestion box" template shows all of it. PLUGIN_STUDIO_DESIGN.md has the plan
beyond this: timers and settings, and their limits.

A plugin can also have **panels**, built in Build like everything else. A panel is a
real panel of the bot's panel system: it is listed in the admin panel and the web UI's
panel view, the panel system checks who may open it, and it adds its own Return and Close
buttons under every page. Two triggers draw it:

- **Panel opened** runs when someone opens the panel. Its inspector also holds the panel's
  settings: name, icon, description, where it is listed, its order, the Discord permission
  needed (Manage Server unless changed), roles or members who may open it, whether it asks
  for a channel (as Panel channel), and whether it is posted for everyone.
- **Panel button pressed** runs when a button on a panel page is pressed. The button's value
  arrives as Carried value, as with message buttons.

Their flows use the Panels blocks: **Show panel page** (a message from the message designer,
whose preview shows the panel system's buttons), **Show a list** (records from a saved list,
paged through `listUtils` in the detailed, compact or both views, with an Open button or
dropdown that presses a panel button with the record's number), **Show a notice**,
**Close the panel** and **Open a panel** (from a command, button or menu). Page buttons and
list presses keep everything they need in the custom id, so nothing is stored per viewer.
Turning a list page draws the page again without running blocks that save, send or wait.
Limits: 3 panels per plugin; the plugin id and the panel id fit in 50 characters together.
Panels saved in the round 5 format, with pages, are turned into these triggers and flows
when they are loaded. The Suggestion box template has a panel that lists ideas by votes,
opens one and removes it.

A plugin's blocks live in **flows**. A flow is one chain of blocks, and any number of
triggers can start it: a slash command and a button can run the same chain. A flow can
declare **inputs** (member, channel, role, text, number or yes/no), which its blocks use as
`{input.<name>}`, and for a member, channel or role also `{input.<name>.id}` and
`{input.<name>.name}`. Each trigger says where each input comes from: a command option, the
person who started it, the channel it happened in, a form answer, the picked menu value,
the value the button carries, or a value you write (which can use other values). A source
can fall back to another when it is empty. A command option with the same name as an input
fills it without any setting. A button can **carry a value** of up to 25 letters, digits or
dashes once its values are filled in, such as `{input.member.id}`, and the button's trigger
reads it as `{button.value}` or passes it into an input.

The checker compares every trigger of a flow with its inputs: an input that nothing fills
is a warning on that trigger, and a source the trigger cannot give or of the wrong kind
(a channel for a member) is an error. A shared flow that uses a value only some of its
triggers give, such as `{option.member}`, is a warning with a one-click fix that turns the
value into an input. A trigger written in the old format, with its own blocks, still loads
and runs; the editor turns it into a flow of its own when it opens. **Pages** are optional
and only sort flows in the editor; a page can hold one flow or many. Limits: 25 flows,
10 inputs per flow and 10 pages per plugin. The "Shout-out" template shows a command and a
button sharing one flow, with the button passing on the member it is about.

### The editor

- **Canvas.** The canvas shows the flows of the open page side by side. Each flow lists
  the triggers that start it, what inputs it needs, and its blocks; a condition splits into
  Yes and No paths side by side. Blocks are dragged from the palette, between places or
  between flows, added with the + between blocks, duplicated or deleted from the block.
  Another trigger starts this adds a trigger to a flow; New flow starts a new one. Pages
  sit above the canvas. A flow is as wide as its paths need, so a check inside a For each
  record inside another check stays apart from the next flow, and lines show where each
  path splits off and joins back.
- **Canvas view.** The buttons beside the pages hide the block list or the side panel,
  zoom from 50% to 125% (or Ctrl and the mouse wheel), fit the page's flows on screen, and
  open full screen (Esc leaves it). Dragging an empty spot moves the canvas. Picking a block
  or a trigger brings the side panel back. The browser remembers these between visits.
  The editor spans the whole width of the window, past the dashboard's usual column, and the
  canvas runs nearly to the bottom of the window.
- **Inspector.** Clicking a block, a trigger, a flow's name or a page opens its settings on
  the right. A flow's settings hold its name, page and inputs. A trigger's settings hold
  "What it passes in": where each input comes from, whether it is filled, and buttons that
  fix a missing input (add a same-named option, use the button's value, use the person who
  started it, and so on). Channels,
  roles and members are picked from lists of the test server's channels and roles
  (`GET /api/plugins/guild-info`), with "the channel where it happened", the command's own
  options and a custom ID as the other choices.
- **Rich message editor.** Message text is edited like a word processor: bold, italic,
  underline, strikethrough, code, spoiler, headings, quote and lists from a toolbar or
  Ctrl+B/I/U. Values such as the user's name are added from an **Insert value** menu,
  grouped and searchable, and show as chips, not `{braces}`. A Visual / Markdown / Both
  switch shows the rich view, the raw Discord markdown, or both. The plugin still stores
  plain Discord markdown with `{placeholders}`, so the JSON and the engine did not change.
  The Insert value menu, the block menu and the trigger menu float above the page, so
  panes and tables cannot cover or clip them.
- **Message designer.** A message block shows its Discord-style preview in the side panel;
  clicking any part of it opens the designer at that part, full screen. There you write the
  text, titles and fields in the preview itself, add embeds, rows, buttons, boxes and
  pictures with Add buttons, set the rest (colors, picture links, what a button carries) on
  the right, and see the limits fill up. The picked part gets Move up, Move down, Copy and
  Remove buttons right above it, and the same ones stay on the right. A panel page shows with
  a purple edge and a Panel page heading, so it is not taken for a normal message. The
  preview draws Discord's time markup (`<t:N:f>`) as a reader sees it, and common `:name:`
  emojis and server emojis as pictures; the editor keeps both as typed. Classic and
  Modern switch with one click and carry the text, pictures and buttons across. Problems in
  the message are listed in the designer and select the part they are about.
- **Preview.** Message blocks show a Discord-style preview with sample values and the
  "Only you can see this" note. Forms show a preview
  of the pop-up on the form trigger and on each Open a form block.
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

Nobody edits a file for intents. The bot already builds its login intents from what each
module needs: the union of every manifest's `requiredIntents`, the internal events' intents
and the payment providers' `getRequiredIntents()`, collected in `clientInitializer.ts` and
fixed for that login. Plugins join that same list:

1. A module can now export `requiredIntents()` from its `hooks.ts` (new in `ModuleHooks`).
   The loader picks it up, and `clientInitializer.ts` adds what it returns to the module
   intents before login, with a 10 second cap. Static needs stay in `module.json`.
2. `plugin-runtime`'s hook returns the privileged intents its turned-on plugins need:
   Message Content for message triggers, Server Members for member join triggers. Their
   non-privileged needs (`Guilds`, `GuildMessages`) are in `module.json` and always asked
   for, so they never need a portal step. Forms and menus need nothing extra.
3. Before adding a privileged intent, the hook reads the application's flags from Discord.
   An intent the Developer Portal has off is left out, with a `[PluginRuntime]` warning,
   because asking for it makes Discord refuse the whole login.
4. Plugin Studio shows a warning triangle for each need the bot did not log in with. For a
   portal switch that is off, it names the exact place: Applications, the bot, the Bot page,
   Privileged Gateway Intents, the switch by name, then Save Changes, with a link to that
   bot's page. It adds that bots in 100 or more servers need Discord's approval first (and
   says so plainly when this bot is that big). Then one Restart the bot button applies it.

Why a restart and not a reconnect: Discord takes intents only when a connection identifies,
and in this bot the login intents are fixed per process and shared with the shard fleet
(`fleet/state.ts` `setLoginIntents`, used by `shardBoot` and the reshard logic when nodes
take shards). A reconnect with other intents inside one process would leave the fleet's
idea of the login out of date, so changing that safely belongs with the fleet code on
`main`. The restart path (`POST /api/bot/restart`) already handles everything.

Administrator permission does not grant gateway intents, so that case needs no special
handling.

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

A plugin can declare **server settings** in Plugin details: what each server may change
without opening the editor, like the channel to greet in, a role to give, a colour or a few
texts to pick from at random. Types: text, several texts (one is picked at random each run),
number (with a lowest and highest), on or off, colour, a choice from a list, a role, a list
of roles, a channel and a list of channels. A setting can have a group, which becomes a tab.
Each plugin gets a `<Plugin name> Settings` panel in the bot's own Settings panel list, built
by the existing settings system, so server admins edit them like any module's settings and
the values are stored per server the same way. The editor shows how that panel looks.

Values insert as `{setting.<id>}` from the Server settings group of the value menu. A role
list gives every role (`<@&id>` each) and `{setting.<id>.count}` how many. Role and channel
pickers in blocks offer "The role each server sets in ...", and colour pickers offer a colour
setting. Add role and Remove role take up to 10 roles at once. Text settings can use values
like `{user}` themselves. Limits: 25 settings per plugin.

Every trigger except a member join can say **who may use it**: a Discord permission, roles
that each server picks in a role setting ("Make an Allowed roles setting" adds one), and
fixed roles. Anyone else gets a short private answer (yours to word); a message from them is
ignored. A permission on a slash command also hides the command from members without it. A
role setting that a server left empty limits no one. The Welcome template uses settings for
its channel, texts, colour and role.

Three blocks work with numbers and text built over a run:

- **Calculate** keeps a number as `{temp.<name>}`: add, take away, multiply, divide, the
  remainder, a power, the lower or higher of two, a random whole number in a range, and
  rounding (with a number of decimals), rounding down or up, and dropping a minus sign. A
  value that is not a number counts as 0 and the run log says so; dividing by 0 gives an
  empty result. Results print without float noise (0.1 + 0.2 is 0.3).
- **Repeat** runs its blocks up to 50 times, with `{loop.number}` (1, 2, 3) and
  `{loop.count}` inside. The count can be a value, such as a command option; above 50 it
  runs 50 times and notes it. Repeats can nest.
- **Add to a text** adds a piece to `{temp.<name>}` with a new line, a space, a comma or
  nothing between pieces. Inside Find in a list it builds one line per record (the
  Suggestion box's /ideas uses it), and inside Repeat a bar or a list of rolls. A built text
  holds up to 4,000 characters.

The "Dice roller" template uses all three: `/roll dice sides` rolls each die, lists the
rolls and adds them up.

Time has two triggers and four blocks:

- **Planned time reached** runs at a time a **Plan a run** block set, in the server it was
  planned in, with the same member and channel and one carried value (a record number, for
  example). Planned runs are saved per server, so a restart does not lose them; a run is
  removed once it has run, so one that a restart cut off starts again. A run whose plugin is
  off waits and starts once the plugin is turned on; one whose plugin or trigger was deleted
  is dropped, and the run log says so. Each server holds up to 200, from 5 seconds to 90 days
  ahead. **Cancel planned runs** removes all of
  them or only those carrying a value, and keeps how many went as `{cancelled.count}`, so a
  button can tell whether it came in time (a 15 second window, for example).
- **Every N minutes** runs in every server the bot is in, from 5 minutes to a week apart.
  The first run comes that long after the plugin is turned on.
- **Work out a time** keeps a time later or earlier than another (`1h 30m`, `2 days`,
  `1.5h`, a plain number counts as minutes), reads one as it is, or works out how long it is
  between two. A time prints in each reader's own time zone, with `.relative`, `.date`,
  `.clock` and `.unix` parts. Saved lists have a time field, and Find in a list can compare
  it with "now" or "in 2h".
- **Wait between uses** lets each member, or the whole server, use something once per
  wait, with a shorter wait for chosen roles. While the wait lasts its While waiting blocks
  run, or the member is told when they can use it again.

One shared clock checks every 5 seconds, not a timer per plugin. Runs that time starts have
no one to answer, so the checker flags Reply there and offers Send message, and it flags a
DM or a per-member wait in a run every N minutes. The "Reminders and daily reward" template
shows all of it: `/remind`, `/daily` with a shorter wait for a role setting, and `/fish`,
where a button has 15 seconds to catch the fish.

Messages sent before can be changed later:

- **Reply** and **Send message** can keep the message they send under a name, as
  `{temp.<name>}`, a message link, with `.id` and `.channel`. A reply only its user can see
  cannot be found again, so it is not kept. Saving the link in a list (a text field) lets a
  later run, such as a planned run, find the message.
- **Change a message** replaces a message the bot sent, buttons included, in the same layout.
  On the message a button or menu is on, the press itself updates it, so Discord shows no
  "interaction failed".
- **Reply to a message** answers with a Discord reply, notifying its author only when asked.
- **Remove buttons** takes the buttons and menus off a message and keeps its text and pictures.
- **Delete a message** deletes one; a message the bot did not send needs Manage Messages.

Each picks its message from a list: one kept earlier in the run, the message a button or
menu is on (`{message.link}`), a link saved in a list, a carried value, or a link pasted from
Copy Message Link. Every message must be in the server the run is in. The checker flags a
message that is not a link and `{message.link}` under a trigger with no message. The "Poll with
a closing time" template counts votes in its own message and closes itself; the fish game in
the Reminders template now takes its Catch button off when the fish gets away.

**Forms** take more than typed text. Each field has a kind: a typed answer, a menu, round
buttons (pick one), tick boxes (pick several), one tick box, or a menu of members, roles or
channels. A field can have a line under its question. A typed answer can be checked: a
number, a whole number with a smallest and largest answer, a length of time such as 2h, or
a web link. Menus, round buttons and tick boxes can add a choice for each record of a saved
list, filtered and in order, and so can a message's dropdown menu. A message row can also
hold **buttons from a saved list**, one per record up to 5, each carrying its record number.
In the form's blocks, `{form.x}` is the answer; picks also give `{form.x.label}` and
`{form.x.count}`, and member, role and channel picks give `{form.x.id}` and `{form.x.name}`.
When an answer fails its check, or a block **Send the form back** runs, the member gets a
private message saying what to fix and a **Fix my answers** button that opens the form again
with their answers filled in. Those answers are kept per server for a day. The Event sign-up
template shows all of this. The web UI's panel view still draws only typed answers, so a
form with picks opened from a panel works in Discord only.

**Random draws and safe changes.** Find in a list can go **in random order**, drawing that
many records with none twice. Going by a number, it can **also show records tied with the
last one**, and `{record.rank}` gives tied records the same place (1, 1, 3). Add to a list
can add **only when no record matches**; otherwise its **Already there** path runs with the
record that matched. Change a record can stop at **no higher than** or **no lower than** a
limit; a change that would pass it is left out and its **Can't change** path runs. **Change
every match** changes one field of every matching record. These checks and changes are made
in one save, so two members pressing at the same moment cannot both take the last seat or
enter twice. Random choice, Calculate and `{random:1-6}` share one source of random numbers
that tests can fix. The Giveaway template draws winners at random; the Poll and Event sign-up
templates now use the safe checks. `rank` is no longer free as a field name.

**Who gets notified.** Reply, Send message and Reply to a message have a **Who gets notified**
choice: every member the message mentions (as before), no one, or **only the ones listed**,
as mentions or ids that may be inserted, such as `{user} {record.member}`. Mentions still show
as names either way. A role is notified only when it is listed, and @everyone never is.

**Right-click commands.** A **Right-click command** trigger puts a command under Apps when
someone right-clicks a message or a member. Its name may have capitals and spaces, up to 32
characters. It gives `{target}`, `{target.name}`, `{target.id}` and `{target.avatar}` for the
member right-clicked or who wrote the message, and on a message also `{message.content}`,
`{message.id}` and `{message.link}`. A flow input can take **the member right-clicked** as its
source. It can open a form or a panel like a slash command, goes to Discord with **Publish
commands**, and keeps a name apart from every other command, because the command handler finds
a command by name alone. Discord takes 5 of each kind per scope, counting other modules' ones;
Publish leaves the rest off and says which. The Quote book template shows one.

**Server events.** More triggers run on what happens in a server:

- **Reaction added or removed**, for one emoji (a standard one, or a server emoji by name) or
  any, in one channel or all. It gives `{reaction.emoji}`, the message's text and link, and
  the member who reacted as `{user}`. It can reply to or change its message.
- **Message deleted** gives the message's text and who wrote it, for messages the bot saw since
  it last started; for older ones both are empty. The bot's own messages never run it.
- **Channel deleted** gives the channel's old name as `{channel.name}`.
- **Member leaves** and **Member changed** (gets a role, loses a role, or changes nickname;
  for a role, one role or any) need the Server Members intent, as Member joins does. A change
  gives `{change.role}` or `{change.before}` and `{change.after}`. A member the bot had not
  seen before the change is skipped, since there is nothing to compare.
- **Bot started** runs once in every server after the bot logs in, and not again when the
  module is reloaded.

None of them has anything to reply to, so Reply is flagged; Who may use it does not apply to
the ones no member starts. One event runs at most 5 triggers across plugins. The Star board
and Server log templates show them.

**The bot's own tools.** Plugins use the bot's shared readers where the bot has one:
lengths of time (a wait, a cooldown, a form's duration check) are read by the bot's duration
reader, so "1h 30m", "1.5h" and "2 hours and 5 minutes" mean the same as in every module and a
bare number is minutes; text goes through the bot's emoji handler, so `:name:` becomes the
emoji. Buttons and dropdown choices take an **emoji** too, picked from common ones or typed as
a standard emoji, `:name:` or a server emoji's name; one the bot cannot read is left off the
button rather than making Discord refuse the message. A reaction trigger reads its emoji the
same way. Panel lists page with the panel system's list view (5, 15 or 6 records a page by
view), which keeps the page in range when records go away.

**Who may open a panel, per server.** A panel's **Who may open it** can also name a role or
role list setting, as a trigger's can: the roles each server picks there join the panel's fixed
roles. A member needs the permission and one of those roles; a server that picked none limits
no one beyond the permission. `smdb` without `--user` and a dev on the devs' site skip the role
check; a member on the member page does not.

## What changed, file by file

New files (nothing else uses them, so they cannot clash with work on `main`):

- `src/bot/modules/plugin-runtime/` - the module: `module.json`, `hooks.ts`, `engine/`,
  `runtime/`, `events/messageCreate/`, `events/guildMemberAdd/`, `README.md`.
- `src/webui/routes/plugins.ts` - `/api/plugins` routes.
- `src/webui/public/components/PluginStudioPanel.jsx` - Plugin Studio and the Dev Modules
  sub-tabs (`PsDevWorkspace`). All its top-level names start with `Ps`, `PS_` or `ps`, and
  its styles are injected as `ps-*` classes, so it does not touch the shared CSS.
- `test/unit/pluginRuntimeEngine.test.ts` - 23 tests for the engine and the editor's data.
- `test/unit/pluginRuntimeIntents.test.ts` - 4 tests for the intents the bot asks for at boot.
- `test/unit/pluginRuntimeForms.test.ts` - 7 tests for forms, menus and their custom ids.
- `test/unit/pluginRuntimeRecords.test.ts` - 8 tests for saved lists and the Suggestion box template.
- `test/unit/pluginRuntimePanels.test.ts` - 7 tests for panel triggers and blocks, their custom ids, the checks and the upgrade of round 5 panels.
- `test/unit/pluginRuntimePanelHost.test.ts` - 2 tests for registering plugin panels and drawing, paging, opening and removing through the panel system.
- `test/unit/pluginRuntimeFlows.test.ts` - 12 tests for flows: inputs, the checks across triggers, carried button values and runs from two triggers.
- `test/unit/pluginRuntimeMessages.test.ts` - 8 tests for messages: rows, embeds, the modern layout, Discord's limits, DMs and every template.
- `test/unit/pluginRuntimeMath.test.ts` - 12 tests for Calculate, Repeat, Add to a text and the Dice roller template.
- `test/unit/pluginRuntimeTime.test.ts` - 22 tests for durations and times, Work out a time, time fields, planned runs, cancelling, waits, the checks and the Reminders template.
- `test/unit/pluginRuntimeTimers.test.ts` - 8 tests for storing planned runs, the limit, rounds every N minutes, waits and the shared clock.
- `test/unit/pluginRuntimeEdits.test.ts` - 13 tests for message links, keeping messages, changing, answering, stripping and deleting them, the checks, the Poll template and the Discord payloads.
- `test/unit/pluginRuntimeFormFields.test.ts` - 12 tests for every kind of form field, choices and buttons from saved lists, answer checks, sending a form back, drafts and the Event sign-up template.
- `test/unit/pluginRuntimeRecordsSafe.test.ts` - 18 tests for random order, ties and places, the run's random numbers, adding only when nothing matches, limits on a change, changing every match, two runs at the same moment against the real store, the checks on these options and the Giveaway template.
- `test/unit/pluginRuntimeMentions.test.ts` - 4 tests for reading the Notify only list, what each message may notify, what Discord is sent and the checks.
- `test/unit/pluginRuntimeEmoji.test.ts` - 6 tests for emoji on buttons and menu choices and lengths of time read by the shared reader.
- `test/unit/pluginRuntimePanelRoles.test.ts` - 2 tests for a panel's role setting: what is saved and the roles each server ends up with.
- `test/unit/pluginRuntimeEvents.test.ts` - 12 tests for the server event triggers: what is saved, what each gives, emoji and member change matching, and runs through dispatch.
- `test/unit/pluginRuntimeContextMenus.test.ts` - 14 tests for right-click commands: names, limits, what they give, what Discord is sent, publish changes and a Quote book run.
- `test/unit/pluginRuntimeSettings.test.ts` - 9 tests for server settings: values, the checks, runs with and without values, who may use a trigger, a command's permission, and the settings panel saving and reading values.
- `PLUGIN_STUDIO.md` - this note, and `PLUGIN_STUDIO_DESIGN.md`, the plan beyond it.

Small edits to shared files (the places a merge can conflict):

| File | Change |
| --- | --- |
| `src/webui/server.ts` | One import and one `app.use('/api/plugins', requireAuth, createPluginRoutes(botManager))` after the dev modules route. |
| `src/webui/public/app.jsx` | One line: the Dev Modules tab renders `<PsDevWorkspace />` instead of `<DevModulesPanel />`. `DevModulesPanel.jsx` is not changed. |
| `scripts/buildFrontend.cjs` | `components/PluginStudioPanel.jsx` added to `ADMIN_FILES`, after `DevModulesPanel.jsx`. |
| `test/unit/s3Frontend.test.ts` | The admin bundle file count goes from 29 to 30. |
| `test/unit/nb78BootListeners.test.ts` | Skips IPC handlers under `src/bot/modules/`, since a module registers its handler when it loads and this test's boot loads no modules. |
| `src/bot/types/moduleTypes.ts` | `ModuleHooks` gains an optional `requiredIntents()`. |
| `src/bot/internalSetup/utils/moduleLoader.ts` | The hooks object picks up `requiredIntents` when the module exports it. |
| `src/bot/internalSetup/clientInitializer.ts` | One loop after the manifest intents adds each module's `requiredIntents()`. |
| `src/bot/internalSetup/utils/settings/settingsDiscovery.ts` | `registerSettingsSchema` and `unregisterSettingsSchema`, a map of schemas added at run time that `getCachedSchema` falls back to and `clearSchemaCache` keeps. Re-exported from `settings/index.ts`. |
| `src/bot/types/settingsTypes.ts` and `settings/settingsBuilder.ts` | A text setting can say `multiline: true`, and its edit form then uses a paragraph box. |

Plugin bodies are sent as `application/x-plugin+json` and parsed by the router with a
256 kb limit, because the server's JSON parser stops at 10 kb on the network port and the
devs' site (64 kb on the local socket). That type is not one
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
2. Conflicts can only come from the shared files above. Each edit is a line or two:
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

Scheduled triggers, a saved
values viewer, permission checks on plugin commands, a test run with a fake event, sharing
plugins through the App Store.
