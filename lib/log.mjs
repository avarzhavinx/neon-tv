import {mkdir,appendFile,stat,rename} from 'node:fs/promises';
import path from 'node:path';

export function createLogger(directory,{maxBytes=2*1024*1024}={}){
  let pending=Promise.resolve(),ready=false;
  const file=path.join(directory,'channel.log');
  function write(level,event,details){
    const entry={time:new Date().toISOString(),level,event,...(details===undefined?{}:{details:details instanceof Error?{message:details.message,code:details.code}:details})};
    pending=pending.then(async()=>{
      if(!ready){await mkdir(directory,{recursive:true});ready=true;}
      if((await stat(file).catch(()=>({size:0}))).size>maxBytes){
        for(let i=2;i>=0;i--){const from=i?file+'.'+i:file;await rename(from,file+'.'+(i+1)).catch(error=>{if(error.code!=='ENOENT'&&error.code!=='EEXIST')throw error;});}
      }
      await appendFile(file,JSON.stringify(entry)+'\n','utf8');
    }).catch(error=>console.error('NEON log:',error.message));
    if(level==='error')console.error(event,details instanceof Error?details.message:'');
  }
  return {info:(event,details)=>write('info',event,details),warn:(event,details)=>write('warn',event,details),error:(event,details)=>write('error',event,details),close:()=>pending};
}
