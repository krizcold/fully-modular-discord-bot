import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeManager, NOT_FOUND, updateStatus, type Answer, type FakeManager } from '../helpers/fakeManager';

// NB100: the Update panels show the update's phase and the manager's own text, lock only the update buttons while an
// update runs, and are all drawn again at the follow's end, in every server and in the web UI.

const h = vi.hoisted(() => ({ stored: new Map<string, any>(), live: [] as any[], updated: [] as any[] }));

vi.mock('../../src/bot/internalSetup/utils/appStoreManager', () => ({
  getAppStoreManager: () => ({ getInstalledModules: () => [], updateAllModules: async () => ({ updated: h.updated, failed: [], checkErrors: [], skipped: [] }) }),
}));
vi.mock('../../src/bot/internalSetup/utils/panel/panelWebUIAdapter', async orig => ({
  ...(await orig<object>()),
  sendLiveUpdate: (data: any) => { h.live.push(data); },
}));
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelStorage', async orig => {
  const of = (guildId?: string) => h.stored.get(guildId || '') ?? null;
  return {
    ...(await orig<object>()),
    loadPersistentPanels: async (guildId?: string) => (of(guildId) ? { update_manager: of(guildId) } : {}),
    getPersistentPanel: async (_id: string, guildId?: string) => of(guildId),
    getAllPersistentPanels: async (_id: string, guildId?: string) => (of(guildId) ? [of(guildId)] : []),
    updatePersistentPanelState: async () => true,
    recordPersistentPanelResponse: async () => true,
    removePersistentPanel: async () => true,
  };
});

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const BUILDING = 'Building the new version. The bot stays online meanwhile.';
const NO_ANSWER = "Can't confirm how the update ended: the manager has not answered for 5 minutes.";
const UPDATES: Answer = { status: 200, body: { success: true, checked: true, hasUpdates: true, behindBy: 2 } };
const ACCEPTED: Answer = { status: 200, body: { success: true, updateId: 'u1' } };
const running = (phase: string) => updateStatus({ id: 'u1', phase, startedAt: at(5) });
const ended = (text: string, result = 'failed') => updateStatus(null, { id: 'u1', result, startedAt: at(5), text });

let manager: FakeManager;
let panel: (typeof import('../../src/bot/internalSetup/panels/updateManager'))['default'];
let recovery: typeof import('../../src/bot/internalSetup/utils/panel/persistentPanelRecovery');
const shown = new Map<string, any>();

const client: any = {
  guilds: { cache: new Map([['g1', {}], ['g2', {}]]) },
  channels: { fetch: async () => ({ isTextBased: () => true, messages: { edit: async (id: string, payload: any) => { shown.set(id, JSON.parse(JSON.stringify(payload))); } } }) },
};
const store = (messageId: string, guildId = '') => h.stored.set(guildId, { messageId, channelId: 'c', userId: 'u1', guildId: guildId || undefined, accessMethod: 'direct_command', state: 'a' });
const context = (guildId: string, messageId: string): any => ({
  client, interaction: { message: { id: messageId } }, panelId: 'update_manager', userId: 'u1', guildId, accessMethod: 'direct_command', navigationStack: [],
});
const web = (): any => ({ client, interaction: null, panelId: 'update_manager', userId: 'web', guildId: null, accessMethod: 'web_ui', navigationStack: [] });

function walk(node: any, visit: (n: any) => void): void {
  if (Array.isArray(node)) for (const n of node) walk(n, visit);
  else if (node && typeof node === 'object') {
    visit(node);
    for (const v of Object.values(node)) walk(v, visit);
  }
}
/** Discord counts the text of all text displays of one message together and refuses more than 4000 characters. */
function textLength(view: any): number {
  let total = 0;
  walk(view, n => { if (typeof n.content === 'string') total += n.content.length; });
  return total;
}
function textOf(view: any): string {
  const out: string[] = [];
  walk(view, n => { if (typeof n.content === 'string') out.push(n.content); });
  return out.join('\n');
}
/** The labels of the disabled buttons of a view. */
function disabled(view: any): string[] {
  const out: string[] = [];
  walk(view, n => { if (typeof n.custom_id === 'string' && n.disabled) out.push(n.custom_id.replace('panel_update_manager_btn_', '')); });
  return out;
}
const UPDATE_BUTTONS = ['update_system', 'update_modules', 'update_everything'];
/** With a system update only, the two module buttons are off whether or not an update runs. */
const IDLE = ['update_modules', 'update_everything'];

