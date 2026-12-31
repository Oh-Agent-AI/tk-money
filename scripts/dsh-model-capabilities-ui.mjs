import { _electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
const root=process.cwd(), out=mkdtempSync(join(tmpdir(),'oaw-dsh-ui-'))
mkdirSync(out,{recursive:true})
const app=await _electron.launch({executablePath:process.env.ADE_DSH_UI_ELECTRON || undefined,args:[root,'--user-data-dir='+join(out,'profile')],env:{...process.env,NODE_ENV:'production'},timeout:90000})
try {
 const page=await app.firstWindow()
 await page.setViewportSize({width:1360,height:960})
 await page.waitForFunction(()=>Boolean(window.ade?.dsh),null,{timeout:90000})
 const open=async()=>{
   await page.getByRole('button',{name:/CLI:.*可用/}).click({timeout:30000})
   await page.getByRole('button',{name:'密钥',exact:true}).click()
   await page.getByTestId('dsh-model-capabilities').waitFor()
 }
 await open()
 await page.getByTestId('dsh-base-url-input').fill('http://192.168.3.2:8080')
 await page.getByTestId('dsh-model-add').click()
 await page.getByLabel('模型 ID 1',{exact:true}).fill('qwen4-35b-a3b-compact')
 await page.getByTestId('dsh-model-save').click()
 await page.getByText('模型配置已保存；请结束运行中的任务并重启应用，使全部 DSH 会话使用新配置。',{exact:true}).waitFor()
 const saved=await page.evaluate(()=>window.ade.dsh.getProviderConfig())
 assert.equal(saved.models[0].contextWindow,262144);assert.equal(saved.models[0].maxTokens,8192);assert.equal(saved.models[0].headroomTokens,16384);assert.equal(saved.models[0].thresholdRatio,.8)
 assert.equal(saved.defaultModel,'qwen4-35b-a3b-compact')
 await page.getByRole('button',{name:'关闭设置窗口'}).click()
 await open()
 assert.equal(await page.getByLabel('模型 ID 1',{exact:true}).inputValue(),'qwen4-35b-a3b-compact')
 const invalid=await page.evaluate(async ()=>{try{await window.ade.dsh.updateProviderConfig({baseUrl:'http://192.168.3.2:8080',capabilities:{models:[{id:'bad',contextWindow:4096,maxTokens:4096,headroomTokens:4096,thresholdRatio:.8}],defaultModel:'bad'}});return false}catch{return true}})
 assert.equal(invalid,true)
 const area=page.getByTestId('dsh-base-url-card')
 await area.scrollIntoViewIfNeeded()
 await area.screenshot({path:join(out,'dsh-model-settings.png')})
 const patch=JSON.parse(readFileSync(join(out,'profile','ade-data','dsh','oh-agent-model-capabilities.json'),'utf8'))
 assert.equal(patch[0].config.models[0].contextWindow,262144)
 await page.getByTestId('dsh-base-url-reset').click()
 await page.getByText('已恢复官方地址与原生模型配置；请重启应用。',{exact:true}).waitFor()
 const restored=await page.evaluate(()=>window.ade.dsh.getProviderConfig())
 assert.equal(restored.models.length,0);assert.equal(restored.baseUrl,'')
 writeFileSync(join(out,'ui-receipt.json'),JSON.stringify({saved,reloaded:true,invalidRejected:invalid,restored,screenshot:'dsh-model-settings.png'},null,2))
 console.log('UI SAVE/RELOAD/INVALID/RESET PASS', out)
} finally { await app.close() }
