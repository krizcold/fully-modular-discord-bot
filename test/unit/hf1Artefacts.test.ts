import fs from 'fs';
import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import { readSourceText } from '../helpers/sourceText';

// HF1 (notes/HF1.md): the shipped pages and gateway configs, read as data. Without the admin login a request reaches
// only /guild, /auth, or the member page's own files under /assets/ (GET and HEAD at Authelia).

const repo = new URL('../../', import.meta.url);
const read = (rel: string) => readSourceText(__dirname, `../../${rel}`);
const exists = (rel: string) => fs.existsSync(new URL(rel, repo));
const PUBLIC = 'src/webui/public/';
const frontend = createRequire(import.meta.url)('../../scripts/buildFrontend.cjs') as { ADMIN_FILES: string[]; GUILD_FILES: string[] };

const MEMBER_FILES = [
  'styles.css',
  'utils/guildApi.js',
  'utils/uiHelpers.jsx',
  'components/panels/PanelComponents.jsx',
  'components/panels/PanelRenderer.jsx',
  'components/panels/PanelViewer.jsx',
  'components/panels/PanelList.jsx',
  'components/guild/OAuthLogin.jsx',
  'components/guild/GuildSelector.jsx',
  'components/guild/GuildPanelsPanel.jsx',
  'components/guild/GuildSubscriptionPanel.jsx',
  'guildApp.jsx',
];

const localLoads = (html: string) => [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)]
  .map(m => m[1]).filter(u => !/^https?:\/\//.test(u));

function walk(rel: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(new URL(rel, repo), { withFileTypes: true })) {
    const child = `${rel}${e.name}`;
    if (e.isDirectory()) walk(`${child}/`, out); else out.push(child);
  }
  return out;
}

