const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const packagesRoot = path.resolve(projectRoot, '../packages');

const config = getDefaultConfig(projectRoot);
config.watchFolders = [...(config.watchFolders ?? []), packagesRoot];
config.resolver.nodeModulesPaths = [
  ...(config.resolver.nodeModulesPaths ?? []),
  path.resolve(projectRoot, 'node_modules'),
];
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  '@baton/protocol': path.join(packagesRoot, 'protocol'),
  '@baton/tokens': path.join(packagesRoot, 'tokens'),
  '@baton/i18n': path.join(packagesRoot, 'i18n'),
  '@baton/client-core': path.join(packagesRoot, 'client-core'),
};

module.exports = config;
