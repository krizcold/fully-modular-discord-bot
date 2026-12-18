# Plugin Studio: where it goes next

This is the plan for growing Plugin Studio from quick commands to plugins the size
of a giveaway or a response manager, without turning it into a programming
language and without copying another product. PLUGIN_STUDIO.md describes what is
built today; this file describes the direction, the parts that are built in this
round, and the limits we accept on purpose.

Only public code was used as reference: the examples module, the Panel system
(`src/bot/types/panelTypes.ts`, `internalSetup/utils/panel/`), the Settings system
(`src/bot/types/settingsTypes.ts`, `internalSetup/utils/settings/`) and dataManager.
Nothing in this branch reads, names paths in or copies from private modules. When a
section below says "giveaway-sized", it means the shape of the problem (a list of
records, a timer, a panel to manage them), not anyone's implementation.

## The idea in one paragraph

A plugin is data the bot interprets, and every capability it gets is a thin,
declarative wrapper around a system that code modules already use. Plugins do not
get their own storage, their own panels or their own settings format: they get
dataManager through `store.ts`, panels through `PanelManager.registerPanel`, and
settings through the same schema shape as `settingsSchema.json`. That is what makes
the hard part cheap. A plugin that lists records in a panel uses `listUtils` and
`paginationUtils` exactly as a module does, so it gets the same look, the same
pagination buttons, the same web UI adapter and the same fixes when those change.

## How this differs from block builders like BotGhost

Block builders are good at the first ten minutes and then hit a wall: the project
lives only in their editor, every new need is a new block, and outgrowing it means
starting over in code. Our design takes a different shape.

1. **Text and canvas are the same document.** The canvas, the markdown view and the
   JSON file are three views of one versioned format. Plugins can be diffed,
   reviewed in a pull request, copied between bots and edited by hand.
2. **Same systems as code.** A plugin panel is a real panel, a plugin setting is a
   real setting, a plugin variable is a dataManager record. An admin cannot tell a
   plugin's panel from a module's, and neither can the web UI.
3. **A way out, not a wall.** The planned "Turn into a module" action writes a
   TypeScript module with the same behaviour, using the same shared helpers, so a
   plugin that outgrows the studio becomes a starting point in code instead of a
   rewrite. Because blocks map one to one onto shared helpers, that export stays
   readable.
4. **Layers, not one big palette.** The palette shows quick blocks first. Forms,
   menus, records, schedules and panels arrive as layers a plugin opts into, so a
   simple command never shows the complexity of a big one.
5. **Checks before it runs.** Every plugin is validated when saved, with the
   problems pointing at the exact block, and the runtime enforces the same limits.

## Round 6 plan: flows, a message designer, panels in Build

Cristian reviewed round 5 on Dec 17. This section is the plan that answers that
review. Where it conflicts with the layers below, this section wins.

### What the review found, and where it came from

- **One trigger per tab is BotGhost's shape too.** Their docs describe one tree per
  command or event, starting from its root block. Our tab per trigger copied that
  shape without meaning to. We want our own: one chain of blocks that several
  triggers can start.
- **Message editing is a sidebar form.** That is enough for a short reply. It is not
  enough for Discord messages with many rows of buttons, or for the two layouts
  Discord has: classic messages (text and embeds) and Components V2 (containers,
  sections, separators, galleries).
- **Plugin panels skipped most of the Panel system.** I used `registerPanel`,
  `createV2Response` and `buildListView`, but drew the editor's preview myself. So
  the preview leaves out what the real system adds. Plugins also cannot set:
  - the Return and Close row that `injectReturnButtonIfNeeded` adds;
  - notifications and `closePanel`;
  - modals through `handleModal`;
  - `registerAsCommand`, `allowedRoles` and `allowedUsers`, and `requiresChannel`;
  - persistent panels, the category, the icon and the order;
  - list Edit buttons that run something.
  Panels were also a separate editor, not part of Build.

What I read in the repository for this plan:

- `types/panelTypes.ts`, `PanelManager` and `panelResponseUtils.ts`: the injected
  navigation row, the notification and close helpers, the 40-component budget.
- `listUtils.ts` (view modes and Edit buttons) and `paginationUtils.ts`.
- The V2 builders and the examples panel.
- `panelWebUIAdapter.ts` and `panelSerializer`, and the web UI's shared
  `PanelRenderer.jsx`, which is in the same admin bundle as Plugin Studio.
- `settingsTypes.ts` and the examples `settingsSchema.json`.

### 1. Flows: several triggers, one chain

