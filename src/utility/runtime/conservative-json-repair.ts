import { createHash } from 'node:crypto'

export type JsonRepairKind = 'bom'|'single_code_fence'|'missing_comma'|'trailing_comma'|'literal_control'
export interface JsonRepairEdit { kind:JsonRepairKind; offset:number; deleteCount:number; insert:string }
export interface JsonRepairResult {
  value:unknown; text:string; edits:JsonRepairEdit[]; originalSha256:string; repairedSha256:string
}
const sha=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex')
const MAX_BYTES=128*1024,MAX_DEPTH=48,MAX_EDITS=12
const whitespace=(c:string|undefined)=>c!==undefined&&/[ \t\r\n]/.test(c)
/** Repair delimiters only. Do not invent data, close truncated containers, repair quotes,
 * coerce types, accept duplicate keys, or choose a JSON fragment from mixed prose.
 * Offsets are UTF-16 offsets in the immutable original model response.
 */
export function repairModelJson(raw:string):JsonRepairResult {
  if(!raw||Buffer.byteLength(raw,'utf8')>MAX_BYTES)throw Error('JSON_REPAIR_SIZE')
  const edits:JsonRepairEdit[]=[]
  function edit(kind:JsonRepairKind,offset:number,deleteCount:number,insert:string){
    if(edits.length>=MAX_EDITS)throw Error('JSON_REPAIR_EDIT_LIMIT')
    edits.push({kind,offset,deleteCount,insert})
  }
  let start=0,end=raw.length
  if(raw[0]==='\uFEFF'){edit('bom',0,1,'');start++}
  while(start<end&&whitespace(raw[start]))start++
  while(end>start&&whitespace(raw[end-1]))end--
  // Entire response must be a single JSON fence; no extraction from arbitrary prose.
  if(raw.slice(start,start+3)==='```'){
    const head=raw.slice(start,end).match(/^```(?:json)?[ \t]*\r?\n/i)
    const tail=raw.slice(start,end).match(/\r?\n```[ \t]*$/)
    if(!head||!tail||tail.index===undefined||tail.index<head[0].length)throw Error('JSON_REPAIR_FENCE')
    const innerStart=start+head[0].length,innerEnd=start+tail.index
    edit('single_code_fence',start,innerStart-start,'');edit('single_code_fence',innerEnd,end-innerEnd,'')
    start=innerStart;end=innerEnd
  }
  let p=start
  const fail=(label:string):never=>{throw Error('JSON_REPAIR_'+label+' at '+p)}
  const skip=()=>{while(p<end&&whitespace(raw[p]))p++}
  const valueStart=(c:string|undefined)=>!!c&&/^[{"[tfn\-0-9]$/.test(c)
  const string=(key=false):string=>{
    const from=p;if(raw[p++]!=='"')return fail('STRING_REQUIRED')
    while(p<end){
      const c=raw[p++]!
      if(c==='"'){
        if(key)return JSON.parse(raw.slice(from,p)) as string
        return ''
      }
      if(c==='\\'){
        const e=raw[p++]
        if(e==='u'){
          if(!/^[0-9a-fA-F]{4}$/.test(raw.slice(p,p+4))||p+4>end)return fail('UNICODE_ESCAPE')
          p+=4
        }else if(e===undefined||!['"','\\','/','b','f','n','r','t'].includes(e))return fail('INVALID_ESCAPE')
      }else if(c.charCodeAt(0)<32){
        if(key||!['\r','\n','\t'].includes(c))return fail('CONTROL_CHARACTER')
        edit('literal_control',p-1,1,c==='\r'?'\\r':c==='\n'?'\\n':'\\t')
      }
    }
    return fail('UNTERMINATED_STRING')
  }
  function value(depth:number):void{
    if(depth>MAX_DEPTH)fail('DEPTH');skip()
    if(p>=end)fail('TRUNCATED')
    const c=raw[p]
    if(c==='{'){container(true,depth+1);return}
    if(c==='['){container(false,depth+1);return}
    if(c==='"'){string();return}
    const literal=raw.slice(p,end).match(/^(true|false|null)/)
    if(literal){p+=literal[0].length;return}
    const num=raw.slice(p,end).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)
    if(num&&Number.isFinite(Number(num[0]))){p+=num[0].length;return}
    fail('VALUE_REQUIRED')
  }
  function container(isObject:boolean,depth:number):void{
    if(depth>MAX_DEPTH)fail('DEPTH')
    const close=isObject?'}':']';p++;skip()
    if(raw[p]===close){p++;return}
    const keys=new Set<string>()
    while(p<end){
      if(isObject){
        if(raw[p]!=='"')fail('KEY_REQUIRED')
        const key=string(true)
        if(keys.has(key)||['__proto__','prototype','constructor'].includes(key))fail('DUPLICATE_OR_UNSAFE_KEY')
        keys.add(key);skip()
        // Missing colon or a key/value is ambiguous, so never infer it.
        if(raw[p++]!==':')fail('COLON_REQUIRED')
      }
      value(depth);const afterValue=p;skip()
      if(raw[p]===close){p++;return}
      if(raw[p]===','){
        const comma=p++;skip()
        if(raw[p]===close){edit('trailing_comma',comma,1,'');p++;return}
        continue
      }
      // Insert only between complete lexical tokens, not within adjacent strings or numbers.
      // Whitespace or a closed compound value demonstrates a clear lexical boundary.
      if((p>afterValue||['}',']'].includes(raw[afterValue-1]??''))&&(isObject?raw[p]==='"':valueStart(raw[p]))){
        edit('missing_comma',afterValue,0,',');continue
      }
      fail(p>=end?'TRUNCATED':'DELIMITER_REQUIRED')
    }
    fail('TRUNCATED')
  }
  skip();if(raw[p]!=='{'&&raw[p]!=='[')fail('TOP_LEVEL_REQUIRED')
  value(0);skip();if(p!==end)fail('EXTRA_CONTENT')
  const ordered=[...edits].sort((a,b)=>b.offset-a.offset)
  let text=raw
  for(const e of ordered)text=text.slice(0,e.offset)+e.insert+text.slice(e.offset+e.deleteCount)
  // JSON.parse validates every repaired token, and the caller must validate its domain schema.
  const parsed:unknown=JSON.parse(text)
  return {value:parsed,text,edits:[...edits].sort((a,b)=>a.offset-b.offset),originalSha256:sha(raw),repairedSha256:sha(text)}
}
