import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ left: [] as string[] }));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async original => ({
  ...(await original<object>()), ...(await import('../helpers/nb6FakeLoader')).reloaderMock,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', async original => ({
  ...(await original<object>()), filesThatDidNotLoad: () => h.left.map(file => ({ file, error: 'boom' })),
}));

import { clearLoadFailures, recordLoadFailure } from '../../src/bot/internalSetup/utils/loadFailures';
import { applyRig, fakeLoader } from '../helpers/nb6ApplyRig';

// NB152: an update that fails in the file that an earlier update failed in as well, on a Postgres bot.

const rig = applyRig();
const files = (v: number) => ({ 'module.json': `{"name":"m","version":"${v}.0.0"}`, 'index.js': `exports.v = ${v};\n` });
const PING = 'commands/ping.js';

beforeEach(async () => { clearLoadFailures(); h.left = []; await rig.setup(); await rig.inPlace('m', files(1)); });
afterEach(async () => { clearLoadFailures(); await rig.teardown(); });

/** Applies version v; the files in `out` do not load in it, and the version from before loads as `was` says. */
async function update(v: number, out: string[], was: string[] = []) {
  const u = await rig.publish('m', files(v), `${v}.0.0`);
  let first = true;
  fakeLoader.duringLoad = () => {
    h.left = first ? out : was;
    for (const file of h.left) recordLoadFailure(path.join(rig.state.dist, 'm', ...file.split('/')));
    first = false;
  };
  return rig.apply('m', u);
}

describe('the same file fails again', () => {
  it('each version that fails in it is taken back, and one that loads it stays', async () => {
    expect(await update(2, [PING])).toMatchObject({ outcome: 'failed', kept: 'previous' });
    expect(await update(3, [PING])).toMatchObject({ outcome: 'failed', kept: 'previous' });
    expect(rig.live('m')).toEqual(files(1));
    expect(await update(4, [])).toMatchObject({ outcome: 'applied', loaded: true });
    expect(rig.live('m')).toEqual(files(4));
  });

  it('a file that the version in place could not load either does not hold the update back', async () => {
    expect(await update(2, [PING])).toMatchObject({ outcome: 'failed' });
    h.left = [PING];
    expect(await update(3, [PING], [PING])).toMatchObject({ outcome: 'applied', loaded: true });
  });
});
