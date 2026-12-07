/// <reference types="node" />
import { build } from 'esbuild'

/** Packages that must stay external so the plugin shares the Host's instances. */
const external = [
  '@deepseek-ai/*',
  'node:*',
]

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  external,
  logLevel: 'info',
})
