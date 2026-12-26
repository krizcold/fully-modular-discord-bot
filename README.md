# Fully Modular Discord Bot

> **WORK IN PROGRESS** -- This project is under active development and is NOT ready for production use. APIs, configuration, file structure, and behavior may change without notice. Future updates will likely introduce breaking changes.

**Kriz_cold's Fully modular Discord bot framework built with TypeScript and Discord.js v14**

## Overview

A Discord bot framework designed with modularity at its core. Features are organized as self-contained modules that can be independently developed, distributed, and managed. The framework includes the `smdb` console for running the bot from the machine it runs on, a member page where server admins sign in with Discord, multi-server support with per-guild configuration, and an integrated update system for cloud deployments.

### Key Features

- 🧩 **Modular Architecture** - Self-contained modules with manifest-based configuration
- 🌐 **Console control** - `smdb` inside the bot's container, over a local socket that no network reaches
- 🔄 **Automatic Updates** - Integrated update system with multiple update strategies
- 🏢 **Multi-Server Support** - Per-guild configuration with fallback to global defaults
- 🔒 **Security First** - Permission-based access control and guild-restricted admin panels
- 📦 **Production Ready** - Docker deployment with persistent data management
- 🗄️ **Pluggable Data Backend** - JSON files by default, or PostgreSQL for large bots, with a migration that moves the data either way (see [DATABASE.md](DATABASE.md))

---

## Quick Start

### Prerequisites

