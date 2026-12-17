import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { build } = createRequire(new URL('../worker/package.json', import.meta.url))('esbuild')
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/host.ts', 'src/migrate.ts'],
  outdir: '.data/release', outExtension: { '.js': '.mjs' },
  format: 'esm', bundle: true, platform: 'node', target: 'node22',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})
