/**
 * Preloaded (NODE_OPTIONS=--require) into the processes `tsc 7 --runExternalCode` starts for Vue's content mapper.
 * The mapper takes `typescript` from the project's folder, which in this repository is TypeScript 5.9 (vue-tsc,
 * typescript-eslint and the editor need its classic API). This sends the mapper's `typescript/*` lookups to the
 * TypeScript 7 installed beside it in tools/native-ts instead. Experimental: only `npm run typecheck:vue-mapper` uses it.
 */
'use strict';
const Module = require('node:module');
const path = require('node:path');
const original = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'typescript' || request.startsWith('typescript/')) {
    return original.call(this, request, { id: __filename, filename: __filename, paths: [path.join(__dirname, 'node_modules')] }, isMain, undefined);
  }
  return original.call(this, request, parent, isMain, options);
};