describe('the member page loads only files under /assets/', () => {
  const loads = localLoads(read(`${PUBLIC}guild.html`));

  it('names only /assets/ paths: its stylesheet and its two built scripts', () => {
    expect(loads.filter(u => !u.startsWith('/assets/'))).toEqual([]);
    expect([...loads].sort()).toEqual(['/assets/guild.js', '/assets/styles.css', '/assets/vendor.js']);
  });

  it('builds /assets/guild.js from the member files, each once, and nothing else', () => {
    expect([...frontend.GUILD_FILES].sort()).toEqual(MEMBER_FILES.filter(f => f !== 'styles.css').map(f => `assets/${f}`).sort());
  });

  it('finds every one of them under public/assets/', () => {
    for (const f of MEMBER_FILES) expect(exists(`${PUBLIC}assets/${f}`), f).toBe(true);
  });

  it('keeps no copy of a moved file at its old path', () => {
    for (const f of MEMBER_FILES) expect(exists(`${PUBLIC}${f}`), f).toBe(false);
  });

  it('holds only the member files under public/assets/', () => {
    expect(walk(`${PUBLIC}assets/`).map(f => f.slice(`${PUBLIC}assets/`.length)).sort()).toEqual([...MEMBER_FILES].sort());
  });

  it('none of the member files names a static path outside /assets/', () => {
    const staticPath = /["'`](\/[^"'`\s?]*\.(?:js|jsx|css|png|ico|svg|jpg|jpeg|gif|woff|woff2|ttf|eot|json|html))["'`?]/g;
    for (const f of MEMBER_FILES) {
      const named = [...read(`${PUBLIC}assets/${f}`).matchAll(staticPath)].map(m => m[1]);
      expect(named.filter(p => !p.startsWith('/assets/')), f).toEqual([]);
    }
  });
});

describe('the admin page', () => {
  const loads = localLoads(read(`${PUBLIC}index.html`));

  it('finds every source file its script is built from', () => {
    for (const f of frontend.ADMIN_FILES) expect(exists(`${PUBLIC}${f}`), f).toBe(true);
    const hrefs = [...read(`${PUBLIC}index.html`).matchAll(/\shref="(\/[^"?#]*)/g)].map(m => m[1]);
    expect(hrefs).toContain('/assets/styles.css');
    for (const h of hrefs) expect(exists(`${PUBLIC}${h.slice(1)}`), h).toBe(true);
  });

  it('shares its stylesheet and five script files with the member page, all from /assets/', () => {
    expect(loads).toContain('/assets/styles.css');
    const shared = MEMBER_FILES.filter(f => frontend.ADMIN_FILES.includes(`assets/${f}`));
    expect(shared.sort()).toEqual(['utils/uiHelpers.jsx', 'components/panels/PanelComponents.jsx',
      'components/panels/PanelRenderer.jsx', 'components/panels/PanelViewer.jsx', 'components/panels/PanelList.jsx'].sort());
    for (const f of shared) expect(frontend.GUILD_FILES, f).toContain(`assets/${f}`);
  });

  it('no file in the web UI names a moved file by its old path', () => {
    const files = walk(PUBLIC).filter(f => /\.(js|jsx|html|css)$/.test(f)).concat('src/webui/server.ts');
    for (const file of files) {
      const text = read(file);
      for (const f of MEMBER_FILES) {
        const stale = [...text.matchAll(new RegExp(`(.{0,7})/${f.replace(/[.]/g, '\\.')}\\b`, 'g'))]
          .filter(m => !m[1].endsWith('/assets'));
        expect(stale.map(m => m[0]), `${file} names /${f}`).toEqual([]);
      }
    }
  });
});

describe('the bot mounts the path guard before every route of its network app', () => {
  const source = read('src/webui/server.ts');
  const network = source.slice(source.indexOf('export async function createNetworkApp('), source.indexOf('export function createSocketApp('));
  const socket = source.slice(source.indexOf('export function createSocketApp('), source.indexOf('function guardDevApp('));
  const dev = source.slice(source.indexOf('function guardDevApp('));
  const at = (needle: string) => {
    const i = network.indexOf(needle);
    expect(i, needle).toBeGreaterThanOrEqual(0);
    return i;
  };

  it('imports it and mounts it once, after the security headers and before the webhook, the parsers and every route', () => {
    expect(network.length).toBeGreaterThan(0);
    expect(network.match(/app\.use\(pathGuard\)/g)).toHaveLength(1);
    const guard = at('app.use(pathGuard)');
    expect(guard).toBeGreaterThan(at('pageHeaders(app);'));
    for (const later of ["'/webhook/:providerId'", 'app.use(express.json(', 'mountRateLimits(app);', "app.use('/auth'",
      "app.use('/guild/api/panels'", "app.use('/api/managed'", "app.use('/assets', express.static(", "app.get('/', (",
      "app.get('/guild', guildHtmlHandler)", "app.use(['/auth', '/assets'], pathMiss)"]) {
      expect(guard, later).toBeLessThan(at(later));
    }
    expect(source).toMatch(/^import \{ pathGuard, pathMiss \} from '\.\/middleware\/pathGuard';$/m);
  });

  it('answers 404 for a path no route under /auth or /assets matched, after express.static, as its last route', () => {
    expect(source.match(/app\.use\(\['\/auth', '\/assets'\], pathMiss\)/g)).toHaveLength(1);
    const miss = at("app.use(['/auth', '/assets'], pathMiss)");
    expect(miss).toBeGreaterThan(at("app.use('/assets', express.static("));
    expect(miss).toBeGreaterThan(at("app.use('/auth', requireGuildWebUIEnabled, oauthRoutes)"));
    const after = network.slice(miss);
    expect(after.match(/app\.(?:use|get|post|put|delete|patch|all)\(/g)).toEqual(['app.use(']);
    expect(after).toMatch(/\n {2}answerErrors\(app\);/);
  });

  // S5-1: the dev port is the one listener that serves the page, behind the manager's gate and with the same guard.
  it('serves no admin page: no index.html, no catch-all, no adminPageFallback; the socket app has no path guard', () => {
    expect(network + socket).not.toMatch(/index\.html/);
    expect(dev).toMatch(/index\.html/);
    expect(dev.indexOf('app.use(requireGate(site.proof));')).toBeGreaterThan(0);
    expect(dev.indexOf('app.use(pathGuard);')).toBeGreaterThan(dev.indexOf('app.use(requireGate(site.proof));'));
    expect(source).not.toMatch(/adminPageFallback/);
    expect(network).not.toMatch(/app\.get\('\*'/);
    expect(read('src/webui/middleware/pathGuard.ts')).not.toMatch(/adminPageFallback/);
    expect(socket).not.toMatch(/pathGuard|pathMiss/);
  });
});

describe('the CasaOS gateway lets through only /guild, /auth and /assets without the login', () => {
  const compose = read('docker-compose.yml');

  it('sets ALLOWED_PATHS to exactly /guild, /auth and /assets', () => {
    const lines = compose.split('\n').filter(l => /^\s*ALLOWED_PATHS:/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\s*ALLOWED_PATHS: "\/guild,\/auth,\/assets"(\s+#.*)?$/);
  });

  it('sets no ALLOWED_EXTENSIONS', () => {
    expect(compose).not.toMatch(/ALLOWED_EXTENSIONS/);
  });
});

describe("setup.sh loads Authelia's rules on every run", () => {
  it('rebuilds the bot from the pulled code on every run', () => {
    const ups = read('setup.sh').split('\n').filter(l => l.includes('docker compose -f "$COMPOSE_FILE" up -d'));
    expect(ups).toHaveLength(1);
    expect(ups[0]).toMatch(/up -d --build\b/);
  });

  it('gives the same update steps by hand in the remote compose header', () => {
    const header = read('docker-compose.remote.yml').split('\nname:')[0];
    expect(header).toMatch(/^# {3}5\. docker compose -f docker-compose\.remote\.yml up -d --build$/m);
    expect(header).toMatch(/^# {3}docker compose -f docker-compose\.remote\.yml up -d --build\n# {3}docker compose -f docker-compose\.remote\.yml restart authelia$/m);
  });

  it('tells a self-hosted operator to rerun setup.sh for the public Linux stack', () => {
    expect(read('updaters/updater_local/index.ts')).toMatch(/sudo \.\/setup\.sh/);
  });

  it('restarts Authelia after the stack comes up, whether or not the password changed', () => {
    const setup = read('setup.sh');
    const up = setup.indexOf('docker compose -f "$COMPOSE_FILE" up -d');
    const restart = setup.indexOf('docker compose -f "$COMPOSE_FILE" restart authelia', up);
    expect(up).toBeGreaterThanOrEqual(0);
    expect(restart).toBeGreaterThan(up);
    expect(setup.slice(up, setup.lastIndexOf('\n', restart))).not.toMatch(/\bif\b|\bfi\b/);
  });
});

describe('the /auth routes answer GET only, as the Authelia rule for them assumes', () => {
  it('registers only GET routes', () => {
    const methods = [...read('src/webui/auth/oauthRoutes.ts').matchAll(/\brouter\.(\w+)\(/g)].map(m => m[1]);
    expect(methods.length).toBeGreaterThanOrEqual(5);
    expect([...new Set(methods)]).toEqual(['get']);
  });
});

interface Rule { policy?: string; methods: string[]; resources: string[]; subject: string[]; domain?: string }

function autheliaRules(text: string): Rule[] {
  const lines = text.split('\n');
  const start = lines.findIndex(l => /^access_control:\s*$/.test(l));
  expect(start).toBeGreaterThanOrEqual(0);
  const rules: Rule[] = [];
  let list: string[] | null = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^ {4}- (\w+):\s*(.*)$/.exec(line);
    const key = /^ {6}(\w+):\s*(.*)$/.exec(line);
    const value = /^ {8}- (.*)$/.exec(line);
    const unquote = (v: string) => v.trim().replace(/^'(.*)'$/, '$1');
    if (item || key) {
      if (item) rules.push({ methods: [], resources: [], subject: [] });
      const [, k, v] = (item ?? key)!;
      const rule = rules[rules.length - 1];
      list = null;
      if (k === 'methods' || k === 'resources' || k === 'subject') {
        expect(v, `${k} is written as a block list`).toBe('');
        list = rule[k];
      } else if (k === 'policy' || k === 'domain') rule[k] = unquote(v);
    } else if (value && list) list.push(unquote(value[1]));
    else if (!/^ {2}(default_policy|rules):/.test(line)) throw new Error(`unexpected access_control line: ${line}`);
  }
  return rules;
}

describe("the remote stack's Authelia bypasses only the member routes", () => {
  const config = read('authelia/configuration.yml');
  const rules = autheliaRules(config);

  it('keeps default deny', () => {
    expect(config).toMatch(/^ {2}default_policy: 'deny'$/m);
  });

  it('holds exactly the guild bypass, the GET and HEAD bypass for /auth and /assets/, then the admin rule', () => {
    expect(rules.map(r => ({ policy: r.policy, methods: r.methods, resources: r.resources, subject: r.subject }))).toEqual([
      { policy: 'bypass', methods: [], resources: ['^/guild([/?].*)?$'], subject: [] },
      { policy: 'bypass', methods: ['GET', 'HEAD'], resources: ['^/auth([/?].*)?$', '^/assets/[^?]*$'], subject: [] },
      { policy: '{{ env "ACCESS_POLICY" }}', methods: [], resources: [], subject: ['group:admins'] },
    ]);
    for (const r of rules) expect(r.domain).toBe('{{ env "PUBLIC_HOST" }}');
  });

  const bypassFor = (method: string, url: string) => {
    for (const r of rules) {
      if (r.methods.length && !r.methods.includes(method)) continue;
      if (r.resources.length && !r.resources.some(re => new RegExp(re).test(url))) continue;
      return r.policy === 'bypass';
    }
    return false;
  };

  it.each([
    ['GET', '/assets/styles.css', true],
    ['HEAD', '/assets/components/guild/OAuthLogin.jsx', true],
    ['POST', '/assets/styles.css', false],
    ['GET', '/assets/styles.css?x=1', false],
    ['GET', '/auth/discord/callback?code=1', true],
    ['POST', '/auth/discord', false],
    ['DELETE', '/guild/api/panels/1/x', true],
    ['GET', '/guild?x=1', true],
    ['GET', '/api/bot/status.js', false],
    ['GET', '/styles.css', false],
    ['GET', '/utils/api.js', false],
    ['GET', '/', false],
    ['GET', '/guildx', false],
    ['GET', '/assetsx/a.css', false],
  ])('%s %s bypasses the login: %s', (method, url, expected) => {
    expect(bypassFor(method as string, url as string)).toBe(expected);
  });
});
