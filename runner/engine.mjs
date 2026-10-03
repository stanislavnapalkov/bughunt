import {mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createCipheriv,randomBytes} from 'node:crypto';
import {pinnedFetch,targetUrl,redact,safeUrl} from './policy.mjs';
import {launchBrowser,closeBrowser} from './browser-options.mjs';
export async function execute(job,dir,key,signal){
 const {chromium,firefox,webkit}=await import('playwright');const {default:AxeBuilder}=await import('@axe-core/playwright');
 const browser=await launchBrowser({chromium,firefox,webkit}[job.browser],job.browser);
 signal.addEventListener('abort',()=>void browser.close(),{once:true});const scratch=join(dir,'working');await mkdir(scratch,{recursive:true,mode:0o700});
 const viewport=job.device==='mobile'?{width:390,height:844}:job.device==='tablet'?{width:820,height:1180}:{width:1440,height:900};
 const observations=[],artifacts=[];
 async function save(name,bytes,mime){if(bytes.length>64_000_000)throw Error('Artifact size limit exceeded');const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);const encrypted=Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);await writeFile(join(dir,name+'.enc'),encrypted,{mode:0o600});artifacts.push({name,mime,bytes:bytes.length});}
 try{for(let attempt=1;attempt<=job.repeats;attempt++){
 if(signal.aborted)throw Error('Cancelled');const start=Date.now(),network=[],consoleEvents=[],pageErrors=[];let requestCount=0,totalBytes=0;
 const context=await browser.newContext({viewport,colorScheme:job.colorScheme,serviceWorkers:'block',acceptDownloads:false,permissions:[],recordVideo:{dir:scratch,size:viewport},...(job.browser==='chromium'?{isMobile:job.device==='mobile',hasTouch:job.device!=='desktop'}:{})});
 await context.routeWebSocket('**/*',route=>route.close());
 await context.addInitScript(()=>{Object.defineProperty(window,'RTCPeerConnection',{value:undefined});Object.defineProperty(window,'webkitRTCPeerConnection',{value:undefined});});
 await context.route('**/*',async route=>{const request=route.request(),url=request.url();try{if(++requestCount>150)throw Error('Request budget exceeded');const target=targetUrl(url);if(request.isNavigationRequest()&&target.origin!==new URL(job.url).origin)throw Error('Cross-origin navigation blocked');const r=await pinnedFetch(url,{method:request.method(),headers:request.headers(),signal});totalBytes+=r.body.length;if(totalBytes>25_000_000)throw Error('Page byte budget exceeded');if(network.length<150)network.push({url:safeUrl(url),method:request.method(),status:r.status,bytes:r.body.length});await route.fulfill(r);}catch(e){if(network.length<150)network.push({url:safeUrl(url),method:request.method(),blocked:redact(e.message)});await route.abort('blockedbyclient').catch(()=>{});}});
 await context.tracing.start({screenshots:true,snapshots:true,sources:false});const page=await context.newPage();page.setDefaultTimeout(8000);page.setDefaultNavigationTimeout(30000);page.on('dialog',dialog=>void dialog.dismiss());context.on('page',p=>{if(p!==page)void p.close()});
 page.on('console',msg=>{if(consoleEvents.length<80&&['error','warning'].includes(msg.type()))consoleEvents.push({type:msg.type(),text:redact(msg.text())})});page.on('pageerror',e=>{if(pageErrors.length<30)pageErrors.push(redact(e.message))});
 let observation={attempt,url:job.url,startedAt:new Date().toISOString(),checks:[],network,console:consoleEvents,pageErrors};
 try{const response=await page.goto(job.url,{waitUntil:'domcontentloaded'});await page.waitForLoadState('load',{timeout:5000}).catch(()=>{});
 const dom=await page.evaluate(()=>({title:document.title,lang:document.documentElement.lang,overflow:document.documentElement.scrollWidth>innerWidth+1,brokenImages:[...document.images].filter(i=>i.complete&&i.naturalWidth===0).slice(0,20).map(i=>i.currentSrc),h1:document.querySelectorAll('h1').length,timings:performance.getEntriesByType('navigation').map(n=>({domContentLoaded:n.domContentLoadedEventEnd,load:n.loadEventEnd,responseStart:n.responseStart}))}));
 const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
 observation={...observation,finalUrl:safeUrl(page.url()),httpStatus:response?.status()||0,dom,accessibility:{violations:axe.violations.slice(0,50).map(v=>({id:v.id,impact:v.impact,description:v.description,helpUrl:v.helpUrl,tags:v.tags,nodes:v.nodes.slice(0,10).map(n=>({target:n.target,html:redact(n.html),failureSummary:redact(n.failureSummary||'')}))})),incomplete:axe.incomplete.slice(0,50).map(v=>({id:v.id,description:v.description})),passes:axe.passes.length},checks:[{id:'http',pass:!!response&&response.status()<400},{id:'title',pass:!!dom.title.trim()},{id:'language',pass:!!dom.lang.trim()},{id:'horizontal-overflow',pass:!dom.overflow},{id:'broken-images',pass:dom.brokenImages.length===0},{id:'uncaught-js',pass:pageErrors.length===0},{id:'axe',pass:axe.violations.length===0}]};
 await save(`attempt-${attempt}.png`,await page.screenshot({fullPage:false}), 'image/png');
 }catch(e){observation.error=redact(e.message)}
 const video=page.video();const trace=join(scratch,`trace-${attempt}.zip`);await context.tracing.stop({path:trace}).catch(()=>{});await context.close();
 try{await save(`trace-${attempt}.zip`,await readFile(trace),'application/zip')}catch{}
 if(video){try{await save(`video-${attempt}.webm`,await readFile(await video.path()),'video/webm')}catch{}}
 observation.durationMs=Date.now()-start;observations.push(observation);
 }}finally{await closeBrowser(browser);await rm(scratch,{recursive:true,force:true});}
 const counts={};for(const r of observations)for(const c of r.checks||[])if(!c.pass)counts[c.id]=(counts[c.id]||0)+1;
 return {methodology:'bughunt-browser/0.3',browser:job.browser,browserVersion:browser.version(),os:process.platform,device:job.device,viewport,colorScheme:job.colorScheme,observations,artifacts,reproducibility:Object.entries(counts).map(([id,failures])=>({id,failures,attempted:job.repeats,completed:observations.filter(o=>!o.error).length})),limitations:['Synthetic viewport, not a real device or Safari certification.','No forms, authentication, payment or destructive actions. POST and WebSockets are blocked.','Pinned HTTP interception changes performance and session behavior. Timing is not Core Web Vitals.','Automated accessibility findings require human review; no conformance claim.','Trace and video may contain page content. Artifacts are private, encrypted at rest and expire after 24 hours.']};
}
