import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB161 W2: a module notice names the node that sent it, and the listener leaves its own node's module notices alone:
// the web UI of this machine hands each change to the bot itself, so a notice would only start a lone compile first.

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import { getNodeId } from '../../src/bot/internalSetup/fleet/nodeIdentity';
import { runSharedPass, startSharedPass } from '../../src/bot/internalSetup/utils/sharedMirror';
import { _setListenClientFactory, startSharedListener, stopSharedListener } from '../../src/bot/internalSetup/utils/sharedListener';
import { publishModule, unpublishModule } from '../../src/bot/internalSetup/utils/sharedModules';
import { configureRowFlush, NOTIFY_SQL } from '../../src/bot/internalSetup/utils/sharedStore';
import { dataPath } from '../../src/utils/dataRoot';
import { applyRig } from '../helpers/nb6ApplyRig';
import { listenRig } from '../helpers/nb6Listen';

const NODE_FILE = dataPath('global', 'fleet', 'node.json');
const M_FILES = { 'module.json': '{"name":"m","version":"1.0.0"}', 'index.js': 'exports.v = 1;\n' };

describe('the listener', () => {
  const rig = applyRig();
  beforeEach(() => rig.setup());
  afterEach(async () => {
    _setListenClientFactory(null);
    await rig.teardown();
  });

  async function heard(extra: object): Promise<ReturnType<typeof listenRig>> {
    const listen = listenRig();
    _setListenClientFactory(listen.factory as never);
    startSharedPass();
    await vi.waitFor(() => expect(listen.clients[0]?.queries).toContain('LISTEN smdb_guild_requests'));
    await runSharedPass();
    const sha = await rig.publish('m', M_FILES);
    listen.last().notify('smdb_shared', JSON.stringify({ k: 'module', module: 'm', sha, rev: 1, by: 'p-webui', ...extra }));
    return listen;
  }

  it('starts nothing for a notice of its own node; the next pass applies the row', async () => {
    await heard({ node: getNodeId() });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(rig.live('m')).toBeNull();
    await runSharedPass();
    expect(rig.live('m')).toEqual(M_FILES);
  });

  it.each([['of another node', { node: 'node-bravo' }], ['without a node', {}]])('applies the module of a notice %s at once', async (_what, extra) => {
    await heard(extra);
    await vi.waitFor(() => expect(rig.live('m')).toEqual(M_FILES));
  });
});

// In the cases above a pass that runs just then could apply the module as well.
describe('the listener without a pass', () => {
  afterEach(() => {
    stopSharedListener();
    _setListenClientFactory(null);
  });

  it('hands on the module notices of another node and those without a node, and not its own', async () => {
    const listen = listenRig();
    _setListenClientFactory(listen.factory as never);
    const heardOf: string[] = [];
    startSharedListener({ entry: () => 'postgres://u@127.0.0.1:5432/d', onDoc: () => undefined, onModule: m => { heardOf.push(m); }, onConnected: () => undefined, onGuildRequest: () => undefined });
    await vi.waitFor(() => expect(listen.clients[0]?.queries).toContain('LISTEN smdb_guild_requests'));
    for (const [module, extra] of [['own', { node: getNodeId() }], ['other', { node: 'node-bravo' }], ['old', {}]] as const) {
      listen.last().notify('smdb_shared', JSON.stringify({ k: 'module', module, sha: 's', rev: 1, by: 'p-webui', ...extra }));
    }
    expect(heardOf).toEqual(['other', 'old']);
  });
});

describe('the notices of a publish and an uninstall', () => {
  let sent: any[];
  let kept: string | null;
  beforeEach(() => {
    kept = fs.existsSync(NODE_FILE) ? fs.readFileSync(NODE_FILE, 'utf8') : null;
    fs.mkdirSync(path.dirname(NODE_FILE), { recursive: true });
    sent = [];
    configureRowFlush({ backend: () => ({
      async sharedTx(spec: any) {
        const run = (list: any[]): void => {
          for (const st of list) {
            if (st.text === NOTIFY_SQL) sent.push(JSON.parse(st.values[0]));
            const next = st.next?.({ rows: [{ rev: 7 }], rowCount: 1 });
            if (Array.isArray(next)) run(next);
          }
        };
        run(spec.statements(null));
        return { kind: 'committed', results: [] };
      },
    }) as any });
  });
  afterEach(() => {
    configureRowFlush({ backend: () => null });
    if (kept === null) fs.rmSync(NODE_FILE, { force: true });
    else fs.writeFileSync(NODE_FILE, kept);
  });
  const modules = () => sent.filter(n => n.k === 'module');

  async function both(): Promise<void> {
    const dir = dataPath('nb161-own-notice');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), '1');
    try {
      expect((await publishModule('m', dir, '{}', 'absent', { operation: 'install' })).kind).toBe('committed');
      expect((await unpublishModule('m', '{}', 'absent')).kind).toBe('committed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('name this machine\'s node', async () => {
    fs.writeFileSync(NODE_FILE, JSON.stringify({ nodeId: 'node-here' }));
    await both();
    expect(modules().map(n => [n.sha === 'absent', n.node])).toEqual([[false, 'node-here'], [true, 'node-here']]);
  });

  it('name none on a machine that never ran a bot, and make no node file', async () => {
    fs.rmSync(NODE_FILE, { force: true });
    await both();
    expect(modules()).toHaveLength(2);
    for (const n of modules()) expect(n).not.toHaveProperty('node');
    expect(fs.existsSync(NODE_FILE)).toBe(false);
  });
});
