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

## The layers

| Layer | What it adds | Status |
| --- | --- | --- |
| 1. Quick | Commands, message and join triggers, replies, roles, saved values, conditions | Built |
| 2. Interactive | Buttons, dropdown menus, forms (modals) | Buttons built, menus and forms built in this round |
| 3. Records | Named lists of records (add, find, change, remove, count), a bounded "for each" | Built (text, number and user fields) |
| 4. Time | "At a time" and "every N minutes" triggers that survive a restart | Designed |
| 5. Panels | Multi-page panels with list pages and pagination, shown in the admin panel and web UI | Built (static and list pages, an open page, remove with a confirm) |
| 6. Settings | Per-server settings declared like `settingsSchema.json`, read as `{setting.x}` | Designed |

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

Built as described below, with text, number and user fields; channel, role and time
fields wait for Layer 4, where a time field is first useful. In the editor the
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

## Layer 4: time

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
(`registerSchema(moduleName, schema)` beside `findSettingsSchemas`), which is one of
the few changes outside the plugin folder. Values insert as `{setting.<name>}` and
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
