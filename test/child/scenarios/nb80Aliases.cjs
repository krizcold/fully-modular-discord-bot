// Child scenario: registers the production aliases through dist's aliasPaths.js on the dist folder, then
// resolves and requires one compiled module through each alias. Prints one RESULT line of JSON.
// Usage: node nb80Aliases.cjs
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..', '..');
const dist = path.join(root, 'dist');
const aliasPaths = require(path.join(dist, 'aliasPaths.js'));
aliasPaths.registerAliasPaths(dist, '');

const PROBES = {
  '@/updater': '@/updater',
  '@/updater/*': '@/updater/index',
  '@/*': '@/utils/dataRoot',
  '@bot/*': '@bot/constants',
  '@modules/*': '@modules/examples/commands/pingMessage',
  '@internal/*': '@internal/utils/folderChain',
  '@webui/*': '@webui/constants'
};

const result = { map: aliasPaths.ALIAS_PATHS, resolved: {}, errors: {}, botTypesTarget: null };
for (const [alias, request] of Object.entries(PROBES)) {
  try {
    result.resolved[alias] = require.resolve(request);
    require(request);
  } catch (error) {
    result.errors[alias] = String(error && error.message ? error.message.split('\n')[0] : error);
  }
}
// dist/bot/types holds no index.js, so nothing loads through the exact alias; record the folder it maps to.
const typesTarget = path.join(dist, aliasPaths.aliasPathsFor('')['@bot/types'][0]);
result.botTypesTarget = { path: typesTarget, isDir: fs.existsSync(typesTarget) && fs.statSync(typesTarget).isDirectory() };
const loaded = Object.keys(require.cache).filter(file => file !== __filename && !file.includes(`${path.sep}node_modules${path.sep}`));
process.stdout.write(`RESULT ${JSON.stringify({ result, loaded })}\n`);
