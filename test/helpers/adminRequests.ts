import ts from 'typescript';

// The requests the devs' page can send, read from the syntax tree of the built admin.js.

/** Every value a request's address can take, with ':x' for what the page fills in; the query is left out. */
function addresses(node: ts.Expression, seen = new Set<ts.Node>()): string[] {
  const join = (lists: string[][]) => lists.reduce((all, list) => all.flatMap(a => list.map(b => a + b)), ['']);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return addresses(node.expression, seen);
  if (ts.isConditionalExpression(node)) return [...addresses(node.whenTrue, seen), ...addresses(node.whenFalse, seen)];
  if (ts.isTemplateExpression(node)) return join([[node.head.text], ...node.templateSpans.flatMap(s => [addresses(s.expression, seen), [s.literal.text]])]);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return join([addresses(node.left, seen), addresses(node.right, seen)]);
  const name = ts.isIdentifier(node) ? node.text : ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 0 ? node.expression.text : null;
  if (name === null || seen.has(node)) return [':x'];
  const made = declared(node, name);
  if (!made) return [':x'];
  const next = new Set([...seen, node]);
  if (!ts.isCallExpression(node)) return addresses(made, next);
  if (!ts.isArrowFunction(made)) return [':x'];
  if (!ts.isBlock(made.body)) return addresses(made.body, next);
  return made.body.statements.filter(ts.isReturnStatement).flatMap(s => addresses(s.expression!, next));
}

function declared(from: ts.Node, name: string): ts.Expression | null {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope)) continue;
    for (const s of scope.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer ?? null;
    }
  }
  return null;
}

// The addresses inside api.js's own functions and psSend: what they stand for is read at their callers.
const OF_CALLERS = new Set(['path', '`/api${endpoint}`', '`/api/plugins${endpoint}`']);

/** 'METHOD /path' of every request in the script; esbuild numbers an `api` that a component takes as a prop. */
export function requestsOf(script: string): { routes: string[]; unread: string[] } {
  const source = ts.createSourceFile('admin.js', script, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const routes = new Set<string>();
  const unread: string[] = [];
  const add = (method: string, prefix: string, address: ts.Expression) => {
    for (const a of addresses(address)) {
      const route = `${prefix}${a}`.split('?')[0].replace(/\/$/, '');
      if (route.includes('::') || !/^\/[a-z]/.test(route)) unread.push(address.getText(source).slice(0, 120));
      routes.add(`${method} ${route}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      const first = node.arguments[0];
      const optionsMethod = () => {
        const init = node.arguments[1];
        const found = init && ts.isObjectLiteralExpression(init) && init.properties.find(p => p.name?.getText(source) === 'method');
        return found && ts.isPropertyAssignment(found) && ts.isStringLiteral(found.initializer) ? found.initializer.text : null;
      };
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && /^api\d*$/.test(callee.expression.text) && ['get', 'post', 'put', 'delete'].includes(callee.name.text)) {
        add(callee.name.text.toUpperCase(), '/api', first);
      } else if (ts.isIdentifier(callee) && callee.text === 'psSend') {
        add('POST', '/api/plugins', first);
      } else if (ts.isIdentifier(callee) && (callee.text === 'fetch' || callee.text === 'askSite')) {
        if (!OF_CALLERS.has(first.getText(source))) add('GET', '', first);
      } else if (ts.isIdentifier(callee) && callee.text === 'sendChange' && !OF_CALLERS.has(first.getText(source))) {
        const method = optionsMethod();
        if (method) add(method, '', first);
        else unread.push(node.getText(source).slice(0, 120));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { routes: [...routes].sort(), unread };
}
