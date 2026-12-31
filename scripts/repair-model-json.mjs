import { readFileSync } from 'node:fs'
import { repairModelJson } from '../src/utility/runtime/conservative-json-repair.ts'
const file=process.argv[2]
if(!file||process.argv.length!==3) { console.error('usage: node scripts/repair-model-json.mjs raw-response.json'); process.exit(2) }
try{
 const r=repairModelJson(readFileSync(file,'utf8'))
 // Syntax is not semantic approval. Audit goes to stderr; original file is never overwritten.
 process.stdout.write(r.text+'\n')
 console.error(JSON.stringify({originalSha256:r.originalSha256,repairedSha256:r.repairedSha256,edits:r.edits,syntaxOnly:true}))
}catch(e){console.error(String(e));process.exit(1)}
