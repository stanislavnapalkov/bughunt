import {mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createCipheriv,randomBytes} from 'node:crypto';
import {pinnedFetch,targetUrl,redact,safeUrl} from './policy.mjs';
import {launchBrowser,closeBrowser} from './browser-options.mjs';
import {checkpointWriter,bounded} from './checkpoints.mjs';
export async function execute(job,dir,key,signal,dependencies){
 const began=Date.now(),viewport=job.device==='mobile'?{width:390,height:844}:job.device==='tablet'?{width:820,height:1180}:{width:1440,height:900};
 const observations=[],artifacts=[],timeline=[];
 const report={methodology:'bughunt-browser/0.3.3',browser:job.browser,browserVersion:'pending',os:process.platform,device:job.device,viewport,colorScheme:job.colorScheme,partial:true,observations,artifacts,reproducibility:[],timeline,limitations:['One read-only rendered page per attempt; no forms, login or transactions.','Synthetic viewport; WebKit is not real Safari/device certification.','Pinned HTTP interception alters performance and sessions; timings are not Core Web Vitals.','Automatic accessibility checks do not establish WCAG conformance.','Blocked requests are scanner restrictions, not confirmed website defects. Pending or blocked images require review.','Video is reduced to at most 800 × 600; screenshots retain the configured viewport.','Only finished artifacts are available. Video and trace can be missing after forced termination.','Free runner evidence is ephemeral; download it before sleep or restart.']};
 const write=checkpointWriter(dir,key);let phase='starting',attemptNumber=0;
 async function checkpoint(){report.progress={phase,attempt:attemptNumber,startedAt:new Date(began).toISOString(),updatedAt:new Date().toISOString(),elapsedMs:Date.now()-began};for(const o of observations)if(o.status==='running')o.durationMs=Date.now()-Date.parse(o.startedAt);const checks=observations.flatMap(o=>o.checks||[]);report.reproducibility=[...new Set(checks.map(c=>c.id))].map(id=>({id,failures:checks.filter(c=>c.id===id&&!c.pass).length,attempted:checks.filter(c=>c.id===id).length,completed:observations.filter(o=>o.status==='complete').length}));await write(report);}
 async function stage(name){phase=name;timeline.push({phase:name,attempt:attemptNumber,at:new Date().toISOString()});await checkpoint();}
 await stage('launch-browser');
 const {chromium,firefox,webkit}=dependencies?.browsers||await import('playwright');const AxeBuilder=dependencies?.AxeBuilder||(await import('@axe-core/playwright')).default;
 const browser=await launchBrowser({chromium,firefox,webkit}[job.browser],job.browser);
 signal.addEventListener('abort',()=>void browser.close(),{once:true});const scratch=join(dir,'working');await mkdir(scratch,{recursive:true,mode:0o700});
 report.browserVersion=browser.version();
 const heartbeat=setInterval(()=>void checkpoint().catch(()=>{}),5000);
 async function save(name,bytes,mime){if(!bytes.length)throw Error('Artifact is empty');if(bytes.length>64_000_000)throw Error('Artifact size limit exceeded');const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);const encrypted=Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);await writeFile(join(dir,name+'.enc'),encrypted,{mode:0o600});artifacts.push({name,mime,bytes:bytes.length});await checkpoint();}
 try{for(let attempt=1;attempt<=job.repeats;attempt++){
 attemptNumber=attempt;await stage('create-context');
 if(signal.aborted)throw Error('Cancelled');const start=Date.now(),network=[],consoleEvents=[],pageErrors=[];let requestCount=0,totalBytes=0;
 const context=await browser.newContext({viewport,colorScheme:job.colorScheme,serviceWorkers:'block',acceptDownloads:false,permissions:[],recordVideo:{dir:scratch,size:{width:Math.min(viewport.width,800),height:Math.min(viewport.height,600)}},...(job.browser==='chromium'?{isMobile:job.device==='mobile',hasTouch:job.device!=='desktop'}:{})});
 await context.routeWebSocket('**/*',route=>route.close());
 await context.addInitScript(()=>{Object.defineProperty(window,'RTCPeerConnection',{value:undefined});Object.defineProperty(window,'webkitRTCPeerConnection',{value:undefined});});
 await context.route('**/*',async route=>{const request=route.request(),url=request.url();try{if(++requestCount>150)throw Error('Request budget exceeded');const target=targetUrl(url);if(request.isNavigationRequest()&&target.origin!==new URL(job.url).origin)throw Error('Cross-origin navigation blocked');const r=await pinnedFetch(url,{method:request.method(),headers:request.headers(),signal});totalBytes+=r.body.length;if(totalBytes>25_000_000)throw Error('Page byte budget exceeded');if(network.length<150)network.push({url:safeUrl(url),method:request.method(),status:r.status,bytes:r.body.length});await route.fulfill(r);}catch(e){if(network.length<150)network.push({url:safeUrl(url),method:request.method(),blocked:redact(e.message)});await route.abort('blockedbyclient').catch(()=>{});}});
 await context.tracing.start({screenshots:true,snapshots:true,sources:false});const page=await context.newPage();page.setDefaultTimeout(8000);page.setDefaultNavigationTimeout(30000);page.on('dialog',dialog=>void dialog.dismiss());page.on('popup',p=>void p.close());
 page.on('console',msg=>{if(consoleEvents.length<80&&['error','warning'].includes(msg.type()))consoleEvents.push({type:msg.type(),text:redact(msg.text())})});page.on('pageerror',e=>{if(pageErrors.length<30)pageErrors.push(redact(e.message))});
 let observation={attempt,url:job.url,startedAt:new Date().toISOString(),status:'running',checks:[],network,console:consoleEvents,pageErrors};observations.push(observation);
 try{await stage('navigation');const response=await page.goto(job.url,{waitUntil:'domcontentloaded'});await page.waitForLoadState('load',{timeout:5000}).catch(()=>{});
 observation.checks=[{id:'http',pass:!!response&&response.status()>=200&&response.status()<400}];observation.httpStatus=response?.status()||0;observation.finalUrl=safeUrl(page.url());
 const stageErrors=[];
 async function inspect(name,task){await stage(name);try{await task()}catch(e){stageErrors.push({phase:name,error:redact(e.message)});}await checkpoint();}
 await inspect('screenshot',async()=>{await save(`attempt-${attempt}.png`,await page.screenshot({fullPage:false,timeout:10000}), 'image/png')});
 await inspect('dom-checks',async()=>{
 const dom=await bounded(()=>page.evaluate(()=>({title:document.title,lang:document.documentElement.lang,overflow:document.documentElement.scrollWidth>innerWidth+1,brokenImages:[...document.images].filter(i=>i.complete&&i.naturalWidth===0&&!!i.currentSrc).slice(0,20).map(i=>i.currentSrc),pendingImages:[...document.images].filter(i=>!i.complete).length,h1:document.querySelectorAll('h1').length,timings:performance.getEntriesByType('navigation').map(n=>({domContentLoaded:n.domContentLoadedEventEnd,load:n.loadEventEnd,responseStart:n.responseStart}))})),10000,'DOM inspection');
 dom.brokenImages=dom.brokenImages.map(safeUrl);observation.dom=dom;
 observation.checks.push({id:'title',pass:!!dom.title.trim()},{id:'language',pass:!!dom.lang.trim()},{id:'horizontal-overflow',pass:!dom.overflow});
 // A policy-blocked resource is not evidence of a website defect.
 const blockedImages=new Set(network.filter(n=>n.blocked).map(n=>n.url));
 const failedImages=dom.brokenImages.filter(url=>!blockedImages.has(url));
 observation.imageReview={failedImages,blockedImages:dom.brokenImages.filter(url=>blockedImages.has(url)),pending:dom.pendingImages};
 if(failedImages.length)observation.checks.push({id:'broken-images',pass:false});
 else if(!observation.imageReview.blockedImages.length&&!dom.pendingImages)observation.checks.push({id:'broken-images',pass:true});
 });
 await inspect('accessibility',async()=>{
 const axe=await bounded(()=>new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze(),30000,'Accessibility audit');
 observation.accessibility={violations:axe.violations.slice(0,50).map(v=>({id:v.id,impact:v.impact,description:v.description,helpUrl:v.helpUrl,tags:v.tags,nodes:v.nodes.slice(0,10).map(n=>({target:n.target,html:redact(n.html),failureSummary:redact(n.failureSummary||'')}))})),incomplete:axe.incomplete.slice(0,50).map(v=>({id:v.id,description:v.description})),passes:axe.passes.length};
 observation.checks.push({id:'axe',pass:axe.violations.length===0});
 });
 observation.checks.push({id:'uncaught-js',pass:pageErrors.length===0});
 observation.stageErrors=stageErrors;observation.status=stageErrors.length?'partial':'complete';
 if(stageErrors.length){observation.failedPhase=stageErrors[0].phase;observation.error=stageErrors.map(e=>`${e.phase}: ${e.error}`).join('; ');}
 }catch(e){observation.error=redact(e.message);observation.failedPhase=phase;observation.status='partial';}
 await checkpoint();await stage('finalize-evidence');
 const video=page.video();const trace=join(scratch,`trace-${attempt}.zip`);let traceReady=false,videoReady=false;await bounded(()=>context.tracing.stop({path:trace}),10000,'Trace finalization').then(()=>{traceReady=true}).catch(e=>{observation.traceError=redact(e.message)});
 await bounded(()=>context.close(),10000,'Context close').then(()=>{videoReady=true}).catch(e=>{observation.videoError=redact(e.message)});
 if(traceReady)try{await save(`trace-${attempt}.zip`,await readFile(trace),'application/zip')}catch{}
 if(video&&videoReady){try{await save(`video-${attempt}.webm`,await readFile(await bounded(()=>video.path(),5000,'Video finalization')),'video/webm')}catch{}}
 observation.durationMs=Date.now()-start;await checkpoint();
 }}finally{clearInterval(heartbeat);await stage('close-browser');await bounded(()=>closeBrowser(browser),10000,'Browser close').catch(()=>{});await rm(scratch,{recursive:true,force:true});}
 report.partial=observations.length!==job.repeats||observations.some(o=>o.status!=='complete');await stage('finished');return report;
}
