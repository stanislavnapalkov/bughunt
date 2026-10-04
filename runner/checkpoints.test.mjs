import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {checkpointWriter,readCheckpoint,reportForJob,bounded} from './checkpoints.mjs';
test('atomic encrypted checkpoints survive timeout; partial artifacts remain listed',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bughunt-checkpoint-')),key=randomBytes(32);
 try{const write=checkpointWriter(dir,key);const r={partial:true,progress:{phase:'accessibility'},observations:[{checks:[{id:'title',pass:true}]}],artifacts:[{name:'attempt-1.png'}]};
 await Promise.all([write({...r,progress:{phase:'navigation'}}),write(r)]);
 await assert.rejects(bounded(()=>new Promise(()=>{}),20,'audit'),/timeout/);
 const saved=await readCheckpoint(dir,key);assert.equal(saved.progress.phase,'accessibility');assert.equal(saved.observations[0].checks.length,1);assert.equal(saved.artifacts.length,1);
 assert.equal((await readFile(join(dir,'report.enc'))).includes(Buffer.from('accessibility')),false);
 const failed=reportForJob(saved,{status:'failed',error:'timeout',startedAt:'2026-10-04T00:00:00Z',finishedAt:'2026-10-04T00:03:00Z'});
 assert.equal(failed.partial,true);assert.equal(failed.progress.elapsedMs,180000);assert.equal(failed.execution.error,'timeout');
 for(const status of ['cancelled','failed'])assert.equal(reportForJob(saved,{status,startedAt:new Date().toISOString()}).artifacts.length,1);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('missing checkpoint is explicit; corrupted encryption is not silently treated as empty',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bughunt-checkpoint-')),key=randomBytes(32);
 try{assert.equal(await readCheckpoint(dir,key),null);await checkpointWriter(dir,key)({partial:false});await assert.rejects(readCheckpoint(dir,randomBytes(32)));assert.equal(reportForJob({partial:false},{status:'completed',startedAt:new Date().toISOString()}).partial,false);}finally{await rm(dir,{recursive:true,force:true});}
});
test('a killed worker leaves its last durable checkpoint readable',async()=>{
 const {spawn}=await import('node:child_process');const {once}=await import('node:events');
 const dir=await mkdtemp(join(tmpdir(),'bughunt-kill-')),key=randomBytes(32);
 const source=`import {checkpointWriter} from ${JSON.stringify(new URL('./checkpoints.mjs',import.meta.url).href)};await checkpointWriter(process.env.CHECKPOINT_DIR,Buffer.from(process.env.CHECKPOINT_KEY,'hex'))({partial:true,progress:{phase:'accessibility'},observations:[{checks:[{id:'http',pass:true}]}],artifacts:[]});process.send('saved');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',source],{env:{...process.env,CHECKPOINT_DIR:dir,CHECKPOINT_KEY:key.toString('hex')},stdio:['ignore','ignore','inherit','ipc']});
 try{await once(child,'message');const exit=once(child,'exit');child.kill('SIGKILL');await exit;const saved=await readCheckpoint(dir,key);assert.equal(saved.progress.phase,'accessibility');assert.equal(saved.observations[0].checks[0].pass,true);}finally{child.kill('SIGKILL');await rm(dir,{recursive:true,force:true});}
});
