import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// webui-rework M7 lane B1 (sheet section 5, rows 1 to 5 and 7 to 9): module credentials listed without a value, saved
// as a JSON Merge Patch under the store lock, the repository PUT narrowed to the fields an owner may change, and the
// files that hold keys read and saved with a sha check, through the real routes and the real AppStoreManager.

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, execFileSync, spawn, default: { ...real, execFileSync, spawn } };
});

vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => undefined }));

vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  return {
    ...real,
    getModulesDir: () => path.join(root, 'runtime-modules'),
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'build-modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});

import fs from 'fs';
import { createHash } from 'crypto';
import { dataPath } from '../../src/utils/dataRoot';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { createKeyFileRoutes } from '../../src/webui/routes/keyfiles';
import { setBackendKind } from '../helpers/backendKind';

const STORE = dataPath('global', 'appstore');
const CREDS = path.join(STORE, 'credentials');
const REPOS = path.join(STORE, 'repos.json');
const INSTALLED = path.join(STORE, 'installed.json');
const credFile = (name: string) => path.join(CREDS, `${name}.json`);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const bot: any = { storeDocsFirst: async () => null, migrationRunning: () => null, isRunning: () => false };

type Sent = { status: number; body: any };

async function call(router: any, method: string, routePath: string, req: { params?: Record<string, string>; body?: unknown; query?: Record<string, unknown> } = {}): Promise<Sent> {
  const layer = router.stack.find((l: any) => l.route && l.route.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${routePath}`);
  const sent: Sent[] = [];
  let code = 200;
  const res: any = {
    status(c: number) { code = c; return res; },
    json(b: unknown) { sent.push({ status: code, body: b }); return res; },
  };
  await layer.route.stack[0].handle({ params: req.params ?? {}, body: req.body ?? {}, query: req.query ?? {} }, res, () => undefined);
  expect(sent).toHaveLength(1);
  return sent[0];
}

const store = (method: string, routePath: string, req: Parameters<typeof call>[3] = {}) => call(createAppStoreRoutes(bot), method, routePath, req);
const keys = (method: string, routePath: string, req: Parameters<typeof call>[3] = {}) => call(createKeyFileRoutes(bot), method, routePath, req);
const patch = (name: string, credentials: unknown) => store('patch', '/credentials/:name', { params: { name }, body: { credentials } });

function writeCreds(name: string, text: string): void {
  fs.mkdirSync(CREDS, { recursive: true });
  fs.writeFileSync(credFile(name), text);
}

const readCreds = (name: string) => JSON.parse(fs.readFileSync(credFile(name), 'utf8'));

function installWithManifest(name: string, schema: Record<string, unknown>): void {
  const dir = dataPath('appstore-modules', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify({ name, version: '1.0.0', displayName: `${name} shown`, apiCredentials: { schema } }));
  const installed = fs.existsSync(INSTALLED) ? JSON.parse(fs.readFileSync(INSTALLED, 'utf8')) : { modules: {} };
  installed.modules[name] = { name, version: '1.0.0', installedFrom: 'official-modules', installedAt: '2026-11-27T00:00:00.000Z' };
  fs.writeFileSync(INSTALLED, JSON.stringify(installed));
}

const REPO = { id: 'r1', name: 'Repo One', url: 'https://github.com/example/modules', branch: 'main', githubToken: 'tok-made-up', enabled: true, lastRefreshed: null };

beforeEach(() => {
  setBackendKind('file');
  for (const dir of [STORE, dataPath('appstore-modules')]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(REPOS, JSON.stringify({ repositories: [REPO] }, null, 2));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  setBackendKind(null);
  vi.restoreAllMocks();
});

describe('row 1: a damaged credentials file is listed as unreadable with its cause', () => {
  it('a file holding invalid JSON names the module with state unreadable', async () => {
    writeCreds('broken', '{"API_KEY": "half');
    const answer = await store('get', '/credentials');
    expect(answer.status).toBe(200);
    const entry = answer.body.modules.find((m: any) => m.module === 'broken');
    expect(entry.file.state).toBe('unreadable');
    expect(entry.file.error).toMatch(/^it is not valid JSON/);
    expect(entry.missingRequired).toBeNull();
  });

  it('a file that is fine is listed as read, each declared key set or not set, the missing required ones named', async () => {
    installWithManifest('m7mod', {
      API_KEY: { type: 'string', required: true, description: 'The key' },
      REGION: { type: 'select', required: true, description: 'Where', options: ['eu', 'us'] },
      NOTE: { type: 'string', required: false, description: 'Optional' },
    });
    writeCreds('m7mod', JSON.stringify({ API_KEY: 'made-up-key', EXTRA: 'x' }));
    const answer = await store('get', '/credentials');
    const entry = answer.body.modules.find((m: any) => m.module === 'm7mod');
    expect(entry).toMatchObject({ module: 'm7mod', displayName: 'm7mod shown', installed: true, manifest: 'installed', file: { state: 'read' }, missingRequired: ['REGION'] });
    expect(entry.keys).toEqual([
      { key: 'API_KEY', set: true, inManifest: true, type: 'string', required: true, description: 'The key' },
      { key: 'REGION', set: false, inManifest: true, type: 'select', required: true, description: 'Where', options: ['eu', 'us'] },
      { key: 'NOTE', set: false, inManifest: true, type: 'string', required: false, description: 'Optional' },
      { key: 'EXTRA', set: true, inManifest: false },
    ]);
  });

  it('a module that declares keys and has no file is listed with state none', async () => {
    installWithManifest('nofile', { TOKEN: { type: 'string', required: true, description: 't' } });
    const entry = (await store('get', '/credentials')).body.modules.find((m: any) => m.module === 'nofile');
    expect(entry).toMatchObject({ file: { state: 'none' }, missingRequired: ['TOKEN'] });
  });
});

describe('row 2: PATCH merges under the store lock', () => {
  it('{ B: null, C } on { A, B } leaves { A, C }; a second PATCH from the same read with { A: null } leaves { C }', async () => {
    writeCreds('mod', JSON.stringify({ A: '1', B: '2' }));
    const [first, second] = await Promise.all([patch('mod', { B: null, C: '3' }), patch('mod', { A: null })]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(readCreds('mod')).toEqual({ C: '3' });
  });

  it('one PATCH leaves the keys it does not name as they were', async () => {
    writeCreds('mod', JSON.stringify({ A: '1', B: '2' }));
    const answer = await patch('mod', { B: null, C: '3' });
    expect(answer).toEqual({ status: 200, body: { success: true, module: 'mod', keys: ['A', 'C'], message: 'The keys of mod were saved.' } });
    expect(readCreds('mod')).toEqual({ A: '1', C: '3' });
  });

  it('a PATCH that removes the last key removes the file', async () => {
    writeCreds('mod', JSON.stringify({ A: '1' }));
    expect((await patch('mod', { A: null })).status).toBe(200);
    expect(fs.existsSync(credFile('mod'))).toBe(false);
  });

  it('a PATCH on an unreadable file is refused with 409 and the file is kept', async () => {
    writeCreds('mod', '{"A": ');
    const answer = await patch('mod', { B: '2' });
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatch(/^The keys of mod were not changed: its credentials file it is not valid JSON/);
    expect(fs.readFileSync(credFile('mod'), 'utf8')).toBe('{"A": ');
  });
});

describe('row 3: PATCH and DELETE refuse a module name outside [A-Za-z0-9_-]', () => {
  it('PATCH a.b answers 400 and writes no file', async () => {
    const answer = await patch('a.b', { K: 'v' });
    expect(answer.status).toBe(400);
    expect(fs.existsSync(credFile('a.b'))).toBe(false);
    expect(fs.existsSync(CREDS) ? fs.readdirSync(CREDS) : []).toEqual([]);
  });

  it('DELETE a.b answers 400 and removes nothing', async () => {
    writeCreds('a.b', '{"K":"v"}');
    const answer = await store('delete', '/credentials/:name', { params: { name: 'a.b' } });
    expect(answer.status).toBe(400);
    expect(fs.existsSync(credFile('a.b'))).toBe(true);
  });
});

describe('row 4: PATCH refuses values and keys outside the limits, writing nothing', () => {
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, 'v']));
  const cases: Array<[string, unknown]> = [
    ['a number value', { A: 5 }],
    ['the key "A B"', { 'A B': 'v' }],
    ['a 4097-character value', { A: 'x'.repeat(4097) }],
    ['65 keys', many],
  ];
  for (const [what, credentials] of cases) {
    it(`${what} answers 400 and the file is unchanged`, async () => {
      writeCreds('mod', '{"KEEP":"k"}');
      const answer = await patch('mod', credentials);
      expect(answer.status).toBe(400);
      expect(answer.body.success).toBe(false);
      expect(fs.readFileSync(credFile('mod'), 'utf8')).toBe('{"KEEP":"k"}');
    });
  }

  it('a 4096-character value and 64 keys are saved', async () => {
    const sixtyFour = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${i}`, i === 0 ? 'x'.repeat(4096) : 'v']));
    expect((await patch('mod', sixtyFour)).status).toBe(200);
    expect(Object.keys(readCreds('mod'))).toHaveLength(64);
  });

  it('a PATCH that would leave 65 keys in the file answers 400 and writes nothing', async () => {
    const sixtyFour = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${i}`, 'v']));
    writeCreds('mod', JSON.stringify(sixtyFour));
    const answer = await patch('mod', { MORE: 'v' });
    expect(answer.status).toBe(400);
    expect(Object.keys(readCreds('mod'))).toHaveLength(64);
  });
});

describe('row 5: the listing never holds a stored value', () => {
  it('values seeded as unique strings, in a readable file and in a damaged one, appear nowhere in the answer', async () => {
    const secretA = 'm7-unique-secret-a-71c94';
    const secretB = 'm7-unique-secret-b-03d2e';
    const secretC = 'm7uniquesecretc58aa';
    installWithManifest('m7mod', { API_KEY: { type: 'string', required: true, description: 'k', placeholder: 'p' } });
    writeCreds('m7mod', JSON.stringify({ API_KEY: secretA, OTHER: secretB }));
    writeCreds('damaged', `{"K": ${secretC}}`);
    const answer = await store('get', '/credentials');
    expect(answer.status).toBe(200);
    const text = JSON.stringify(answer.body);
    expect(answer.body.modules.map((m: any) => m.module)).toEqual(['damaged', 'm7mod']);
    for (const secret of [secretA, secretB, secretC]) expect(text).not.toContain(secret);
  });
});

describe('row 7: the repository PUT changes only the fields an owner may change', () => {
  const put = (body: unknown) => store('put', '/repos/:id', { params: { id: 'r1' }, body });
  const storedUrl = () => JSON.parse(fs.readFileSync(REPOS, 'utf8')).repositories[0].url;

  it('a different url answers 400 and the stored address is unchanged', async () => {
    const answer = await put({ url: 'https://github.com/someone-else/modules' });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatch(/Remove the repository and add the new address\.$/);
    expect(storedUrl()).toBe(REPO.url);
  });

  for (const [what, body] of [['lastRefreshed', { lastRefreshed: '2026-11-27T00:00:00.000Z' }], ['an unknown field', { mirror: true }], ['the id', { id: 'r2' }]] as const) {
    it(`${what} answers 400 and nothing is written`, async () => {
      const before = fs.readFileSync(REPOS, 'utf8');
      const answer = await put(body);
      expect(answer.status).toBe(400);
      expect(fs.readFileSync(REPOS, 'utf8')).toBe(before);
    });
  }

  it('the stored address with a new name, branch, token and on/off is saved; a null token clears it', async () => {
    const answer = await put({ url: REPO.url, name: 'Renamed', branch: 'dev', enabled: false, githubToken: null });
    expect(answer.status).toBe(200);
    expect(answer.body.success).toBe(true);
    expect(JSON.parse(fs.readFileSync(REPOS, 'utf8')).repositories[0]).toEqual({ ...REPO, name: 'Renamed', branch: 'dev', enabled: false, githubToken: null });
  });

  it('a branch the App Store refuses answers 400', async () => {
    expect((await put({ branch: '-x' })).status).toBe(400);
  });
});

describe('row 8: the files that hold keys', () => {
  it('the listing holds repos.json and each credentials file', async () => {
    writeCreds('alpha', '{"A":"1"}');
    writeCreds('beta', '{"B": ');
    const answer = await keys('get', '/');
    expect(answer.status).toBe(200);
    expect(answer.body.files.map((f: any) => f.path)).toEqual([
      'global/appstore/repos.json',
      'global/appstore/credentials/alpha.json',
      'global/appstore/credentials/beta.json',
    ]);
    expect(answer.body.files[0]).toEqual({ path: 'global/appstore/repos.json', kind: 'repos', state: 'read' });
    expect(answer.body.files[1]).toEqual({ path: 'global/appstore/credentials/alpha.json', kind: 'credentials', module: 'alpha', state: 'read' });
    expect(answer.body.files[2]).toMatchObject({ module: 'beta', state: 'unreadable' });
    expect(JSON.stringify(answer.body)).not.toContain('tok-made-up');
  });

  for (const p of ['global/config.json', '../.env', 'global/appstore/credentials/../../config.json', 'global/appstore/installed.json']) {
    it(`a GET of ${p} answers 404`, async () => {
      fs.mkdirSync(dataPath('global'), { recursive: true });
      fs.writeFileSync(dataPath('global', 'config.json'), '{"x":1}');
      const answer = await keys('get', '/file', { query: { path: p } });
      expect(answer.status).toBe(404);
      expect(answer.body.text).toBeUndefined();
    });
  }

  it('a GET of a key file answers its text and the sha of its bytes', async () => {
    writeCreds('alpha', '{"A":"1"}');
    expect(await keys('get', '/file', { query: { path: 'global/appstore/credentials/alpha.json' } })).toEqual({
      status: 200,
      body: { success: true, path: 'global/appstore/credentials/alpha.json', kind: 'credentials', exists: true, text: '{"A":"1"}', sha: sha('{"A":"1"}') },
    });
  });
});

describe('row 9: a key file PUT checks the sha and the text', () => {
  const putFile = (p: string, text: string, s: string) => keys('put', '/file', { body: { path: p, text, sha: s } });

  it('a stale sha answers 409 and the file is unchanged', async () => {
    writeCreds('alpha', '{"A":"1"}');
    const opened = await keys('get', '/file', { query: { path: 'global/appstore/credentials/alpha.json' } });
    writeCreds('alpha', '{"A":"2"}');
    const answer = await putFile('global/appstore/credentials/alpha.json', '{"A":"3"}', opened.body.sha);
    expect(answer.status).toBe(409);
    expect(fs.readFileSync(credFile('alpha'), 'utf8')).toBe('{"A":"2"}');
  });

  it('a repository whose address fails the URL check answers 400 and repos.json is unchanged', async () => {
    const before = fs.readFileSync(REPOS, 'utf8');
    const text = JSON.stringify({ repositories: [{ ...REPO, url: 'https://evil.example.org/modules' }] });
    const answer = await putFile('global/appstore/repos.json', text, sha(before));
    expect(answer.status).toBe(400);
    expect(fs.readFileSync(REPOS, 'utf8')).toBe(before);
  });

  it('two repositories with one id answer 400', async () => {
    const before = fs.readFileSync(REPOS, 'utf8');
    const answer = await putFile('global/appstore/repos.json', JSON.stringify({ repositories: [REPO, { ...REPO, name: 'Again' }] }), sha(before));
    expect(answer.status).toBe(400);
  });

  it('text that is not JSON answers 400 without quoting the text', async () => {
    writeCreds('alpha', '{"A":"1"}');
    const answer = await putFile('global/appstore/credentials/alpha.json', '{"A": secretvalue9}', sha('{"A":"1"}'));
    expect(answer.status).toBe(400);
    expect(answer.body.error).not.toContain('secretvalue9');
  });

  it('the sha the file was opened with saves the text; a file that did not exist is created from sha absent', async () => {
    writeCreds('alpha', '{"A":"1"}');
    const ok = await putFile('global/appstore/credentials/alpha.json', '{"A":"9","B":"8"}', sha('{"A":"1"}'));
    expect(ok).toEqual({ status: 200, body: { success: true, path: 'global/appstore/credentials/alpha.json', message: 'global/appstore/credentials/alpha.json was saved.' } });
    expect(readCreds('alpha')).toEqual({ A: '9', B: '8' });
    expect((await putFile('global/appstore/credentials/fresh.json', '{"N":"1"}', 'absent')).status).toBe(200);
    expect(readCreds('fresh')).toEqual({ N: '1' });
  });

  for (const id of ['a/../../..', '..', 'unreadable', 'Backups', '.store.lock', 'x'.repeat(65)]) {
    it(`a repository with the id ${JSON.stringify(id.slice(0, 20))} answers 400 and repos.json is unchanged`, async () => {
      const before = fs.readFileSync(REPOS, 'utf8');
      const answer = await putFile('global/appstore/repos.json', JSON.stringify({ repositories: [{ ...REPO, id }] }), sha(before));
      expect(answer.status).toBe(400);
      expect(fs.readFileSync(REPOS, 'utf8')).toBe(before);
    });
  }

  it('a repos.json saved with its sha is the list the App Store reads next', async () => {
    const before = fs.readFileSync(REPOS, 'utf8');
    const answer = await putFile('global/appstore/repos.json', JSON.stringify({ repositories: [{ ...REPO, name: 'Edited' }] }), sha(before));
    expect(answer.status).toBe(200);
    const listed = await store('get', '/repos');
    expect(listed.body.repositories.map((r: any) => [r.id, r.name, r.githubToken])).toEqual([['r1', 'Edited', '***']]);
  });
});

describe('row 9: a repository id written into repos.json by hand never names a folder outside its clone', () => {
  const CACHE = path.join(STORE, 'cache');
  const handWritten = (id: string) => fs.writeFileSync(REPOS, JSON.stringify({ repositories: [REPO, { ...REPO, id, name: 'Hand' }] }));

  it('removing the id "x/../.." keeps the App Store folder and every file in it', async () => {
    fs.writeFileSync(INSTALLED, '{"modules":{}}');
    writeCreds('alpha', '{"A":"1"}');
    handWritten('x/../..');
    const answer = await store('delete', '/repos/:id', { params: { id: 'x/../..' } });
    expect(answer.status).toBe(200);
    expect(fs.readFileSync(INSTALLED, 'utf8')).toBe('{"modules":{}}');
    expect(readCreds('alpha')).toEqual({ A: '1' });
    expect(JSON.parse(fs.readFileSync(REPOS, 'utf8')).repositories.map((r: any) => r.id)).toEqual(['r1']);
  });

  it('removing the id "unreadable" keeps the kept copies of damaged files', async () => {
    fs.mkdirSync(path.join(CACHE, 'unreadable'), { recursive: true });
    fs.writeFileSync(path.join(CACHE, 'unreadable', 'kept.json'), '{"x":');
    handWritten('unreadable');
    expect((await store('delete', '/repos/:id', { params: { id: 'unreadable' } })).status).toBe(200);
    expect(fs.readFileSync(path.join(CACHE, 'unreadable', 'kept.json'), 'utf8')).toBe('{"x":');
  });

  it('refreshing the id "x/../../made" creates no folder outside the cache', async () => {
    handWritten('x/../../made');
    const answer = await store('post', '/repos/:id/refresh', { params: { id: 'x/../../made' } });
    expect(answer.status).toBe(500);
    expect(answer.body.error).toMatch(/cannot be refreshed: Repository id must be/);
    expect(fs.existsSync(path.join(STORE, 'made'))).toBe(false);
  });
});