const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
const immediates = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
async function press(guildId: string, messageId: string, button: string): Promise<any> {
  const view = await panel.handleButton!(context(guildId, messageId), button);
  await immediates();
  return JSON.parse(JSON.stringify(view));
}

beforeEach(async () => {
  h.stored.clear();
  h.live.length = 0;
  h.updated = [];
  shown.clear();
  vi.resetModules();
  vi.stubEnv('BOT_ID', 'b1');
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', 't1');
  vi.stubEnv('BOT_MANAGER_INTERNAL_URL', 'http://manager.test:8080');
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  recovery = await import('../../src/bot/internalSetup/utils/panel/persistentPanelRecovery');
  panel = (await import('../../src/bot/internalSetup/panels/updateManager')).default;
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  manager = fakeManager({ updates: UPDATES, 'request-update': ACCEPTED, 'update-status': running('building') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('an update pressed in the panel', () => {
  beforeEach(async () => {
    store('m0');
    store('m1', 'g1');
    await press('g1', 'm1', 'check_updates');
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
  });

  const ends: Array<[string, Answer, string, number]> = [
    ['the outcome', ended("The update to 3f2b8c1 failed while it was built, so nothing was changed. src/index.ts(12,5): error TS2322: Type '*x*' is_not `y`"), "The update to 3f2b8c1 failed while it was built, so nothing was changed. src/index.ts(12,5): error TS2322: Type '*x*' is_not `y`", 5],
    ['five minutes without an answer', 'down', NO_ANSWER, 310],
    ['a manager that answers 404', NOT_FOUND, "Can't confirm how the update ended: this manager does not report how an update ends.", 5],
    ['an id the manager does not know', updateStatus(null, null), "Can't confirm how the update ended: the manager does not know this update.", 5],
  ];
  it.each(ends)('%s enables the update buttons of every stored panel and shows the text', async (_name, answer, text, wait) => {
    await press('g1', 'm1', 'update_system');
    await pass(5);
    store('m2', 'g2');
    for (const id of ['m0', 'm1']) {
      expect(textOf(shown.get(id)), id).toContain(BUILDING);
      expect(disabled(shown.get(id)), id).toEqual(UPDATE_BUTTONS);
    }
    manager.answers['update-status'] = answer;
    await pass(wait);
    await immediates();
    for (const id of ['m0', 'm1', 'm2']) {
      expect(textOf(shown.get(id)), id).toContain(`**Last Update:**\n\`\`\`\n${text}\n\`\`\``);
      expect(textOf(shown.get(id)), id).not.toContain(BUILDING);
      expect(disabled(shown.get(id)), id).toEqual(IDLE);
    }
  });

  it('Check Updates, Information and Close work while the update runs, in every view', async () => {
    const pressed = await press('g1', 'm1', 'update_system');
    expect(disabled(pressed)).toEqual(UPDATE_BUTTONS);
    await pass(5);
    expect(disabled(await press('g1', 'm1', 'check_updates'))).toEqual(UPDATE_BUTTONS);
    expect(textOf(shown.get('m1'))).toContain('Update available (2 commits behind)');
    expect(textOf(await press('g1', 'm1', 'information'))).toContain('Update Types');
  });

  it('a refusal shows its reason within seconds, makes no new check, and unlocks', async () => {
    manager.answers['request-update'] = { status: 409, body: { success: false, error: 'The bot is busy (restart)' } };
    const checks = () => manager.requests.filter(r => r === 'GET updates').length;
    const before = checks();
    await press('g1', 'm1', 'update_system');
    await pass(3);
    await immediates();
    expect(textOf(shown.get('m1'))).toContain('The update did not start: The bot is busy (restart)');
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
    expect(checks()).toBe(before);
    await press('g1', 'm1', 'check_updates');
    expect(textOf(shown.get('m1'))).not.toContain('did not start');
  });

  it('long texts of the manager are cut, so the panel fits a Discord message and unlocks', async () => {
    const long = (start: string) => start + 'x'.repeat(5000 - start.length);
    await press('g1', 'm1', 'update_system');
    await pass(5);
    expect(disabled(shown.get('m1'))).toEqual(UPDATE_BUTTONS);
    manager.answers['update-status'] = ended(long('The update to 3f2b8c1 failed while it was built. '));
    await pass(5);
    await immediates();
    for (const id of ['m0', 'm1']) {
      expect(textOf(shown.get(id)), id).toContain('**Last Update:**\n```\nThe update to 3f2b8c1 failed while it was built. xxx');
      expect(textOf(shown.get(id)), id).toContain('xxx...\n```');
      expect(textLength(shown.get(id)), id).toBeLessThanOrEqual(4000);
      expect(disabled(shown.get(id)), id).toEqual(IDLE);
    }

    manager.answers['request-update'] = { status: 409, body: { success: false, error: long('The bot is busy (restart) ') } };
    await press('g1', 'm1', 'update_system');
    await pass(3);
    await immediates();
    expect(textOf(shown.get('m1'))).toContain('The update did not start: The bot is busy (restart) xxx');
    expect(textOf(shown.get('m1'))).toContain('Update available (2 commits behind)');
    expect(textLength(shown.get('m1'))).toBeLessThanOrEqual(4000);
    expect(disabled(shown.get('m1'))).toEqual(IDLE);

    manager.answers.updates = { status: 200, body: { success: true, checked: false, message: long('The source could not be fetched ') } };
    await press('g1', 'm1', 'check_updates');
    expect(textOf(shown.get('m1'))).toContain('Could not check: The source could not be fetched xxx');
    expect(textLength(shown.get('m1'))).toBeLessThanOrEqual(4000);
  });

  it('a long answer of the module step, a long refusal and a long last update fit one message together', async () => {
    manager.answers['update-status'] = ended('U'.repeat(5000));
    await press('g1', 'm1', 'update_system');
    await pass(5);
    await immediates();
    h.updated = [{ moduleName: 'poll', oldVersion: '1', newVersion: '2', listUnconfirmed: 'M'.repeat(5000) }];
    manager.answers['request-update'] = { status: 409, body: { success: false, error: 'R'.repeat(5000) } };
    await press('g1', 'm1', 'update_everything');
    await pass(3);
    await immediates();
    const text = textOf(shown.get('m1'));
    for (const part of ['UUU...', 'RRR...', 'MMM...', 'Update available (2 commits behind)']) expect(text).toContain(part);
    expect(textLength(shown.get('m1'))).toBeLessThanOrEqual(4000);
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
  });

  it("an unknown answer says can't confirm and stays locked until the follow ends", async () => {
    manager.answers['request-update'] = 'down';
    await press('g1', 'm1', 'update_system');
    await pass(3);
    await immediates();
    expect(textOf(shown.get('m1'))).toContain("Can't confirm whether the update started: the manager did not answer.");
    expect(disabled(shown.get('m1'))).toEqual(UPDATE_BUTTONS);
    manager.answers['update-status'] = updateStatus(null, { id: 'x', startedAt: at(-1), text: 'Updated to 9b62dca.' });
    await pass(5);
    await immediates();
    expect(textOf(shown.get('m1'))).not.toContain('whether the update started');
    expect(textOf(shown.get('m1'))).not.toContain('Updated to 9b62dca.');
    expect(textOf(shown.get('m1'))).toContain('the manager has recorded no update that began after this request.');
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
  });
});

describe('the web UI view', () => {
  it('is drawn again at a phase and when the follow ends', async () => {
    await panel.callback(web());
    await panel.handleButton!(web(), 'update_system');
    await immediates();
    await pass(5);
    await immediates();
    const last = () => h.live[h.live.length - 1];
    expect(last()).toMatchObject({ panelId: 'update_manager', guildId: null });
    expect(textOf(last().response)).toContain(BUILDING);
    manager.answers['update-status'] = ended('Updated to 3f2b8c1.', 'updated');
    await pass(5);
    await immediates();
    expect(textOf(last().response)).toContain('Updated to 3f2b8c1.');
    expect(textOf(last().response)).not.toContain(BUILDING);
  });
});

describe('a panel recovered after a start', () => {
  beforeEach(() => { store('m1', 'g1'); store('m2', 'g2'); });

  it('follows each phase to the outcome, also when the manager answers only at the third read', async () => {
    let reads = 0;
    let answer = running('checking');
    manager.answers['update-status'] = () => (++reads < 3 ? 'down' : answer);
    await recovery.recoverPersistentPanels(client);
    await immediates();
    await pass(5);
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
    await pass(5);
    await immediates();
    for (const id of ['m1', 'm2']) {
      expect(textOf(shown.get(id))).toContain('Starting the new version');
      expect(disabled(shown.get(id))).toEqual(UPDATE_BUTTONS);
    }
    answer = running('going-back');
    await pass(5);
    await immediates();
    expect(textOf(shown.get('m2'))).toContain('Going back to the version from before');
    answer = ended('The new version 3f2b8c1 did not come online (x). The version from before, 9b62dca, was built again and is online.', 'went-back');
    await pass(5);
    await immediates();
    for (const id of ['m1', 'm2']) {
      expect(textOf(shown.get(id))).toContain('9b62dca, was built again and is online.');
      expect(disabled(shown.get(id))).toEqual(IDLE);
    }
  });

  it("a manager without update-status: no last update and no can't confirm", async () => {
    manager.answers['update-status'] = NOT_FOUND;
    await recovery.recoverPersistentPanels(client);
    await immediates();
    for (const id of ['m1', 'm2']) {
      expect(textOf(shown.get(id))).toContain('Update available (2 commits behind)');
      expect(textOf(shown.get(id))).not.toContain('Last Update');
      expect(textOf(shown.get(id))).not.toContain("Can't confirm");
    }
  });

  it('shows the last update when none runs', async () => {
    manager.answers['update-status'] = updateStatus(null, { id: 'u0', startedAt: at(-9e6), text: 'Updated to 9b62dca. Left out: poll.' });
    await recovery.recoverPersistentPanels(client);
    await immediates();
    expect(textOf(shown.get('m1'))).toContain('**Last Update:**\n```\nUpdated to 9b62dca. Left out: poll.\n```');
    expect(disabled(shown.get('m1'))).toEqual(IDLE);
  });
});

describe('Check Updates', () => {
  it('reads update-status once and shows the last update the manager has by then; without a usable answer the line stays', async () => {
    store('m1', 'g1');
    const reads = () => manager.requests.filter(r => r === 'GET update-status').length;
    manager.answers['update-status'] = ended('Updated to 9b62dca.', 'updated');
    await press('g1', 'm1', 'check_updates');
    expect(reads()).toBe(1);
    expect(textOf(shown.get('m1'))).toContain('**Last Update:**\n```\nUpdated to 9b62dca.\n```');
    manager.answers['update-status'] = updateStatus({ id: 'u3', phase: 'building', startedAt: at(9) }, { id: 'u2', result: 'updated', startedAt: at(7), text: 'Updated to 3f2b8c1.' });
    await press('g1', 'm1', 'check_updates');
    expect(textOf(shown.get('m1'))).toContain('**Last Update:**\n```\nUpdated to 3f2b8c1.\n```');
    expect(textOf(shown.get('m1'))).not.toContain('9b62dca');
    for (const answer of [NOT_FOUND, 'down', { status: 502, body: {} }, updateStatus(null, null), updateStatus(null, { id: 'u4' })] as Answer[]) {
      manager.answers['update-status'] = answer;
      await press('g1', 'm1', 'check_updates');
      expect(textOf(shown.get('m1'))).toContain('Updated to 3f2b8c1.');
      expect(textOf(shown.get('m1'))).not.toContain("Can't confirm");
    }
  });
});

describe('a check the manager could not make', () => {
  const MESSAGE = "The source could not be fetched from its repository, so the manager can't confirm whether an update is available.";
  it.each([
    [{ success: true, checked: false, hasUpdates: false, message: MESSAGE }],
    [{ success: true, hasUpdates: false, behindBy: 0, cantConfirm: MESSAGE }],
  ])('says so and never "Up to date" (%#)', async body => {
    store('m1', 'g1');
    manager.answers.updates = { status: 200, body };
    await press('g1', 'm1', 'check_updates');
    const text = textOf(shown.get('m1'));
    expect(text).toContain(`Could not check: ${MESSAGE}`);
    expect(text.toLowerCase()).not.toContain('up to date');
  });
});
