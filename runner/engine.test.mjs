import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execute} from './engine.mjs';
async function run({domError=false,axeError=false,blockedImage=false}={}){
 const dir=await mkdtemp(join(tmpdir(),'bughunt-engine-test-'));const calls=[],events={};let routeHandler;
 const page={setDefaultTimeout(){},setDefaultNavigationTimeout(){},on(n,f){events[n]=f},url:()=> 'https://sample.org/',video:()=>null,
 goto:async()=>{if(blockedImage)await routeHandler({request:()=>({url:()=> 'https://sample.org/image?token=private',method:()=> 'GET',isNavigationRequest:()=>false}),abort:async()=>{}});return {status:()=>200}},waitForLoadState:async()=>{},
 screenshot:async()=>{calls.push('screenshot');return Buffer.from('mock image')},evaluate:async()=>{calls.push('dom');if(domError)throw Error('DOM unavailable');return {title:'Fixture',lang:'en',overflow:false,brokenImages:blockedImage?['https://sample.org/image?token=private']:[],pendingImages:0}}};
 const context={routeWebSocket:async()=>{},addInitScript:async()=>{},route:async(_,f)=>{routeHandler=f},tracing:{start:async()=>{},stop:async({path})=>writeFile(path,'mock trace')},newPage:async()=>page,close:async()=>{}};
 const browser={version:()=> 'test',newContext:async()=>context,close:async()=>{}};
 class AxeBuilder{withTags(){return this}async analyze(){calls.push('axe');if(axeError)throw Error('Axe unavailable');return {violations:[],incomplete:[],passes:[]}}}
 try{const report=await execute({url:'https://sample.org/',device:'desktop',browser:'chromium',colorScheme:'light',repeats:1},dir,randomBytes(32),new AbortController().signal,{browsers:{chromium:{launch:async()=>browser}},AxeBuilder});return {report,calls,events};}finally{await rm(dir,{recursive:true,force:true})}
}
test('DOM failure preserves screenshot and continues accessibility without claiming DOM passes',async()=>{const {report,calls,events}=await run({domError:true});assert.deepEqual(calls,['screenshot','dom','axe']);assert.equal(report.partial,true);assert.ok(report.artifacts.some(a=>a.name.endsWith('.png')));assert.ok(report.observations[0].checks.some(c=>c.id==='axe'));assert.ok(!report.observations[0].checks.some(c=>c.id==='title'));assert.ok(events.popup)});
test('accessibility failure preserves earlier assertions and marks report partial',async()=>{const {report}=await run({axeError:true});assert.equal(report.partial,true);assert.ok(report.observations[0].checks.some(c=>c.id==='title'&&c.pass));assert.ok(!report.observations[0].checks.some(c=>c.id==='axe'))});
test('policy-blocked image is review evidence, not a failed website assertion',async()=>{const {report}=await run({blockedImage:true});assert.equal(report.partial,false);assert.equal(report.observations[0].imageReview.blockedImages.length,1);assert.ok(!report.observations[0].checks.some(c=>c.id==='broken-images'));assert.ok(!JSON.stringify(report).includes('token=private'))});
