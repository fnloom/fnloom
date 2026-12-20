/**
 * vue-tsc on typescript-native-bridge: the repository's vue-tsc (its Volar language plugin, unchanged) driving the
 * classic TypeScript API of typescript-native-bridge, whose type checker is tsgo (TypeScript 7's Go checker) running
 * in-process. Arguments go to vue-tsc as they are (`-b`). Any `typescript` this process requires is the bridge's.
 */
'use strict';
const Module = require('node:module');
const path = require('node:path');
const here = path.join(__dirname, 'node_modules');
const original = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'typescript' || request.startsWith('typescript/')) {
    return original.call(this, request.replace(/^typescript/, 'typescript-native-bridge'), { id: __filename, filename: __filename, paths: [here] }, isMain, undefined);
  }
  return original.call(this, request, parent, isMain, options);
};
require(path.join(__dirname, '..', '..', 'node_modules', 'vue-tsc')).run(require.resolve('typescript-native-bridge/lib/tsc', { paths: [here] }));
