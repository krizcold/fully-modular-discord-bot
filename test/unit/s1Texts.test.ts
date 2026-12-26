import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

// webui-rework S1 (Documentation/webui-rework/S1.md), lane 4: no text names a place of the owner page, which no
// listener serves (decision 17, test 19), and /webui says what stops and what keeps working (decision 9).

const SRC = path.join(__dirname, '..', '..', 'src');
const PUBLIC = path.join(SRC, 'webui', 'public');
const OWNER_PAGE_PLACES = [
  'Credentials tab', 'App Store tab', 'Config tab', 'Premium tab', 'Dev tab',
  'main Web-UI', 'Bot Manager Web-UI', 'web UI env editor',
  'Web-UI running for recovery', 'Use Web-UI to', 'credentials via Web-UI',
  'Dashboard tab', 'the Dashboard', 'Panels tab', 'Logs tab', 'Usage tab', 'Update tab', 'Dev Modules tab',
  'Discord Bot System Settings', 'Bot Control', 'Data backups', 'System Logs', 'Update Management', 'Browse Modules',
  'Subscription Migrations', 'Payment Methods', 'Dummy Provider Settings', 'Test purchase', 'the Generate button',
  "bot's web panel", 'in the web panel', 'web panel on', 'owner page',
];

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== PUBLIC) sources(full, out);
    } else if (/\.(ts|tsx|js|json)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('S1 test 19: the source names no place of the owner page', () => {
  it('finds none of the owner page tab names in src outside public/', () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(100);
    const hits: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const place of OWNER_PAGE_PLACES) {
          if (line.toLowerCase().includes(place.toLowerCase())) hits.push(`${path.relative(SRC, file)}:${i + 1}: ${place}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it('the guild gate names the setting and where it is set', async () => {
    vi.resetModules();
    vi.doMock('../../src/webui/auth/oauthConfig', async orig => ({ ...(await orig<any>()), isGuildWebUIEnabled: () => false }));
    const { requireGuildWebUIEnabled } = await import('../../src/webui/auth/oauthMiddleware');
    let body: any;
    const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
    try {
      requireGuildWebUIEnabled({} as any, res, () => undefined);
    } finally {
      vi.doUnmock('../../src/webui/auth/oauthConfig');
      vi.resetModules();
    }
    expect(body.error).toBe("The member page is off: ENABLE_GUILD_WEBUI is not true. Set it to true, and the Discord sign-in settings in the bot manager's Bot settings, or in /data/.env on a bot without a manager.");
  });
});

describe('S1 decision 9: /webui names what stops', () => {
  async function reply(action: 'start' | 'stop'): Promise<string> {
    // A path tsc does not follow: the command file's `export =` is outside this ESM project's type check.
    const file = path.join(SRC, 'bot', 'internalSetup', 'commands', 'webuiControl.ts');
    const command = (await import(/* @vite-ignore */ file)) as any;
    const send = vi.fn();
    const saved = process.send;
    process.send = send as any;
    let content = '';
    try {
      await (command.default ?? command).callback({} as any, {
        options: { getString: () => action },
        reply: async (opts: { content: string }) => { content = opts.content; },
      } as any);
    } finally {
      process.send = saved;
    }
    expect(send).toHaveBeenCalledWith({ type: action === 'stop' ? 'control:stop-webui' : 'control:start-webui' });
    return content;
  }

  it('stop says the member page, webhooks and hooks stop and smdb keeps working', async () => {
    expect(await reply('stop')).toBe("Stopping the bot's network listener: the member page, payment webhooks and the manager's hooks stop answering. If this bot has a devs' site, that closes too and everyone on it is cut off. smdb keeps working. Start it again with `/webui start`.");
  });

  it('start names the same listener', async () => {
    expect(await reply('start')).toBe("Starting the bot's network listener: the member page, payment webhooks and the manager's hooks answer again once it opens. If this bot has a devs' site, that opens again too.");
  });
});
