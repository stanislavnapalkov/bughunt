import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {execute} from './engine.mjs';
const dir=process.argv[2],job=JSON.parse(await readFile(join(dir,'job.json'),'utf8')),controller=new AbortController();process.on('SIGTERM',()=>controller.abort());
try{await execute(job,dir,Buffer.from(process.env.ARTIFACT_KEY,'hex'),controller.signal);process.send?.({ok:true},()=>process.exit(0));}catch(e){process.send?.({ok:false,error:String(e.message).slice(0,300)},()=>process.exit(1))}
