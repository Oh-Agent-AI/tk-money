import {_electron} from 'playwright-core'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const out=mkdtempSync(join(tmpdir(),'dual-dsh-ui-'))
const entry=process.env.ADE_DUAL_DSH_EXTERNAL_ENTRY
if(!entry)throw Error('Provide authorized QA external DSH entry')
const app=await _electron.launch({executablePath:process.env.ADE_DSH_UI_ELECTRON||undefined,args:[process.cwd(),'--user-data-dir='+join(out,'profile')],env:{...process.env,NODE_ENV:'production'},timeout:90000})
try{
 const page=await app.firstWindow();await page.setViewportSize({width:1440,height:1000})
 await page.waitForFunction(()=>Boolean(window.ade?.runtimes),null,{timeout:90000});console.log('APP_READY')
 await page.getByRole('button',{name:/CLI:.*可用/}).click({timeout:30000})
 const builtin=page.getByTestId('runtime-setup-card-cli_dsh'), external=page.getByTestId('runtime-setup-card-cli_dsh_external')
 await builtin.waitFor({timeout:90000});await external.waitFor();console.log('CARDS_VISIBLE')
 const dismissWizard=async()=>{const w=page.getByTestId('runtime-onboarding-wizard'); if(await w.isVisible().catch(()=>false)){await w.getByRole('button',{name:'稍后配置'}).click(); await w.waitFor({state:'hidden'})}}
 await dismissWizard()
 assert.equal(await builtin.getByTestId('binary-path-input-cli_dsh').count(),0)
 await external.getByTestId('binary-path-input-cli_dsh_external').fill(entry)
 await external.getByRole('button',{name:'保存并检测'}).click()
 await external.getByText(/外部 DSH · 使用外部配置和登录/).waitFor({timeout:90000});console.log('EXTERNAL_CONFIGURED')
 await builtin.scrollIntoViewIfNeeded();await builtin.screenshot({path:join(out,'dsh-bundled-card.png')})
 await external.scrollIntoViewIfNeeded();await external.screenshot({path:join(out,'dsh-external-card.png')})
 await page.getByRole('button',{name:'关闭设置窗口'}).click()
 const project=await page.evaluate(()=>window.ade.projects.create({name:'双 DSH 选择验收',category:'社区'}));await page.reload();await page.waitForFunction(()=>Boolean(window.ade?.runtimes));await dismissWizard()
 const nav=page.getByTestId('nav-project-group')
 if (await nav.isVisible()) await nav.click()
 const proj=page.getByText('双 DSH 选择验收',{exact:true}).first()
 if(await proj.isVisible({timeout:3000}))await proj.click();await dismissWizard()
 const switcher=page.getByTestId('team-manager-engine-switcher')
 await switcher.waitFor({timeout:30000});await switcher.click()
 const menu=page.getByRole('listbox').last()
 await menu.getByText('DSH · 内置',{exact:true}).waitFor()
 await menu.getByText('DSH · 外置',{exact:true}).waitFor()
 await menu.screenshot({path:join(out,'dual-dsh-picker.png')})
 for (const [label,id] of [['DSH · 内置','cli_dsh'],['DSH · 外置','cli_dsh_external']]){
   if(!(await menu.isVisible()))await switcher.click()
   const option=menu.getByRole('option',{name:new RegExp(label)})
   await option.click()
   await page.waitForFunction(async ({projectId,id})=>(await window.ade.runtimes.getBindings(projectId)).some(b=>b.role==='coordinator'&&b.runtimeId===id),{projectId:project.id,id},{timeout:30000})
 }
 writeFileSync(join(out,'ui-receipt.json'),JSON.stringify({builtinCard:true,externalCard:true,builtinBinaryPathHidden:true,bothSelectable:true,bothBindingsPersisted:true,projectId:project.id},null,2))
 console.log('DUAL DSH UI PASS',out)
}finally{await app.close()}
