import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {acquireLock,lockPathFor} from './lib/library-lock.mjs';
import {runStandaloneScan} from './lib/library-shared.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
let config;
try{config=JSON.parse(await readFile(path.join(root,'config.json'),'utf8'));}
catch(error){if(error.code!=='ENOENT')throw error;config=JSON.parse(await readFile(path.join(root,'config.example.json'),'utf8'));}
const stateRoot=process.env.NEON_STATE_ROOT||root;
let lock;
try{lock=await acquireLock(lockPathFor(stateRoot));}
catch(error){
  if(error.code!=='ELOCKED')throw error;
  console.error(`NEON TV уже запущен${error.pid?` (pid ${error.pid})`:''}: сканирование через CLI отключено, чтобы не затирать каталог. Запустите проверку медиатеки из пульта или остановите станцию.`);
  process.exit(1);
}
process.on('exit',()=>lock.releaseSync());
try{console.log(JSON.stringify(await runStandaloneScan(config,{root:stateRoot,verifiedMediaFile:path.join(root,'data','verified-media.json'),mediaExclusionsFile:path.join(root,'data','media-exclusions.json')}),null,2));}finally{await lock.release();}