- Discord Bot Token ([Get one here](#registering-the-bot-account))
- Docker and Docker Compose (for containerized deployment)
- Node.js 24+ (for local development)

### Docker Deployment (Recommended)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/krizcold/fully-modular-discord-bot.git
   cd fully-modular-discord-bot
   ```

2. **Write the settings, start the bot and check it:** follow
   [First start](#first-start) below. The bot's settings are env values in
   `./data/.env`; the bot has no settings page in the browser.

3. **To host it on a public Linux server**, run `sudo ./setup.sh` instead: it
   deploys `docker-compose.remote.yml` with HTTPS and an Authelia login in front
   of the bot's address (see [The bot's address and the console](#the-bots-address-and-the-console)).

Note: the committed `docker-compose.yml` is the manager-processed compose used
by Bot Manager / Yundera (CasaOS) deployments. It depends on manager-injected
variables and networks and cannot be started with plain `docker compose up`;
use `docker-compose.standalone.yml` for self-hosting.

### Local Development

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Create `.env` file** with your credentials

3. **Run in development mode:**
   ```bash
   npm run dev
   ```

---

## Running the bot without the bot manager

A bot started from `docker-compose.standalone.yml` or `docker-compose.remote.yml`
has no manager and no settings page. Its settings are text files on the machine
it runs on, and `smdb` (see [The bot's address and the console](#the-bots-address-and-the-console))
reads and changes them while it runs. The commands below use the standalone
compose file; for the remote one, use `-f docker-compose.remote.yml`.
`<container>` is the bot's container name, as
`docker compose -f docker-compose.standalone.yml ps` shows it.

### Where each setting lives

- Env values: `/data/.env` in the container, which is `./data/.env` on the host
  with both compose files. On Yundera they are the app's environment variables
  in its CasaOS settings. A value set in the compose file's `environment:` wins
  over `/data/.env`.
- The root config: `/data/dist/bot/config.json`.
- A module's config and data: `/data/global/<module>/`.
- A server's overrides: `/data/<server id>/<module>/`, and
  `/data/<server id>/_guildConfig/config.json` for the root config.
- On a Postgres bot (`DATA_BACKEND=postgres`) the config files and the module
  data are in the database. Change them with `smdb` (below), not on disk.

### First start

```bash
mkdir -p data
cat > data/.env <<'EOF'
DISCORD_TOKEN=<the bot token>
CLIENT_ID=<the application id>
GUILD_ID=<your test server's id>
DEVS=<your Discord user id>
EOF
sudo chown -R 1000:1000 data      # Linux: the container user is uid 1000
docker compose -f docker-compose.standalone.yml up -d --build
./smdb.sh <container> status
```

[Registering the Bot Account](#registering-the-bot-account) says where each id
comes from. A bot started without the three Discord values waits in standby;
add them to `./data/.env` and restart the container.

### The env values

Each change takes effect when the container restarts
(`docker compose -f docker-compose.standalone.yml restart`).

| Name | What it does | Example |
|------|--------------|---------|
| `DISCORD_TOKEN`, `CLIENT_ID`, `GUILD_ID` | The bot's token, its application id and the test server where `testOnly` commands register | |
| `DEVS` | Discord user ids, separated by commas, who may use dev-only commands and the System panels. Only this env value counts; each machine of a bot reads its own | `123456789012345678,234567890123456789` |
| `MAIN_GUILD_ID` | The server whose members see the main-guild-only panels; `GUILD_ID` when unset | `987654321098765432` |
| `DATA_BACKEND` | `file` (the default) or `postgres`. To move a bot's data from one to the other, use `smdb data migrate` ([DATABASE.md](DATABASE.md)) | `postgres` |
| `DATA_BACKEND_URL` | The Postgres connection string | `postgres://smdb:secret@db:5432/smdb` |
| `NODE_NAME` | This machine's name in the logs and in `smdb fleet state` | `node-a` |
| `FLEET_SHARD_COUNT` | The shard count; Discord's recommendation when unset | `4` |
| `FLEET_SHARD_CAPACITY` | On a database bot, how many shards this machine takes before another machine does (default 1) | `2` |
| `FLEET_TAKEOVER_SECONDS` | Seconds before another machine takes over this machine's shards, 15 to 3600 (default 30) | `60` |
| `FLEET_SHARD_RETURN` | `false` stops this machine from giving shards back to their home machine (default `true`) | `false` |
| `FLEET_RESHARD_OVERLAP` | `false` stops a reshard from running beside the running shards (default `true`) | `false` |
| `ENABLE_GUILD_WEBUI` | `true` turns the member page at `/guild` on | `true` |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | The member page's Discord OAuth application | |
| `OAUTH_CALLBACK_URL` | The member page's redirect URI, as set in Discord | `https://bot.example.com/auth/discord/callback` |
| Payment provider keys | The keys each provider names (`STRIPE_*`, `LEMONSQUEEZY_*`, `PAYPAL_*`, `PATREON_*`); on a Postgres bot the built-in providers keep theirs in the database (below) | |

The bot writes `SESSION_SECRET` into `/data/.env` itself on its first start.

### Changing a config file as text

On a JSON bot, stop the bot, edit the file, start it again:

```bash
docker compose -f docker-compose.standalone.yml stop
# edit ./data/dist/bot/config.json, or a file under ./data/global/<module>/
docker compose -f docker-compose.standalone.yml start
```

On a Postgres bot, or on a running JSON bot, read the file with `smdb`, then
send the whole file back:

```bash
./smdb.sh <container> config list                       # the file ids
./smdb.sh <container> config get --file <file id>        # add --guild <server id> for a server's copy
./smdb.sh <container> config update --stdin < change.json
```

`change.json` holds `{"file": "<file id>", "config": { ...every key of the file... }, "version": <the version config get printed>}`,
plus `"guildId": "<server id>"` for a server's copy. With `version`, the update
saves nothing when the file changed after the `config get`.

### Keys and repositories

On a JSON bot these are files, edited with the bot stopped:
`/data/global/appstore/repos.json`, `/data/global/appstore/credentials/<module>.json`
and the provider keys in `/data/.env`. On either backend, `smdb` changes them
while the bot runs; each body is read from a file, so no key shows in the
process list:

```bash
./smdb.sh <container> appstore repos
./smdb.sh <container> appstore repo-add --stdin < repo.json       # {"name":"...","url":"https://github.com/<owner>/<repo>","branch":"main","githubToken":"<optional>"}
./smdb.sh <container> appstore credentials
./smdb.sh <container> appstore credentials-set <module> --stdin < keys.json   # {"credentials":{"KEY":"value","OLD_KEY":null}}
./smdb.sh <container> api PUT /api/appstore/premium/providers/<provider id>/credentials --stdin < provider.json   # {"values":{"KEY":"value"},"clear":["OLD_KEY"]}
```

### The bot's own backups

A JSON bot keeps backups of its data:

```bash
./smdb.sh <container> backups list
./smdb.sh <container> backups restore <name>
./smdb.sh <container> backups export <name> > <name>.tar.gz      # a copy off the machine
```

On a Postgres bot these verbs refuse; back up its database with the database
server's own tools (`pg_dump`).

### Day to day

`./smdb.sh <container> --help` lists every command: status, logs
(`logs --follow`), updates (`update check`, `update trigger`), and modules
(`appstore installed`, `appstore install <name> --repo <id> --wait`). The devs
in `DEVS` use the System panels in Discord.

### Yundera without the bot manager

Env values are the app's environment variables in its CasaOS settings; the
files are in the app's data folder (`AppData/fullymodulardiscordbot/data` under
the data root). Whether CasaOS opens a terminal inside the app's container,
where `node /app/dist/cli/smdb.js <command>` runs `smdb`, is not confirmed. A
JSON bot needs no `smdb` for any setting: every setting is an env value or a
file. A Postgres bot needs `smdb` for its config files and keys.

---

## Module System

### What are Modules?

Modules are self-contained feature packages that include:
- Commands (slash commands, context menus)
- Event handlers
- UI panels
- Configuration
- Documentation

Each module has a `module.json` manifest that defines its metadata, dependencies, and exports.

### Module Structure

```
src/bot/modules/{module-name}/   # one level deep; the name is lowercase kebab-case
├── module.json           # Module manifest (required)
├── README.md            # Module documentation
├── commands/            # Slash and context commands
│   ├── commandName.ts
│   └── ...
├── events/              # Discord event handlers
│   ├── ready/
│   │   └── handler.ts
│   └── messageCreate/
│       └── handler.ts
├── panels/              # UI panels (optional)
│   └── panelName.ts
├── handlers/            # Business logic (optional)
│   └── ...
├── types/               # TypeScript types (optional)
│   └── index.ts
└── utils/               # Module utilities (optional)
    └── helpers.ts
```

### Example Module Manifest

```json
{
  "name": "example-module",
  "version": "1.0.0",
  "displayName": "Example Module",
  "description": "A simple example module",
  "author": "your_name",
  "category": "misc",
  "requiredIntents": ["Guilds"],
  "requiredPermissions": [],
  "dependencies": {
    "required": {},
    "optional": {}
  },
  "config": {},
  "enabled": true,
  "exports": {}
}
```

### Creating a New Module

1. **Create module directory:**
   ```bash
   mkdir -p src/bot/modules/my-module
   ```

2. **Create `module.json`:**
   ```json
   {
     "name": "my-module",
     "version": "1.0.0",
     "displayName": "My Module",
     "description": "Description of my module",
     "author": "your_name",
     "category": "misc",
     "requiredIntents": ["Guilds"],
     "requiredPermissions": [],
     "dependencies": {
       "required": {},
       "optional": {}
     },
     "config": {},
     "enabled": true,
     "exports": {}
   }
   ```

3. **Create a command:**
   ```typescript
   // src/bot/modules/my-module/commands/hello.ts
   import { Client, CommandInteraction } from 'discord.js';
   import { CommandOptions } from '@bot/types/commandTypes';

   const helloCommand: CommandOptions = {
     name: 'hello',
     description: 'Say hello!',

     callback: async (client: Client, interaction: CommandInteraction) => {
       await interaction.reply('Hello from my module!');
     }
   };

   export = helloCommand;
   ```

4. **Restart the bot** - The module will be automatically discovered and loaded

### Module Categories

`category` is a manifest field only; it does not set the folder.

- **fun** - Entertainment and game features
- **misc** - Utility and general-purpose commands
- **moderation** - Server management and admin tools
- **system** - Core framework features

---

## The bot's address and the console

The bot's network port (8080 in the container) serves the member page at
`/guild` with its Discord sign-in and its files, the payment webhooks, and the
bot manager's token-checked hooks. It serves no owner page: opening the address
shows one line saying the bot has no page there.

Everything else the bot can do is reached through `smdb`, the console inside the
bot's container. It speaks to the bot over a Unix socket in the container
(`/app/run/smdb.sock`, or the path in `SMDB_SOCKET`), which no network reaches.
From the host:

```bash
./smdb.sh <container> --help      # the commands
./smdb.sh <container> status
```

`smdb.ps1` does the same on Windows. The bot manager's Bot settings screen runs
`smdb` the same way. The bot's devs (env `DEVS`) use the System panels in
Discord for updates, the config editors and the data browsers. When the bot
manager gives the bot a devs' site (`DEV_SITE_URL`), a second port (8081 in the
container, never published on the host) also serves them part of what `smdb`
reaches, behind the manager's gate and a Discord sign-in. `/webui stop` in
Discord stops the network listener and closes the devs' site; `smdb` keeps
working.

