import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createNeonServer} from './lib/server.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
async function loadConfig(){
  try{return JSON.parse(await readFile(path.join(root,'config.json'),'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;return JSON.parse(await readFile(path.join(root,'config.example.json'),'utf8'));}
}
const config=await loadConfig();
if(process.env.NEON_PORT?.trim())config.port=Number(process.env.NEON_PORT);
import {acquireLock,lockPathFor} from './lib/library-lock.mjs';
let app,lock;
try{
  // Prove ownership of state and cache BEFORE any initialization or cache cleanup.
  const stateRoot=process.env.NEON_STATE_ROOT||root;
  try{lock=await acquireLock(lockPathFor(stateRoot));}
  catch(error){if(error.code==='ELOCKED')throw new Error(`NEON TV уже запущен${error.pid?` (pid ${error.pid})`:''}: состояние и кэш заняты другим процессом.`);throw error;}
  process.on('exit',()=>lock.releaseSync());
  app=await createNeonServer({root,config,stateRoot:process.env.NEON_STATE_ROOT||root,cacheDir:process.env.NEON_CACHE_DIR||undefined,autoScan:process.env.NEON_NO_SCAN!=='1'});
  const url=await app.listen();
  console.log(`NEON TV ${url}`);
  if(process.env.NEON_PID_FILE)await writeFile(process.env.NEON_PID_FILE,String(process.pid));
}catch(error){console.error(error.code==='EADDRINUSE'?'NEON TV уже запущен на этом порту.':error.message);await app?.close();lock?.releaseSync();process.exitCode=1;}
let stopping=false;
async function shutdown(){if(stopping)return;stopping=true;try{await app?.close();}catch(error){console.error(error.message);process.exitCode=1;}lock?.releaseSync();}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
