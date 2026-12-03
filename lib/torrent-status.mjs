// Read-only adapter for the qBittorrent Web API v2. It only lists downloads that land
// in NEON's incoming folders; it never pauses, adds, removes or otherwise changes torrents.
// The password is read from an environment variable named by config.passwordEnv and is
// never stored in files or written to logs.

const DOWNLOADING=new Set(['downloading','forceddl','queueddl','checkingdl','metadl','allocating','moving','checkingresumedata']);
const COMPLETE=new Set(['uploading','forcedup','queuedup','stalledup','checkingup','pausedup']);
const PAUSED=new Set(['pauseddl']);
const STALLED=new Set(['stalleddl','error','missingfiles']);

function normalizePath(value){
  return String(value??'').replace(/\//g,'\\').replace(/[\\]+$/g,'').toLowerCase();
}

function folderName(value){
  const p=String(value??'').replace(/\//g,'\\').replace(/[\\]+$/g,'');
  if(!p)return '';
  const parts=p.split('\\').filter(Boolean);
  return parts[parts.length-1]||'';
}

function isRelevant(torrent,roots){
  if(!roots.length)return true;
  const save=normalizePath(torrent.save_path??torrent.content_path??'');
  if(!save)return false;
  return roots.some(root=>{
    const r=normalizePath(root);
    return r&&(save===r||save.startsWith(r+'\\'));
  });
}

function mapState(raw,progress){
  if(progress>=100)return 'complete';
  const state=String(raw??'').toLowerCase();
  if(PAUSED.has(state))return 'paused';
  if(STALLED.has(state))return 'stalled';
  if(DOWNLOADING.has(state))return 'downloading';
  if(COMPLETE.has(state))return 'complete';
  return 'stalled';
}

function clampProgress(value){
  const progress=Number(value??0);
  if(!Number.isFinite(progress))return 0;
  return Math.max(0,Math.min(100,Math.round(progress*100)));
}

function mapTorrent(torrent){
  const progress=clampProgress(torrent.progress);
  return {
    name:String(torrent.name??''),
    progress,
    state:mapState(torrent.state,progress),
    speed:Math.max(0,Math.round(Number(torrent.dlspeed??0)||0)),
    eta:Math.max(0,Math.round(Number(torrent.eta??0)||0)),
    seeds:Math.max(0,Math.round(Number(torrent.num_seeds??torrent.num_complete??0)||0)),
    folder:folderName(torrent.save_path??torrent.content_path??''),
  };
}

function sidFrom(response){
  const header=response?.headers?.get?.('set-cookie');
  const match=String(header??'').match(/SID=([^;\s]+)/i);
  return match?`SID=${match[1]}`:'';
}

export function createTorrentStatus({
  config={},saveRoots=[],fetchImpl=fetch,logger,env=process.env,now=Date.now,
  cacheMs=10_000,timeoutMs=3_000,warnIntervalMs=10*60*1000,
}={}){
  const base=String(config.url??'').replace(/\/+$/,'');
  let cache=null,lastWarnAt=-Infinity;

  function warnOnce(event,error){
    const at=now();
    if(at-lastWarnAt<warnIntervalMs)return;
    lastWarnAt=at;
    logger?.warn?.(event,error instanceof Error?error:new Error(String(error)));
  }

  function request(pathname,{method='GET',cookie,form,signal}={}){
    const headers={...(cookie?{Cookie:cookie}:{}),...(form?{'Content-Type':'application/x-www-form-urlencoded'}:{})};
    return fetchImpl(base+pathname,{method,headers,body:form?form.toString():undefined,signal});
  }

  async function refresh(){
    if(!base)return{available:false,reason:'unconfigured'};
    const password=config.passwordEnv?String(env?.[config.passwordEnv]??''):'';
    const username=String(config.username??'');
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),timeoutMs);
    if(timer.unref)timer.unref();
    try{
      let cookie='';
      if(username||password){
        const login=await request('/api/v2/auth/login',{method:'POST',form:new URLSearchParams({username,password}),signal:controller.signal});
        if(!login.ok)return{available:false,reason:'unauthorized'};
        cookie=sidFrom(login);
      }
      const info=await request('/api/v2/torrents/info',{cookie,signal:controller.signal});
      if(!info.ok)return{available:false,reason:info.status===403?'unauthorized':'unreachable'};
      const all=await info.json();
      const torrents=(Array.isArray(all)?all:[]).filter(t=>isRelevant(t,saveRoots)).map(mapTorrent);
      return{available:true,torrents};
    }catch(error){
      warnOnce('torrent.status.unreachable',error);
      return{available:false,reason:'unreachable'};
    }finally{
      clearTimeout(timer);
    }
  }

  async function status(){
    if(config.enabled!==true)return{available:false,reason:'disabled'};
    const at=now();
    if(cache&&at-cache.at<cacheMs)return cache.value;
    const value=await refresh();
    cache={at:now(),value};
    return value;
  }

  return{status,refresh};
}
