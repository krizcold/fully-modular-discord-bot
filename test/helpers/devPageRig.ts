import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { settle } from './jsxRig';

// The devs' page as a browser runs it: the built admin.js as one classic script, on a small React (each component
// keeps its own hooks, and one that leaves the page loses them), against a fake of the dev port's refusals.

const require = createRequire(import.meta.url);
const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** Builds the page's scripts into a folder of their own and returns admin.js. */
export async function builtAdminJs(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-3-page-'));
  try {
    await (require(path.join(REPO, 'scripts/buildFrontend.cjs')) as { build: (outDir: string) => Promise<void> }).build(dir);
    return fs.readFileSync(path.join(dir, 'admin.js'), 'utf-8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface Dev { id: string; name: string }
export interface Asked { method: string; path: string; body: any; token: string | null }
type Handler = (body: any, asked: Asked) => unknown;

/** The dev port as webui-rework/S5.md section 2 has it: the login page, the Discord sign-in, the token. */
export class FakeDevPort {
  asked: Asked[] = [];
  /** What a handler ran for: a refused request is in `asked` alone. */
  ran: Asked[] = [];
  session: { dev: Dev; token: string } | null = null;
  gate: 'open' | 'redirect' | 'html-401' = 'open';
  removed = false;
  down: string | null = null;
  site: Record<string, unknown> = { guildIds: { GUILD_ID: '111111111111111111', MAIN_GUILD_ID: null }, configured: true, startedAt: 1 };
  private count = 0;

  constructor(private routes: Partial<Record<string, Handler>>) {}

  signIn(dev: Dev): void {
    this.session = { dev, token: `token-${++this.count}` };
  }

  fetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; redirect?: string } = {}): Promise<unknown> => {
    const asked: Asked = {
      method: init.method ?? 'GET', path: url, body: init.body === undefined ? undefined : JSON.parse(init.body), token: init.headers?.['X-CSRF-Token'] ?? null,
    };
    this.asked.push(asked);
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (this.down) throw new TypeError(this.down);
    if (this.gate === 'redirect') {
      // What the browser makes of a redirect to the login page's own address, by the fetch's mode.
      if (init.redirect !== 'manual') throw new TypeError('Failed to fetch');
      return { type: 'opaqueredirect', status: 0, ok: false };
    }
    if (this.gate === 'html-401') return new Response('<html>Sign in</html>', { status: 401 });
    if (!this.session) return answer(401, { success: false, error: 'Sign in with Discord to use this site.', code: 'signin' });
    if (this.removed) return answer(403, { success: false, error: "This account is no longer in the bot's dev list, so nothing was done.", code: 'signin' });
    if (asked.method !== 'GET' && asked.token !== this.session.token) return answer(403, { success: false, error: 'NO TOKEN', code: 'csrf' });
    const route = url.split('?')[0];
    if (route === '/api/site' && !this.routes['GET /api/site']) {
      return answer(200, { success: true, user: this.session.dev, endsAt: Date.now() + 8 * 3600_000, csrfToken: this.session.token, ...this.site });
    }
    const handler = this.routes[`${asked.method} ${route}`];
    this.ran.push(asked);
    const body: any = handler ? await handler(asked.body, asked) : { success: false, error: `no fake of ${asked.method} ${route}` };
    return answer(typeof body?.status === 'number' && body.body ? body.status : handler ? 200 : 404, body?.body ?? body);
  };

  ranOf(method: string, route: string): Asked[] {
    return this.ran.filter(a => a.method === method && a.path === route);
  }
}

export interface Node { type: string; props: Record<string, any>; children: Array<Node | string> }
interface Instance { type: unknown; hooks: any[]; cleanups: Map<number, () => void>; seen: boolean; hookCount: number | null }

/** Loads the page at an address. `unbatched`: each state set after an await is drawn at once, as ReactDOM.render does. */
export async function openPage(adminJs: string, port: Pick<FakeDevPort, 'fetch'>, at = '/', { unbatched = false, noSockets = false } = {}) {
  const instances = new Map<string, Instance>();
  let current: Instance | null = null;
  let index = 0;
  let effects: Array<() => void> = [];
  let rootElement: any = null;
  let tree: Array<Node | string> = [];
  let scheduled = false;
  let drawing = false;

  const schedule = () => {
    if (unbatched && !drawing) return draw();
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; draw(); });
  };
  const slot = (make: () => any) => {
    const hooks = current!.hooks;
    const i = index++;
    if (!(i in hooks)) hooks[i] = make();
    return hooks[i];
  };
  const differ = (a: any[] | undefined, b: any[] | undefined) => !a || !b || a.length !== b.length || a.some((d, i) => !Object.is(d, b[i]));
  const useEffect = (effect: () => unknown, deps?: any[]) => {
    const instance = current!;
    const i = index;
    const hook = slot(() => ({ deps: undefined, first: true }));
    if (!hook.first && !differ(hook.deps, deps)) return;
    Object.assign(hook, { deps, first: false });
    effects.push(() => {
      instance.cleanups.get(i)?.();
      instance.cleanups.delete(i);
      const cleanup = effect();
      if (typeof cleanup === 'function') instance.cleanups.set(i, cleanup as () => void);
    });
  };
  const useMemo = (compute: () => any, deps?: any[]) => {
    const hook = slot(() => ({ deps: undefined, value: undefined }));
    if (differ(hook.deps, deps)) Object.assign(hook, { deps, value: compute() });
    return hook.value;
  };
  const React = {
    Fragment: 'fragment',
    createElement: (type: unknown, props: Record<string, any> | null, ...children: unknown[]) => ({
      element: true, type, key: props?.key, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) },
    }),
    useState(initial: any) {
      const hook = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      hook.set ??= (next: any) => {
        const value = typeof next === 'function' ? next(hook.value) : next;
        if (Object.is(value, hook.value)) return;
        hook.value = value;
        schedule();
      };
      return [hook.value, hook.set];
    },
    useRef: (initial: any) => slot(() => ({ current: initial })),
    useMemo,
    useCallback: (fn: unknown, deps?: any[]) => useMemo(() => fn, deps),
    useEffect,
    useLayoutEffect: useEffect,
  };

  const render = (node: any, where: string): Array<Node | string> => {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap((child, i) => render(child, `${where}/${child?.key ?? i}`));
    if (!node.element) return [String(node)];
    if (typeof node.type !== 'function') {
      const children = render(node.props.children, `${where}<${String(node.type)}`);
      return node.type === 'fragment' ? children : [{ type: String(node.type), props: node.props, children }];
    }
    let instance = instances.get(where);
    if (instance && instance.type !== node.type) {
      drop(where);
      instance = undefined;
    }
    if (!instance) instances.set(where, instance = { type: node.type, hooks: [], cleanups: new Map(), seen: true, hookCount: null });
    instance.seen = true;
    [current, index] = [instance, 0];
    const drawn = node.type(node.props);
    if (instance.hookCount !== null && instance.hookCount !== index) throw new Error(`${node.type.name} ran ${index} hooks, and ${instance.hookCount} before: React ends the page for this`);
    instance.hookCount = index;
    return render(drawn, `${where}(${node.type.name})`);
  };
  const drop = (where: string) => {
    for (const [key, below] of [...instances]) {
      if (key !== where && !key.startsWith(`${where}(`)) continue;
      for (const cleanup of below.cleanups.values()) cleanup();
      instances.delete(key);
    }
  };
  function draw(): void {
    drawing = true;
    effects = [];
    for (const instance of instances.values()) instance.seen = false;
    tree = render(rootElement, 'root');
    for (const [where, instance] of [...instances]) if (!instance.seen) drop(where);
    const run = effects;
    effects = [];
    for (const effect of run) effect();
    drawing = false;
  }

  /** The messages a panel shows beside the page, as it adds them to the body. */
  const notices: string[] = [];
  const noticeStyles: string[] = [];
  const noticeText = (el: any): string => (el.children.length ? el.children.map(noticeText).join('\n') : el.textContent);
  const toasts: Array<{ text: string; type: string; sticky: boolean }> = [];
  const asked: string[] = [];
  const went: string[] = [];
  const timers = new Map<number, { fn: () => void; ms: number; every: boolean }>();
  let timerId = 0;
  const addTimer = (every: boolean) => (fn: () => void, ms = 0) => { timers.set(++timerId, { fn, ms, every }); return timerId; };
  const sockets: Array<{ readyState: number; onopen?: () => void; onclose?: (e: object) => void; onmessage?: (e: { data: string }) => void; close: () => void }> = [];
  /** While `refused`, the browser makes no websocket: its constructor throws. */
  const net = { refused: noSockets };
  class WebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    constructor(public url: string) {
      if (net.refused) throw new Error('refused');
      sockets.push(this as never);
    }
    close() { this.readyState = 3; }
  }
  const stored = new Map<string, string>();
  const location = {
    protocol: 'https:', host: 'bot.dev.example', pathname: at, search: '', hash: '',
    reload: () => { went.push('reload'); }, assign: (to: string) => { went.push(to); },
  };
  const blank = (): any => ({ style: {}, children: [], classList: { add() {}, remove() {} }, appendChild(el: any) { this.children.push(el); }, addEventListener() {}, remove() {}, setAttribute() {} });
  const ctx: any = {
    React,
    ReactDOM: { render: (element: unknown) => { rootElement = element; draw(); } },
    document: { getElementById: blank, createElement: blank, querySelector: () => null, addEventListener() {}, removeEventListener() {}, head: blank(), body: { ...blank(), appendChild: (el: any) => { notices.push(noticeText(el)); noticeStyles.push(el.style.cssText); } } },
    location, WebSocket, URLSearchParams, URL, Blob, TextEncoder, TextDecoder,
    history: { pushState: (_s: unknown, _t: string, url: string) => { location.pathname = url; } },
    localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); } },
    fetch: (url: string, init?: object) => (url.startsWith('/api/') || url.startsWith('/auth/') ? port.fetch(url, init) : Promise.reject(new TypeError('no such file'))),
    confirm: (text: string) => { asked.push(text); return true; },
    alert: (text: string) => { toasts.push({ text, type: 'alert', sticky: true }); },
    prompt: () => '',
    console: { log() {}, warn() {}, error() {} },
    setTimeout: addTimer(false), clearTimeout: (id: number) => timers.delete(id),
    setInterval: addTimer(true), clearInterval: (id: number) => timers.delete(id),
    queueMicrotask, addEventListener() {}, removeEventListener() {},
  };
  ctx.window = ctx;
  // uiHelpers and toast.js set theirs on window; the toast's text is what a dev reads.
  Object.defineProperty(ctx, 'showToast', { get: () => (text: string, type = 'info', opts?: { sticky?: boolean }) => { toasts.push({ text, type, sticky: opts?.sticky === true }); }, set() {} });
  vm.runInContext(adminJs, vm.createContext(ctx), { filename: 'admin.js' });
  await settle();

  const all = (match: (el: Node) => boolean, from: Array<Node | string> = tree): Node[] =>
    from.flatMap(n => (typeof n === 'string' ? [] : [...(match(n) ? [n] : []), ...all(match, n.children)]));
  const text = (from: Array<Node | string> | Node = tree): string => (Array.isArray(from) ? from : from.children).map(n => (typeof n === 'string' ? n : text(n))).join('');
  const button = (label: RegExp, nth = 0) => all(el => el.type === 'button' && label.test(text(el)))[nth];

  return {
    all, text, button, toasts, notices, noticeStyles, asked, went, sockets, net, timers,
    get path() { return location.pathname; },
    async press(label: RegExp, nth = 0) {
      const el = button(label, nth);
      if (!el) throw new Error(`no button ${label}; the page: ${text().slice(0, 400)}`);
      if (el.props.disabled) throw new Error(`the button ${label} is disabled`);
      el.props.onClick({ stopPropagation() {}, preventDefault() {}, currentTarget: null });
      await settle();
    },
    async type(match: (el: Node) => boolean, value: string) {
      const el = all(match)[0];
      if (!el) throw new Error('no such field');
      el.props.onChange({ target: { value } });
      await settle();
    },
    /** The newest websocket opens, and the site takes it in. */
    async connect() {
      const ws = sockets[sockets.length - 1];
      ws.readyState = 1;
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify({ type: 'connection:established', data: {} }) });
      await settle();
    },
    /** The newest websocket closes: the connection was lost, or the site closed it with this code and reason. */
    async disconnect(code = 1006, reason = '') {
      const ws = sockets[sockets.length - 1];
      ws.readyState = 3;
      ws.onclose?.({ code, reason });
      await settle();
    },
    async event(type: string, data: unknown) {
      sockets[sockets.length - 1].onmessage?.({ data: JSON.stringify({ type, data }) });
      await settle();
    },
    /** Runs each timer of this many milliseconds once. */
    async tick(ms: number) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms !== ms) continue;
        if (!timer.every) timers.delete(id);
        timer.fn();
      }
      await settle();
    },
  };
}