- A **flow** is one chain of blocks plus one or more triggers that start it.
- A **page** in the editor is only a named group of flows, laid out side by side on
  one canvas, for tidiness. A page can hold one flow or many. A plugin made before
  this round opens as one page per trigger, so nothing changes for it.
- A flow declares **inputs**: named, typed values such as Member (a user), Channel,
  Role, Text, Number or Yes/No. Blocks use them as `{input.member}`.
- Each trigger says how it fills each input. Examples:
  - a slash command fills one from an option;
  - a button fills one from the person who pressed it, a fixed user, or a value
    stored on the message that made the button;
  - any trigger can use a fixed value or a condition, such as "the option if given,
    otherwise the person who ran it".
- **Checks across triggers.**
  - A flow that uses an input one of its triggers leaves empty gets a warning on
    that trigger, with a one-click fix: "Fill Member from the person who pressed".
  - A value of the wrong kind is an error.
  - Trigger-only values like `{option.member}` in a shared flow get a warning that
    offers to turn them into an input.
- A value that means "several users" (a role's members, a list) is planned. The
  first version has single values only.

### 2. Message designer, shared by every message

- One designer for Reply, Send message, Send DM and panel pages. It opens as a wide
  overlay, not in the sidebar. The preview is the editor: click a part of it to edit
  it there, and its settings show beside it.
- **Classic layout:**
  - content;
  - up to 10 embeds, each with author, title and link, description, fields that can
    sit side by side, thumbnail, image, footer, timestamp and colour;
  - up to 5 rows, each holding 5 buttons or one menu.
- **Modern layout (Components V2):**
  - containers with an accent colour;
  - text, sections with a thumbnail or a button beside them, separators, galleries;
  - rows of buttons and menus.
  The designer counts toward Discord's 40-component budget as you build.
- The preview draws through the web UI's own `PanelRenderer`. So a plugin message
  looks the way the panel viewer would draw it, and there is no second renderer to
  keep in step.
- Buttons and menus are placed in **rows** and can be dragged between them. Each one
  starts a flow, so it can pass inputs.

### 3. Panels become triggers and blocks in Build

- A panel is declared in Build with the real `PanelOptions` fields:
  - name, description, category, icon and order;
  - who can open it: a permission, roles or users;
  - an optional slash command;
  - whether it needs a channel;
  - whether it stays as a persistent message.
- **Panel opened** and **Panel button pressed** are triggers. **Show panel page**,
  **Show a list**, **Notify** and **Close panel** are blocks. So a panel button can
  check a condition, change a record, open a form or show another page, with the
  same blocks as anything else. Nothing is written twice.
- A page is a message from the designer. The real panel code renders it, so the
  Return and Close row, the size budget and the web UI adapter all apply.
- **Show a list** uses `buildListView` with all four view modes. Its Edit buttons
  and dropdown start a flow, with the picked record as `{record.*}`.
- The panels format from round 5 converts to this on load. No data is lost, since
  it never reached `main`.

### 4. Smaller fixes in this round

- Command options and form fields say **Optional** instead of "Must be filled in",
  with the meaning flipped. Done.
- Button rows arrive with the designer (item 2). Until then the old limit of 5
  stays.

### 5. Rebuilding the existing modules

The goal stays: rebuild every existing module, private ones included, as plugins.
Private module code and texts never go into this repository, so this table names
capabilities only. It was checked against a plain description of seven modules
(three public, four private), ordered from the one that asks least to the one that
asks most: dice and a number game, a text toy with a stored wait, a role for long
boosters, role assignment, polls with rounds, the giveaway, and a contest between two
members with role bonuses.

| Capability | Modules that need it | State |
|---|---|---|
| Commands with options, private replies, roles, conditions, a random line | all | built |
| Saved lists: add, find, change, remove, count | 4 | built; a limit per owner (per poll) instead of per server is still open |
| Buttons that carry a value | 4 | built |
| Panels: list with states, a page per record, buttons that run a flow | 4 | built (step 3) |
| Settings per server: roles, colours, texts with several variants | 7 | built (step 4) |
| Arithmetic on values of the run, the highest of several, limits | 4 | built (step 5) |
| Repeat a step N times, build text in a loop | 2 | built (step 5) |
| One line per record in a message (lists, standings, bars) | 4 | built (step 5) |
| Time: now, a stored time, a wait per member with shorter ones by role | 3 | built (step 6) |
| At a time, every N minutes, surviving a restart | 3 | built (step 6) |
| Edit, reply to or delete a message sent before; remove its buttons | 4 | built (step 7) |
| Buttons, menus and form choices made from a saved list | 3 | built (step 8) |
| Forms with round buttons, tick boxes and role, member or channel menus, filled in | 4 | built (step 8) |
| Who may use it: a list of roles or a permission | 5 | built (steps 4 and 9) |
| Draw N different records at random; the top N with ties | 2 | built (step 9) |
| One step that changes several records, safe against two presses at once | 3 | built (step 9) |
| Reaction added or removed, message or channel deleted, member changed, bot started | 4 | built (step 9) |
| Right-click commands on a message or a member | 1 | built (step 9) |
| A short window that ends without a press (15 seconds) | 1 | built (step 6) |
| Mentions that notify only chosen members | 2 | built (step 9) |
| A draft that keeps wrong values and names what is missing | 3 | built (step 8) |

Time values will read what people type ("1.5h", "2 hours and 5 minutes") with the
bot's shared duration reader once it is on main, instead of a copy here.

### Trade-offs

- **Shared flows make checks harder.** Every input has to be filled by every
  trigger, or the editor says so. That is why inputs are declared and typed rather
  than inferred.
- **Reusing `PanelRenderer`** ties the designer to the web UI's renderer. A change
  there changes the designer too. I count that as a benefit, but the designer then
  needs the same serialized shape the adapter produces.
- **Panels as blocks** means a panel page is drawn by running blocks. A slow block
  (a wait) is refused there, because Discord expects a panel answer within 3
  seconds.
- **Size.** This round replaces the trigger tabs and the message sidebar, so it is
  big. I build it in the order below and push after each step, so you can stop me
  at any point.

### Build order

1. Flows with several triggers, inputs and the checks across triggers. This covers
   the engine, the validator and the canvas with pages.
2. The message designer, classic and modern, with button rows.
3. Panels as triggers and blocks, with the full panel options and lists through
   `listUtils`.
4. Settings per server, with role lists and permissions as a setting. Every module
   above waits for this one.
5. Arithmetic, repeat N times, and one line per record in a message. Without them
   no result or standings can be written.
6. Time: a value for now, stored times, waits per member, schedules that survive a
   restart, and short windows.
7. Editing, replying to and deleting a message sent before.
8. Buttons, menus and form choices made from a saved list, richer forms, and drafts
   that name what is missing.
9. The rest of the table: random draws and ties, safe multi-record changes, more
   triggers, right-click commands, chosen mentions.

### Round 6 progress

- Step 1, flows: built. The engine (`engine/flows.ts`), the checker, the runtime (button
  values in the custom id, names for `{input.x.name}`) and the editor (pages, flows side by
  side, several triggers per flow, inputs, "What it passes in" with fixes) are done, with
  12 new unit tests and editor tests.
- Step 2, the message designer: built. Classic messages with up to 10 full embeds and 5 rows
  of buttons or menus, and the modern layout (text, sections, galleries, separators, rows,
  boxes) sent with Discord's components flag. `engine/message.ts` reads both layouts and the
  old single-embed format; the checker counts Discord's limits. The editor gained a full
  screen designer edited from the preview. The existing `PanelRenderer.jsx` only draws
  Discord data read-only, so the designer draws its own editable view with the same shapes.
- Step 3, panels inside Build: built. Panel opened and Panel button pressed triggers, and the
  blocks Show panel page, Show a list, Show a notice, Close the panel and Open a panel. Each
  panel registers with `PanelManager`, so the panel system's permission checks, user list,
  Return and Close buttons and list view are the ones every module gets. The panel's settings
  are edited on its Panel opened trigger; the separate Panels tab is gone. Round 5 panels are
  upgraded on load.
- Step 4, settings per server: built. A plugin declares settings (text, several texts,
  number, on or off, colour, choice, role, roles, channel, channels) and each one registers
  a schema with the existing settings system through `registerSettingsSchema`, so its
  `<Plugin> Settings` panel and storage are the ones every module has. Values read as
  `{setting.x}`; role, channel and colour pickers offer settings. Triggers gained "who may
  use it" (a permission, roles from a setting, fixed roles), and a permission on a slash
  command sets its default member permissions. Still open: limiting who opens a panel by a
  role setting.
- Step 5, numbers and built text: built. Calculate (13 operations, decimals), Repeat (up to
  50 times, `{loop.number}`, nests) and Add to a text (one line per record or per time).
  The checker catches fixed values that are not numbers, a division by 0 and a repeat count
  out of range. The Dice roller template shows them together.
- Step 6, time: built. Planned time reached and Every N minutes triggers, Plan a run,
  Cancel planned runs, Work out a time and Wait between uses, a time field for saved
  lists, and one shared clock. Planned runs and waits are saved per server. The
  Reminders and daily reward template shows them.
- Step 7, earlier messages: built. Reply and Send message keep what they send as a message
  link; Change a message, Reply to a message, Remove buttons and Delete a message act on a
  kept message, the one a button is on, or a saved link, only inside the same server. The
  Poll with a closing time template shows them.
- Step 8, choices from saved lists, richer forms and drafts: built. Form fields of eight
  kinds, checks on typed answers, choices and buttons made from a saved list, Send the form
  back, and answers kept for a day behind a Fix my answers button. The Event sign-up
  template shows them.
- Step 9, first part, random draws and safe changes: built. Find in a list in random order,
  ties and places when going by a number, Add to a list only when no record matches, limits
  on Change a record, and Change every match, each checked and saved in one go. The Giveaway
  template shows them.
- Step 9, chosen mentions: built. Reply, Send message and Reply to a message can notify every
  member they mention, no one, or only the members and roles listed.
- Step 9, right-click commands: built. A command under Apps on a message or a member, with the
  member and the message as values, published with the slash commands. The Quote book template
  shows one.
- Step 9, server events: built. Reactions, deleted messages and channels, members leaving or
  changing, and the bot starting. The Star board and Server log templates show them.
- Step 9, panel access by a role setting: built. A panel can name a role setting, and the
  roles each server picks there may open it. Step 9 is done.

## The layers

| Layer | What it adds | Status |
| --- | --- | --- |
| 1. Quick | Commands, message and join triggers, replies, roles, saved values, conditions | Built |
| 2. Interactive | Buttons, dropdown menus, forms (modals) | Buttons built, menus and forms built in this round |
| 3. Records | Named lists of records (add, find, change, remove, count), a bounded "for each" | Built (text, number and user fields) |
| 4. Time | "At a time" and "every N minutes" triggers that survive a restart | Built (Round 6 step 6) |
| 5. Panels | Multi-page panels with list pages and pagination, shown in the admin panel and web UI | A first version is built; it is being rebuilt as triggers and blocks (Round 6 plan) |
| 6. Settings | Per-server settings declared like `settingsSchema.json`, read as `{setting.x}` | Built (Round 6 step 4) |

A giveaway-sized plugin needs layers 2 to 5: a form to create one, records to hold
entries, a timer to end it, a panel to manage running ones. A response-manager-sized
plugin needs 2, 3, 5 and 6. Neither needs arbitrary code.

## Layer 2: menus and forms (built in this round)

**Dropdown menu.** Any message block (Reply, Send message) can carry one dropdown
menu next to its buttons. The menu has a name, a placeholder, up to 25 choices
(label, value, optional description) and how many choices can be picked. Picking
fires the plugin's "Menu choice picked" trigger with the same name, with
`{menu.value}`, `{menu.values}` and `{menu.label}` to insert. The custom id is
`plgm_<plugin>_<menu>`, registered once through `registerDropdownHandler` with no
timeout, the same as plugin buttons.

**Form.** A form is defined once, as a "Form submitted" trigger: a name, a title
and up to 5 fields (short or paragraph text, required or not, placeholder, length
limits). The trigger's blocks run when someone sends the form, with each answer as
`{form.<field>}`. Any command, button or menu trigger opens it with the "Open a
form" block. The custom id is `plgf_<plugin>_<form>`, registered once through
`registerModalHandler`.

Limits that come from Discord, which the validator explains in plain words:

- A form must be the first answer to a command, button or menu: Discord refuses it
  after a reply or a wait. Opening one from a message or member join trigger is an
  error, and opening one after a Reply or Wait in the same list is a warning; at run
  time the block fails with a clear note in the run log.
- A form has at most 5 text fields, and a form cannot open another form.
- A message has at most one menu here, in its own row under the buttons.
- DMs never carry buttons or menus, as before.

## Layer 3: records (built)

Built as described below, with text, number, user and time fields; channel and role
fields are still to come. In the editor the
collections are called saved lists.


A plugin declares **collections**, each a named list of records with typed fields
(text, number, user, channel, role, time), scoped per server like variables are.
Blocks: Add record, Find records (by field, with a limit), Change record, Remove
record, Count records, and "For each found record" with the existing step limit
(200 per run) as the hard ceiling. Found records insert as `{record.<field>}`.

Storage goes through the same dataManager calls `store.ts` uses today, one key per
collection, so the database backends, backups and the "data unavailable" handling
apply unchanged. Limits: a cap on records per collection (proposed 1,000 per server)
and on record size, so one plugin cannot fill the database.

## Layer 4: time (built)

Two triggers: "At a time" (a time stored in a record or set by a block, such as a
giveaway's end) and "Every N minutes" (at least 5). Pending runs are stored with
dataManager so a restart does not lose them, and are checked on a single shared
timer, not one timer per plugin. Runs started by time have no interaction to answer,
like member joins, so Reply is flagged and Send message is offered instead.

## Layer 5: panels

A plugin declares **panels**, each with **pages**. A page is a message layout
(text, embed fields, buttons, menus) plus one of:

- **Static page**: content and buttons. A button can go to another page, go back
  (the panel's navigation stack), or run a button trigger.
- **List page**: bound to a collection. Rendering uses `buildListView` from
  `listUtils` with the plugin's item templates for the detailed and compact views,
  so pagination, view switching and the Edit dropdown behave like module panels.
  Choosing an item opens a detail page with that record in `{record.<field>}`.

The runtime registers one `PanelOptions` per plugin panel through
`PanelManager.registerPanel`, with `callback`, `handleButton`, `handleDropdown` and
`handleModal` implemented by the interpreter. That gives plugin panels the admin
panel listing, `registerAsCommand`, `requiredPermissions`, the web UI adapter and
persistent panels for free.

The care this needs, and the limits we accept:

- **Ids.** Panel custom ids have a 100 character limit and the panel system adds
  its own prefix. Plugin, page and button names are capped so every id fits, and the
  validator checks the longest one.
- **State.** Panel state lives in the navigation stack and custom ids, not in
  memory, so a restart or a hot reload does not break an open panel. That limits a
  page to the state that fits in ids: the page, the list page number and one record
  id.
- **Permissions.** A panel declares who can open it (any member, a role, or
  Manage Server); there is no per-button permission in the first version.
- **Components V2.** Pages are built with the same `createV2Response` helpers as
  the example panel, so they follow V2's limits (40 components per message).
- **No unbounded rendering.** A page renders at most one list, with the page sizes
  `listUtils` already uses.

What the first version builds, and what it leaves for later:

- Pages, buttons that open a page or go back, one list page per panel with filters, an
  order and an item line, an open page for one record, and a Remove button there that
  asks for a yes. Buttons that run a button trigger, embed fields and menus on a page,
  and modals are not built yet.
- Who can open it: Manage Server only for now, no role or member choice.
- Ids are short (`plg-<plugin>-<panel>` and `b<page>_<button>_<record>_<listPage>`),
  so they fit with room to spare; the state is the page, list page, view and record.
- Other processes pick up panel changes within about 60 seconds; the process that
  saves a plugin registers its panels at once.

## Layer 6: settings

A plugin declares settings in the same shape as `settingsSchema.json` (sections,
typed settings, defaults, validation). Today settings are discovered from files in
module folders, so plugins need a small registration call in the Settings system
(`registerSettingsSchema(moduleName, schema)` beside `findSettingsSchemas`, now built),
which is one of the few changes outside the plugin folder. Values insert as `{setting.<name>}` and
are edited in the existing settings panel and web UI, per server.

## What stays out on purpose

- **Arbitrary code or expressions.** No script block. Conditions, math on saved
  values and templates cover the common cases; anything beyond that is the point
  where "Turn into a module" is the better tool.
- **Outbound web requests.** Not in the first versions. If added later: an allow
  list of hosts set by the bot owner, GET only, a timeout and a size cap.
- **Unbounded loops.** "For each" walks found records only, inside the step limit.
- **Private modules.** Templates and examples come only from public modules. A
  "From a module" template list can later be filled by each module's own
  `pluginTemplates.json`, so private modules can offer templates without their code
  entering public repos.

## Shared files this plan touches

Everything above lives in `src/bot/modules/plugin-runtime/` and the Plugin Studio
frontend, except:

- this round: none beyond the ones PLUGIN_STUDIO.md lists for intents;
- Layer 5: nothing (PanelManager already has `registerPanel` and `unregisterPanel`);
- Layer 6: one registration function in `internalSetup/utils/settings/`.

## Order I suggest

1. Layer 2 and Layer 3 (both done), because records unlock most real plugins.
2. Layer 5 list pages on top of records, since that is where the shared Panel
   system pays off.
3. Layer 4 timers, then Layer 6 settings.
4. "Turn into a module" once the block set settles, so the export does not churn.
