import {mkdirSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const require=createRequire(import.meta.url)
const viteRequire=createRequire(require.resolve('vite/package.json'))
// Use the locked Vite build dependency; no runtime install or external package execution.
const {build}=viteRequire('esbuild')
const result=await build({absWorkingDir:root,entryPoints:['src/utility/knowledge/knowledge-sync-operator-entry.ts'],
  outfile:'out/knowledge-sync/operator.cjs',bundle:true,platform:'node',format:'cjs',target:'node22',write:false})
for(const file of result.outputFiles){mkdirSync(dirname(file.path),{recursive:true});writeFileSync(file.path,file.contents)}