**Docker Deployment (standalone, local):** the port is published on
`127.0.0.1:8080`, so only this machine reaches the member page.

**Docker Deployment (standalone, public Linux server):**
```bash
sudo ./setup.sh
```
Puts the bot's address on the public internet behind Caddy (automatic HTTPS) +
Authelia (login + optional MFA, default on) from `docker-compose.remote.yml` -
the same stack the Bot Manager's remote install uses. The script asks for a
domain (or derives sslip.io hosts from your server IP), sets the admin
password, and prints a TOTP QR code for your authenticator app. The member
page stays public with its own Discord OAuth login: `/guild`, `/auth`, and its
files under `/assets/`.
Re-run it any time to reconfigure (`--reset-password`, `--reset-mfa`).

**Bot Manager / Yundera deployments:** the bot manager's Bot settings screen
and env editor change the bot's settings. The bot's address sits behind the
AppShield gateway URL that the manager provides; on Yundera the gateway serves
its own login form (user `admin`, your platform default app password). On a
Linux server managed by the Bot Manager, the manager's bundled Caddy and
Authelia provide SSO (with optional MFA) in front of the bot.

### Guild Web-UI (OAuth-Based Multi-Guild Access)

**Optional Feature:** Enable Discord OAuth to allow guild administrators to manage their guilds via `/guild` interface.

