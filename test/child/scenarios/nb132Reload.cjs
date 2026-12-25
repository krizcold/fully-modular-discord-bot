// Child scenario of NB132: hot loads on the built dist under Node's own require. The modules stand in a folder under the
// data dir that the reloader's listing names; the compile is answered at once, so what is written there is what tsc
// emitted. Every part of a module answers its version, and the trace names each run of its code in order.
// Prints one RESULT line of JSON, one entry per step.
// Usage: node nb132Reload.cjs
const { EventEmitter } = require('events');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

childProcess.exec = (_command, _options, callback) => callback(null, '', '');

const dist = path.join(path.resolve(__dirname, '..', '..', '..'), 'dist');
require(path.join(dist, 'aliasPaths.js')).registerAliasPaths(dist, '');
const utils = path.join(dist, 'bot', 'internalSetup', 'utils');
const util = name => require(path.join(utils, `${name}.js`));

const modules = path.join(process.env.DATA_DIR, 'nb132-modules');
const pathHelpers = util('pathHelpers');
pathHelpers.getBuildRoot = () => path.join(modules, 'no-build');
pathHelpers.findModuleManifests = () => fs.readdirSync(modules).map(name => path.join(modules, name, 'module.json')).filter(file => fs.existsSync(file));

const { getModuleRegistry } = util('moduleRegistry');
const { getModuleEventManager } = util('moduleEventManager');
const { getPanelManager } = util('panelManager');
const { createHandlerMaps } = util('moduleHandlers');
const { getLoadFailures, clearLoadFailures } = util('loadFailures');
const { loadModuleUnmarked, reloadModule, reloadModules } = util('moduleReloader');

const client = Object.assign(new EventEmitter(), { options: { intents: 0 } });
createHandlerMaps(client);
getModuleRegistry().setClient(client);
getModuleEventManager().setClient(client);
getPanelManager(client);

let trace = [];
let events = [];
global.nb132 = { trace: line => trace.push(line), event: line => events.push(line), hookState: {} };

function filesOf(name, version) {
  return {
    'module.json': JSON.stringify({ name, version: '1.0.0', displayName: name, description: 'd', author: 'a', category: 'misc', exports: { answer: 'api.js#answer' } }),
    'text.json': JSON.stringify({ version }),
    'helper.js': `nb132.trace('${name} import ${version}');\nexports.state = { version: '${version}', text: require('./text.json').version };\n`,
    'commands/ask.js': `const { state } = require('../helper.js');\nmodule.exports = { name: '${name}-ask', description: 'd', version: '${version}', state, callback: () => undefined };\n`,
    [`events/${name}Event/on.js`]: `exports.__esModule = true;\nexports.default = () => nb132.event('${version}');\n`,
    'panels/main.js': `module.exports = { id: '${name}_panel', name: 'p', description: '${version}', callback: async () => ({}) };\n`,
    'api.js': `exports.answer = '${version}';\n`,
    'hooks.js': [
      "const { state } = require('./helper.js');",
      `exports.onLoad = () => { nb132.trace('${name} onLoad ${version}'); nb132.hookState['${name}'] = state; };`,
      `exports.onUnload = () => { nb132.trace('${name} onUnload ${version}'); };`,
      '',
    ].join('\n'),
  };
}

function place(name, files) {
  const dir = path.join(modules, name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

function without(files, prefix) {
  return Object.fromEntries(Object.entries(files).filter(([rel]) => !rel.startsWith(prefix)));
}

/** What each part of the module answers now; null for a part that is not there. */
async function answers(name) {
  events = [];
  client.emit(`${name}Event`);
  await new Promise(resolve => setTimeout(resolve, 20));
  const module = getModuleRegistry().getModule(name);
  const command = module?.commands[0];
  return {
    command: command?.version ?? null,
    helper: command?.state.version ?? null,
    json: command?.state.text ?? null,
    event: [...events],
    panel: getPanelManager().getPanel(`${name}_panel`)?.description ?? null,
    export: getModuleRegistry().getExport(name, 'answer') ?? null,
    hookSharesState: !!command && nb132.hookState[name] === command.state,
  };
}

const taken = () => { const out = trace; trace = []; return out; };
const outcome = ({ success, error, notRunning }) => ({ success, error: error ?? null, notRunning: notRunning ?? false });

(async () => {
  const result = {};
  const step = async (label, name, load) => {
    clearLoadFailures();
    const load_ = outcome(await load());
    result[label] = { load: load_, answers: await answers(name), trace: taken(), failures: getLoadFailures().map(f => path.basename(f)) };
  };
  const load = name => () => loadModuleUnmarked(client, name);

  place('a', filesOf('a', 'one'));
  await step('first', 'a', load('a'));
  place('a', filesOf('a', 'two'));
  await step('updated', 'a', load('a'));

  // The command throws after its helper was imported: the file is left out and the rest of the version is registered.
  place('a', { ...filesOf('a', 'three'), 'commands/ask.js': "require('../helper.js');\nthrow new Error('ask.js is broken');\n" });
  await step('importThrows', 'a', load('a'));
  place('a', filesOf('a', 'two'));
  await step('backAfterImport', 'a', load('a'));

  // Its panels are a file and no folder: the load throws once the commands and events were imported.
  place('a', { ...without(filesOf('a', 'four'), 'panels/'), panels: 'not a folder' });
  await step('loadThrows', 'a', load('a'));
  place('a', filesOf('a', 'two'));
  await step('backAfterLoad', 'a', load('a'));

  place('a', { ...without(filesOf('a', 'five'), 'panels/'), panels: 'not a folder' });
  await step('reloadThrows', 'a', () => reloadModule(client, 'a'));

  // The command of b imports the helper of a.
  const ofB = version => ({ ...filesOf('b', version), 'commands/ask.js': `const { state } = require('../../a/helper.js');\nmodule.exports = { name: 'b-ask', description: 'd', version: '${version}', state, callback: () => undefined };\n` });
  for (const version of ['six', 'seven']) {
    place('a', filesOf('a', version));
    place('b', ofB(version));
    clearLoadFailures();
    const bulk = await reloadModules(client, ['b', 'a']);
    result[`bulk-${version}`] = {
      load: { success: bulk.success, reloaded: bulk.reloaded, failed: bulk.failed },
      a: await answers('a'),
      b: await answers('b'),
      oneHelper: getModuleRegistry().getModule('a').commands[0].state === getModuleRegistry().getModule('b').commands[0].state,
      trace: taken(),
    };
  }

  // The same `../helper` is a file in one version and a folder in the next.
  const ofC = (version, inFolder) => {
    const files = filesOf('c', version);
    const helper = files['helper.js'];
    if (inFolder) {
      delete files['helper.js'];
      files['helper/index.js'] = helper.replace('./text.json', '../text.json');
    }
    files['commands/ask.js'] = files['commands/ask.js'].replace('../helper.js', '../helper');
    files['hooks.js'] = files['hooks.js'].replace('./helper.js', './helper');
    return files;
  };
  place('c', ofC('one', false));
  await step('helperFile', 'c', load('c'));
  place('c', ofC('two', true));
  await step('helperFolder', 'c', load('c'));
  place('c', ofC('three', false));
  await step('helperFileAgain', 'c', load('c'));

  const loaded = Object.keys(require.cache)
    .filter(file => file !== __filename && !file.includes(`${path.sep}node_modules${path.sep}`) && !file.startsWith(modules + path.sep));
  process.stdout.write(`RESULT ${JSON.stringify({ result, loaded })}\n`);
  process.exit(0);
})().catch(error => {
  process.stderr.write(`${error && error.stack || error}\n`);
  process.exit(1);
});
