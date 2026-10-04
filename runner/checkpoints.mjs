import {readFile,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
export function checkpointWriter(dir,key){
 let pending=Promise.resolve();
 return report=>{
  const bytes=Buffer.from(JSON.stringify(report));
  if(bytes.length>700000)throw Error('Report exceeded storage limit');
  pending=pending.catch(()=>{}).then(async()=>{
   const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
   const encrypted=Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
   await writeFile(join(dir,'checkpoint.tmp'),encrypted,{mode:0o600});
   await rename(join(dir,'checkpoint.tmp'),join(dir,'report.enc'));
  });
  return pending;
 };
}
export async function readCheckpoint(dir,key){
 try{const bytes=await readFile(join(dir,'report.enc')),d=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));d.setAuthTag(bytes.subarray(-16));return JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]).toString());}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function reportForJob(report,job){
 if(!report)return null;
 const terminal=['failed','cancelled','completed'].includes(job.status);
 return {...report,partial:job.status!=='completed'||!!report.partial,execution:{status:job.status,error:job.error||null,startedAt:job.startedAt,finishedAt:job.finishedAt||null},progress:report.progress?{...report.progress,elapsedMs:Math.max(0,Date.parse(job.finishedAt||new Date().toISOString())-Date.parse(job.startedAt)),stopped:terminal}:undefined};
}
export async function bounded(task,ms,label){
 let timer;try{return await Promise.race([Promise.resolve().then(task),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(`${label} exceeded ${ms/1000} second timeout`)),ms)})]);}finally{clearTimeout(timer);}
}