#### What is Guild Web-UI?

Guild Web-UI provides a separate interface at `/guild` where Discord server administrators can:
- Login with Discord OAuth (member-facing login, separate from the admin gateway)
- Select which guild to manage
- Access guild-specific panels (config editor, data browser, module panels)
- Manage only guilds where they have Administrator permission AND bot is present

**When to use:**
- ✅ Multi-guild bots where each guild admin should manage their own settings
- ✅ Community bots where you want to empower guild admins
- ❌ Single-guild bots (the Discord panels are enough)
- ❌ Owner-only management (no need for OAuth overhead)

#### Setup Instructions

**1. Create Discord OAuth Application:**
```bash
# Go to: https://discord.com/developers/applications
# Create a NEW application (separate from your bot application!)
# Name it something like "My Bot - Guild Manager"
```

**2. Configure OAuth2 Settings:**
- Go to OAuth2 section
- Add redirect URI: `http://your-domain:8080/auth/discord/callback`
  - For local testing: `http://localhost:8080/auth/discord/callback`
  - For production: `https://your-domain/auth/discord/callback`
- Select scopes: `identify`, `guilds`, `guilds.members.read`
- Save changes

**3. Set the env values:**

In the bot manager's env editor, or in `/data/.env` on a bot without a manager
(see [The env values](#the-env-values)):

```env
ENABLE_GUILD_WEBUI=true
DISCORD_CLIENT_ID=<the OAuth application's id, from its General Information page>
DISCORD_CLIENT_SECRET=<from "Reset Secret" on its OAuth2 page>
OAUTH_CALLBACK_URL=https://your-domain/auth/discord/callback
```

`OAUTH_CALLBACK_URL` is the same address you added to the Discord redirect
URIs. The bot writes `SESSION_SECRET` into `/data/.env` itself. Restart the
container so the values take effect.

**4. Test OAuth Login:**
```bash
# Access guild interface:
http://localhost:8080/guild

# You'll be redirected to Discord for OAuth login
# After login, select a guild to manage
```

#### OAuth Configuration Options

| Env value | Required | Description | Example |
|-----------|----------|-------------|---------|
| `ENABLE_GUILD_WEBUI` | Yes | `true` turns the member page on | `true` or `false` |
| `DISCORD_CLIENT_ID` | Yes* | OAuth application ID (not the bot's `CLIENT_ID`) | `987654321098765432` |
| `DISCORD_CLIENT_SECRET` | Yes* | OAuth application secret | `AbCdEf123456_XXX` |
| `OAUTH_CALLBACK_URL` | Yes* | The redirect URI set in Discord | `http://localhost:8080/auth/discord/callback` |
| `SESSION_SECRET` | No | Encrypts the member page's sessions; the bot writes one when it is unset | |

*Required only when `ENABLE_GUILD_WEBUI` is `true`

#### Security Considerations

⚠️ **OAuth Client Secret:**
- Never commit to git or share publicly
- Keep it secure like your bot token
- Regenerate if compromised

⚠️ **Session Secret:**
- The bot generates a random one on first start when none is set
- Changing it logs out all guild admin users
- Keep it secure - used for encrypting sessions

#### Permission Validation

Guild Web-UI validates user permissions:
- User must have **Administrator** permission OR be guild owner
- Bot must be present in the guild
- System panels (Update Manager, Global Config) remain owner-only

#### Troubleshooting

**"Authentication required" error:**
- Ensure `ENABLE_GUILD_WEBUI=true` is set (the bot manager's env editor, or `/data/.env`) and the container was restarted since
- Verify OAuth Client ID and Secret are correct
- Check OAuth Callback URL matches Discord settings exactly

**"No guilds available" after login:**
- User must be Administrator in at least one guild where bot is present
- Check bot is invited to user's guilds
- Verify user has Administrator permission in Discord

---

## Multi-Server Support

The bot supports multiple Discord servers simultaneously with per-guild configuration.

### Guild ID Configuration

**`.env` file:**
```env
GUILD_ID=123456789012345678        # Test/development server
MAIN_GUILD_ID=987654321098765432   # Production/main server (optional)
```

- **GUILD_ID** - Test server where `testOnly: true` commands are registered, at start or when the bot joins that server
- **MAIN_GUILD_ID** - Production server for the restricted admin panels (defaults to GUILD_ID)

### Per-Guild Configuration

**Main Config** (`/data/dist/bot/config.json`):
```json
{
  "testMode": false,
  "adminPanel.itemsPerPage": 10
}
```

**Guild Override** (`/data/{guildId}/_guildConfig/config.json`; in PostgreSQL mode, the database):
```json
{
  "adminPanel.itemsPerPage": 25
}
```

Guild configs only need to include values that differ from the main config. All other settings automatically inherit from the main config.

### Main-Guild-Only Panels

Some admin panels are restricted to the main guild for security:

- **🔄 Bot Update Manager** - System updates and deployments
- **📊 System Information** - System-wide statistics and diagnostics

In Discord these panels open only in the `MAIN_GUILD_ID` server.

---

## Update System

**Note:** The managed update system works with Bot Manager deployments. Self-hosted instances use the local git-based updater.

### Update Actions

Access via `/system-panel` command → Bot Update Manager

#### ⬆️ Update System
- Updates the base code (core framework, internal events and commands), then rebuilds and restarts the container
- Preserves all modules and custom modules
- Self-hosted instances apply it by hand instead (pull the new code or image, then rebuild or recreate the container)

#### 📦 Update Modules
- Updates App Store modules to their latest versions and hot-reloads them, with no restart
- Custom modules (`modulesDev/`) are never affected

#### 🔄 Update Everything
- Runs the system update first, then the modules sync on boot
- Only available when both have updates

### Data Preservation

**All update actions preserve:**
- `/data/{guildId}/` - Guild-specific data, including the per-guild config at `/data/{guildId}/_guildConfig/config.json`
- `/data/global/` - Global data

---

## Development

### Project Structure

```
/data/
├── src/
│   ├── index.ts              # Main entry point
│   ├── bot/                  # Discord bot code
│   │   ├── index.ts         # Bot entry point
│   │   ├── modules/         # Feature modules
│   │   │   ├── fun/
│   │   │   ├── misc/
│   │   │   └── moderation/
│   │   ├── internalSetup/   # Core framework
│   │   │   ├── events/      # Core event handlers
│   │   │   ├── panels/      # System panels
│   │   │   └── utils/       # Framework utilities
│   │   │       ├── moduleLoader.ts
│   │   │       ├── moduleRegistry.ts
│   │   │       ├── dataManager.ts
│   │   │       └── configManager.ts
│   │   └── types/           # TypeScript types
│   ├── webui/               # The web process: member page, webhooks, smdb socket
│   │   ├── index.ts
│   │   ├── server.ts
│   │   ├── botManager.ts    # Bot process manager
│   │   ├── routes/          # API routes
│   │   └── public/          # Frontend files
│   └── utils/               # Shared utilities
└── tsconfig.json
```

### NPM Scripts

**Development:**
```bash
npm run dev              # Run with ts-node and auto-restart
npm run dev:bot          # Run bot only (for Web-UI development)
```

**Building:**
```bash
npm run build            # Compile for development (from src/)
npm run build-prod       # Compile for production (tsc only, used by container build)
npm run build:webui      # Build the web panel's scripts into webui-built/ (run again after editing a frontend file)
```

**Production:**
```bash
npm run start            # Run compiled JavaScript
npm run start:watch      # Build and watch with nodemon
```

**Utilities:**
```bash
npm run exportContext    # Export codebase context for AI/review
```

### Path Aliases

TypeScript path aliases for clean imports:

```typescript
import { CommandOptions } from '@bot/types/commandTypes';
import { getModuleRegistry } from '@internal/utils/moduleRegistry';
import { loadModuleData } from '@internal/utils/dataManager';
```

Available aliases:
- `@bot/*` - Bot code (`src/bot/*`)
- `@internal/*` - Internal setup (`src/bot/internalSetup/*`)
- `@modules/*` - Module directory (`src/bot/modules/*`)
- `@webui/*` - Web-UI code (`src/webui/*`)
- `@bot/types` - Type definitions

### Data Management

All module data should use the `dataManager` abstraction:

```typescript
import {
  loadModuleData, saveModuleData, updateModuleData,
  loadGlobalModuleData, saveGlobalModuleData, updateGlobalModuleData,
} from '@internal/utils/dataManager';

// Guild-specific data (isolated per server)
const data = loadModuleData('mydata.json', guildId, 'my-module', {});
saveModuleData('mydata.json', guildId, 'my-module', data);

// Global data (shared across all servers)
const globalData = loadGlobalModuleData('settings.json', 'my-module', {});
saveGlobalModuleData('settings.json', 'my-module', globalData);

// Read, change and save in one step: no other write of the file by the bot lands in between
updateModuleData('counts.json', guildId, 'my-module', { n: 0 }, current => ({ n: current.n + 1 }));
updateGlobalModuleData('counts.json', 'my-module', { n: 0 }, current => ({ n: current.n + 1 }));
```

The function given to `updateModuleData` and `updateGlobalModuleData` gets a copy of the stored value and returns the
new one. If it saves other data, it is refused with a TypeError and the update writes nothing. An async function is
refused the same way, but whatever it does after its first await runs later, outside the update, so do every await
before the update. The web UI is a separate process: a global file it writes can still land between the read and the
save. Files written with `appendData` (`.jsonl`) are never updated whole.

**What the bot refuses to store:** on both backends a write is refused with a reason (`false`, or `'refused'` with
cause `'unstorable'`) when its value has no JSON form, when one document or appended line is over 4 MiB, when an
appended line holds U+0000 or an unpaired surrogate, and, for server data, when a part of its name is a Windows
device name, holds a control or reserved character, ends in `.`, a space or `.tmp`, or is over 200 bytes, when a
saved file ends in `.jsonl` or an appended one does not, and when the name would make a file and a folder of one name
or differ from a stored name only in letter case.

**Data Storage Paths:**
- Guild data: `/data/{guildId}/{moduleName}/filename.json`
- Global data: `/data/global/{moduleName}/filename.json`

**Saved, or only accepted:** the save and delete helpers return `true` once the bot accepts a write (queued to be
stored), not once it is stored. A reply from a command, button or modal handler waits until that interaction's writes
are stored, or is replaced with a short message saying a write was refused or is not confirmed stored. A module that
words these outcomes itself declares `"dataContract": 2` in its module.json and awaits `confirmSaved(guildId)` (or
`confirmSaved('global')`) before it says "saved"; a refused write still replaces its reply with the bot's own message.
The bot does not acknowledge such a module's command, button or modal interactions (only a module panel's button, menu
or form is acknowledged, by 2.5 s after it was sent if nothing has answered it), and one can reach its handler up to about
2 s after it was sent (held while the server's data loads), so the module defers (`deferReply` or
`deferUpdate`) before it awaits `confirmSaved`, or Discord shows "This interaction failed" after 3 s.
From a timer or event, take `saveMark()` before the writes and pass it as `{ since }`.

### Creating Commands

**Slash Command Example:**
```typescript
// src/bot/modules/my-module/commands/ping.ts
import { Client, CommandInteraction } from 'discord.js';
import { CommandOptions } from '@bot/types/commandTypes';

const pingCommand: CommandOptions = {
  name: 'ping',
  description: 'Check bot latency',
  testOnly: true,  // Only in test guild

  callback: async (client: Client, interaction: CommandInteraction) => {
    await interaction.reply(`Pong! ${client.ws.ping}ms`);
  }
};

export = pingCommand;
```

**Context Menu Example:**
```typescript
// src/bot/modules/my-module/commands/userInfo.ts
import { Client, UserContextMenuCommandInteraction, ApplicationCommandType } from 'discord.js';
import { CommandOptions } from '@bot/types/commandTypes';

const userInfoCommand: CommandOptions = {
  name: 'User Info',
  type: ApplicationCommandType.User,

  callback: async (client: Client, interaction: UserContextMenuCommandInteraction) => {
    const user = interaction.targetUser;
    await interaction.reply(`User: ${user.tag}\nID: ${user.id}`);
  }
};

export = userInfoCommand;
```

### Creating Event Handlers

Event handlers are organized by Discord event type:

```typescript
// src/bot/modules/my-module/events/messageCreate/logger.ts
import { Client, Message } from 'discord.js';

export default async (client: Client, message: Message) => {
  if (message.author.bot) return;
  console.log(`[${message.guild?.name}] ${message.author.tag}: ${message.content}`);
};
```

**Folder name = Event type:**
- `events/ready/` → Fires on `ready` event
- `events/messageCreate/` → Fires on `messageCreate` event
- `events/interactionCreate/` → Fires on `interactionCreate` event

**Multiple handlers:** All handlers in an event folder execute in alphabetical order.

**Utility files:** Files without `export default async function` are ignored (utilities/types).

---

## Registering the Bot Account

<details>
<summary><strong>Click to expand bot registration steps</strong></summary>

1. **Create Application:**
   - Go to https://discord.com/developers/applications
   - Click "New Application"
   - Give it a name and click "Create"

2. **Enable Intents:**
   - Go to "Bot" tab
   - Scroll to "Privileged Gateway Intents"
   - Enable: **Presence Intent**, **Server Members Intent**, **Message Content Intent**
   - Click "Save Changes"

3. **Get Credentials:**
   - **Token:** Bot tab → Click "Reset Token" → Copy immediately
   - **Client ID:** OAuth2 → General → Copy "APPLICATION ID"
   - **Guild ID:** Enable Developer Mode in Discord → Right-click server → Copy Server ID

4. **Invite Bot:**
   - OAuth2 → URL Generator
   - Select scopes: `bot`, `applications.commands`
   - Select permissions (or Administrator for testing)
   - Copy generated URL and open in browser
   - Select server and authorize

</details>

---

## Docker Configuration

Three compose files ship with the repository:

### docker-compose.standalone.yml (self-hosting, local)

A single service built from the local Dockerfile. The bot's network port
(the member page and the payment webhooks) is 8080 inside the container and is
published on `127.0.0.1:8080` (localhost only; change the mapping to
`8080:8080` to expose it on your LAN).

**Volume:**
```yaml
volumes:
  - ./data:/data  # Persistent data (saved credentials, appstore-modules, bot data)
```

**Environment variables (read from `.env`):**

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_TOKEN` | No | A value set here wins over `./data/.env`; leave it unset and keep it in `./data/.env`. |
| `CLIENT_ID` | No | The same. |
| `GUILD_ID` | No | The same. |

`/data/.env` is in the `./data` bind mount and survives container rebuilds.

### docker-compose.remote.yml (self-hosting, public Linux server)

The bot, Caddy (automatic Let's Encrypt TLS), and Authelia (login +
TOTP/WebAuthn MFA enforced via `forward_auth`). The bot's address is reachable only through Caddy after an
Authelia login, and there it shows the one-line notice; `/guild`, `/auth` and the member page's files under `/assets/`
bypass the gate (the member page carries the bot's own Discord OAuth). Deployed
and reconfigured by `sudo ./setup.sh`, which rebuilds the bot and restarts Authelia so its rules load; the compose
header documents the equivalent manual steps, updates included.

### docker-compose.yml (Bot Manager / Yundera)

The committed `docker-compose.yml` is the manager-processed compose used by
Bot Manager on Yundera (CasaOS). It includes the AppShield auth gateway,
the external `pcs` network, and `$VARIABLE` placeholders that
the manager substitutes at deploy time. It is not meant to be started by
hand.

---

## License

Licensed under the GNU General Public License v3.0 only (GPL-3.0-only). See the [LICENSE](LICENSE) file for the full text.

## Contributing

Contributions are welcome! Please:
1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Submit a pull request

## Support

- **Issues:** https://github.com/krizcold/fully-modular-discord-bot/issues
- **Discord.js Docs:** https://discord.js.org/
- **Discord Developer Portal:** https://discord.com/developers/applications
