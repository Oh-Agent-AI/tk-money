import { operatorMain } from './knowledge-sync-operator'
operatorMain(process.argv.slice(2)).catch((e:unknown)=>{
  console.error(e instanceof Error?e.message:'Knowledge operator failed')
  process.exitCode=1
})
