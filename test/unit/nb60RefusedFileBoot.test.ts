import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOURNAL, MARKER, wipeRoot, writeJson } from '../helpers/migrationRig';

// NB60, through the real initDataBackendLayer, recognition guard and bootShards: a boot the guard refuses connects no
// shard to Discord on DATA_BACKEND=file as it does on postgres, and a file bot whose guard agrees runs every shard.
// The web UI's recognitionRefusal answers what the boot's guard answers, the retired-source case included.

const h = vi.hoisted(() => ({
  kind: 'file' as 'file' | 'postgres',
  ingest: null as any,
}));

vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({
  ...(await orig<any>()),
  fetchGatewayInfoResult: vi.fn(async () => ({ info: { recommendedShards: 4, sessionStartLimit: null }, error: null })),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/dataReadiness', async orig => ({
  ...(await orig<any>()),
  getDataReadiness: () => ({ onLeaseChanged: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/fileBackend', async orig => ({
  ...(await orig<any>()),
  cleanOrphanTmpFiles: vi.fn(async () => {}),
}));
vi.mock('../../src/bot/internalSetup/fleet/nodeIdentity', async orig => ({
  ...(await orig<any>()),
  getNodeId: () => 'node-a', getNodeName: () => 'A', getAppVersion: () => '1.0.0',
}));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => ({ getIngestService: () => h.ingest }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  getBackendHealth: () => ({ state: 'healthy', oldestDirtyMs: 0, dirtyBytes: 0, lastError: null }),
  getGuildDataBackend: () => null,
  isStopping: () => false,
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  maintenanceUnfit: () => null,
  canRestart: () => true,
  startLeave: () => undefined,
}));
vi.mock('../../src/utils/envLoader', async orig => ({
  ...(await orig<any>()),
  resolveDataBackend: () => h.kind,
}));

const REFUSAL = "this deployment's data lives in postgres but DATA_BACKEND is file; set DATA_BACKEND back to postgres";
const REFUSED_LINE = '[Shards] The data layer refused this database, so this bot process connects no shard to Discord';
const savedToken = process.env.DISCORD_TOKEN;
let lines: string[] = [];

function fakeIngest() {
  return {
    setShardPlan: vi.fn(),
    isStarted: () => false,
    start: vi.fn(async () => 'ok'),
    stop: vi.fn(async () => undefined),
    getClient: () => null,
    setIdentifyThrottler: vi.fn(),
  };
}

beforeEach(() => {
  vi.resetModules();
  wipeRoot();
  h.kind = 'file';
  h.ingest = fakeIngest();
  delete process.env.FLEET_SHARD_COUNT;
  process.env.DISCORD_TOKEN = 'test-token';
  lines = [];
  const capture = (...args: unknown[]) => { lines.push(args.map(a => (a instanceof Error ? a.message : String(a))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
});
afterEach(async () => {
  const mod = await import('../../src/bot/internalSetup/fleet/shardBoot');
  mod.getJsonReshard()?.stop();
  if (savedToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = savedToken;
  vi.restoreAllMocks();
});

async function bootThroughGuard() {
  const boot = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
  boot.initDataBackendLayer();
  const shardBoot = await import('../../src/bot/internalSetup/fleet/shardBoot');
  const ctx = await shardBoot.bootShards();
  ctx.startIngest(process.env.DISCORD_TOKEN);
  await Promise.resolve();
  return { ctx, status: boot.getDataBootStatus(), lease: shardBoot.getLeaseRuntime()!.getCurrent() };
}

describe('NB60: a refused boot connects no shard whatever DATA_BACKEND says', () => {
  it('a marker naming postgres with DATA_BACKEND=file: the guard refuses, no shard is granted and the bot never logs in', async () => {
    writeJson(MARKER, { live: 'postgres', storeId: 'store-a', flippedAt: 1 });
    const { ctx, status, lease } = await bootThroughGuard();
    expect(status.state).toBe('refused');
    expect(lines).toContain(`[Data] REFUSING to serve: ${REFUSAL}`);
    expect(lines).toContain(REFUSED_LINE);
    expect(ctx.shardCount).toBe(0);
    expect(ctx.dataRefusal).toBe(REFUSAL);
    expect(lease?.leases).toEqual([]);
    expect(h.ingest.setShardPlan).toHaveBeenCalledWith([], 0);
    expect(h.ingest.start).not.toHaveBeenCalled();
    expect(lines.some(l => l.startsWith('[Shards] Running all'))).toBe(false);
  });

  it('a file bot whose marker agrees: the guard lets it boot and every shard is granted and logged in', async () => {
    writeJson(MARKER, { live: 'file', storeId: null, flippedAt: 1 });
    const { ctx, status, lease } = await bootThroughGuard();
    expect(status.state).toBe('file');
    expect(ctx.shardCount).toBe(4);
    expect(ctx.dataRefusal).toBeUndefined();
    expect(lease?.leases.map(l => l.shardId)).toEqual([0, 1, 2, 3]);
    expect(h.ingest.start).toHaveBeenCalledTimes(1);
    expect(lines).toContain('[Shards] Running all 4 shard(s) in this process');
    expect(lines).not.toContain(REFUSED_LINE);
  });
});

describe('NB60: the web UI asks the same guard the boot asks', () => {
  it('a move to files that may have retired the Postgres source the marker names, DATA_BACKEND=postgres: recognitionRefusal refuses as guardRefusal does', async () => {
    h.kind = 'postgres';
    writeJson(MARKER, { live: 'postgres', storeId: 'store-a', flippedAt: 1 });
    writeJson(JOURNAL, { jobId: 'job-nb60-0001', to: 'file', stage: 'retire-source', startedAt: 1, sourceStoreId: 'store-a' });
    const guard = await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard');
    const retired = "can't confirm whether migration job-nb60-0001 retired the old store; run it again with --to file to finish it or start over";
    expect(guard.guardRefusal()).toBe(retired);
    expect(guard.recognitionRefusal()).toBe(retired);
  });
});
