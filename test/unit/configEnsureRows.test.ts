import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { getPending } from '../../src/bot/internalSetup/utils/dataBackends/fileBackend';
import { flushAll, writeRawAtomic } from '../../src/bot/internalSetup/utils/dataManager';
import { openLedger, runInLedger } from '../../src/bot/internalSetup/utils/dataBackends/writeLedger';
import { getConfigProperty, ROOT_CONFIG_PATH } from '../../src/bot/internalSetup/utils/configManager';

const ticketNames = (ledger: ReturnType<typeof openLedger>) =>
  ledger.tickets().map(t => [path.basename((t.ticket as { path: string }).path), t.modules]);

// Its own file: the rows run in order from a process with no config read and no config.json.
describe('root config reads with the exit drain open', () => {
  it('never replaces a queued write that has not landed', async () => {
    expect(fs.existsSync(ROOT_CONFIG_PATH)).toBe(false);
    writeRawAtomic(ROOT_CONFIG_PATH, JSON.stringify({ testMode: true }));
    expect(getConfigProperty('testMode')).toBe(true);
    expect(getPending(ROOT_CONFIG_PATH)).toMatchObject({ op: 'write', content: '{"testMode":true}' });
    await flushAll();
    expect(JSON.parse(fs.readFileSync(ROOT_CONFIG_PATH, 'utf8'))).toEqual({ testMode: true });
  });

  it('writes nothing for a property config.json does not hold', async () => {
    const ledger = openLedger('interaction');
    expect(runInLedger(ledger, 'modA', () => getConfigProperty('metrics.enabled'))).toBe(true);
    expect(ledger.tickets()).toEqual([]);
    expect(getPending(ROOT_CONFIG_PATH)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(ROOT_CONFIG_PATH, 'utf8'))).toEqual({ testMode: true });
  });

  it('never creates a config.json missing from disk, and the read records nothing', async () => {
    fs.rmSync(ROOT_CONFIG_PATH);
    const ledger = openLedger('interaction');
    // A missing config.json answers the env value, then the schema default.
    process.env.testMode = 'true';
    try {
      expect(runInLedger(ledger, 'modA', () => getConfigProperty('testMode'))).toBe(true);
    } finally {
      delete process.env.testMode;
    }
    expect(runInLedger(ledger, 'modA', () => getConfigProperty('testMode'))).toBe(false);
    expect(getConfigProperty('adminPanel.itemsPerPage')).toBe(10);
    expect(ticketNames(ledger)).toEqual([]);
    expect(ledger.refusals()).toEqual([]);
    expect(getPending(ROOT_CONFIG_PATH)).toBeUndefined();
    await flushAll();
    expect(fs.existsSync(ROOT_CONFIG_PATH)).toBe(false);
  });

  it('never replaces a config.json that another writer lands after a read found it missing', async () => {
    expect(fs.existsSync(ROOT_CONFIG_PATH)).toBe(false);
    getConfigProperty('testMode');
    // A writer outside this process's queue (the web UI parent's saveGlobalConfig, an operator restoring a
    // backup) lands the file.
    fs.writeFileSync(ROOT_CONFIG_PATH, JSON.stringify({ testMode: true, custom: 2 }));
    await flushAll();
    expect(JSON.parse(fs.readFileSync(ROOT_CONFIG_PATH, 'utf8'))).toEqual({ testMode: true, custom: 2 });
  });
});
