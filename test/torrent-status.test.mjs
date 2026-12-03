import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTorrentStatus} from '../lib/torrent-status.mjs';
import {configureLan,LIVE_PLAYLIST} from '../lib/lan.mjs';
import {createNeonServer} from '../lib/server.mjs';
import {scheduleAt} from '../schedule.mjs';

function response({ok=true,status=200,json,setCookie}={}){
  return {
    ok,status,
    headers:{get:name=>name.toLowerCase()==='set-cookie'?(setCookie??null):null},
    json:async()=>json,
  };
}

function scriptedFetch(handlers){
  const calls=[];
  const fetchImpl=async(url,init)=>{
    calls.push({url,init});
    const handler=handlers.shift();
    if(!handler)throw new Error('unexpected fetch: '+url);
    return typeof handler==='function'?handler({url,init}):handler;
  };
  return {calls,fetchImpl};
}

const roots=['D:\\Media\\Incoming','D:\\Media\\Films'];

test('returns disabled without contacting qBittorrent when the feature is off',async()=>{
  const {calls,fetchImpl}=scriptedFetch([]);
  const status=createTorrentStatus({config:{enabled:false,url:'http://127.0.0.1:8080'},saveRoots:roots,fetchImpl});
  assert.deepEqual(await status.status(),{available:false,reason:'disabled'});
  assert.equal(calls.length,0);
});

test('skips login entirely when no credentials are configured (localhost bypass)',async()=>{
  const {calls,fetchImpl}=scriptedFetch([
    response({json:[{name:'a',progress:0.5,state:'downloading',dlspeed:1024,eta:120,num_seeds:3,save_path:'D:\\Media\\Incoming\\a'}]}),
  ]);
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080',username:'',passwordEnv:'NOPE'},env:{},saveRoots:roots,fetchImpl});
  const result=await status.status();
  assert.equal(result.available,true);
  assert.equal(result.torrents.length,1);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://127.0.0.1:8080/api/v2/torrents/info');
});

test('logs in, filters by save path and maps only safe public fields',async()=>{
  const torrents=[
    {name:'Gossip Girl S03',progress:0.75,state:'downloading',dlspeed:2048000,eta:600,num_seeds:12,save_path:'D:\\Media\\Incoming\\Gossip Girl S03',tracker:'udp://tracker.example:80',hash:'deadbeef',content_path:'D:\\Media\\Incoming\\Gossip Girl S03',magnet_uri:'magnet:?xt=urn:btih:deadbeef'},
    {name:'A Film',progress:1,state:'uploading',dlspeed:0,eta:0,num_seeds:0,save_path:'D:\\Media\\Films\\A Film',tracker:'x',hash:'x'},
    {name:'Unrelated',progress:0.1,state:'downloading',dlspeed:1,eta:1,num_seeds:1,save_path:'D:\\Other\\Unrelated',tracker:'x',hash:'x'},
    {name:'Paused',progress:0.4,state:'pausedDL',dlspeed:0,eta:0,num_seeds:5,save_path:'D:\\Media\\Incoming\\Paused'},
    {name:'Stalled',progress:0.4,state:'stalledDL',dlspeed:0,eta:86400,num_seeds:0,save_path:'D:\\Media\\Incoming\\Stalled'},
  ];
  const {calls,fetchImpl}=scriptedFetch([
    response({setCookie:'SID=abc123; HttpOnly; path=/'}),
    response({json:torrents}),
  ]);
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080',username:'admin',passwordEnv:'PASS'},env:{PASS:'secret'},saveRoots:roots,fetchImpl});
  const result=await status.status();
  assert.equal(result.available,true);
  assert.equal(result.torrents.length,4,'unrelated save path is dropped');
  const byName=Object.fromEntries(result.torrents.map(t=>[t.name,t]));
  assert.deepEqual(byName['Gossip Girl S03'],{name:'Gossip Girl S03',progress:75,state:'downloading',speed:2048000,eta:600,seeds:12,folder:'Gossip Girl S03'});
  assert.deepEqual(byName['A Film'],{name:'A Film',progress:100,state:'complete',speed:0,eta:0,seeds:0,folder:'A Film'});
  assert.deepEqual(byName['Paused'],{name:'Paused',progress:40,state:'paused',speed:0,eta:0,seeds:5,folder:'Paused'});
  assert.deepEqual(byName['Stalled'],{name:'Stalled',progress:40,state:'stalled',speed:0,eta:86400,seeds:0,folder:'Stalled'});
  for(const torrent of result.torrents)for(const key of Object.keys(torrent))assert.ok(!['tracker','hash','magnet_uri','save_path','content_path'].includes(key),key);
  assert.equal(calls[0].url,'http://127.0.0.1:8080/api/v2/auth/login');
  assert.equal(calls[0].init.method,'POST');
  assert.match(calls[0].init.body,/username=admin/);
  assert.match(calls[0].init.body,/password=secret/);
  assert.equal(calls[1].url,'http://127.0.0.1:8080/api/v2/torrents/info');
  assert.equal(calls[1].init.headers.Cookie,'SID=abc123');
});

test('reports unauthorized when qBittorrent rejects the login',async()=>{
  const {fetchImpl}=scriptedFetch([response({ok:false,status:403,json:'Fails.'})]);
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080',username:'u',passwordEnv:'P'},env:{P:'w'},saveRoots:roots,fetchImpl});
  assert.deepEqual(await status.status(),{available:false,reason:'unauthorized'});
});

test('reports unreachable, warns once per interval and caches the failure',async()=>{
  const warns=[];
  const logger={warn:event=>warns.push(event)};
  let clock=0;
  const fetchImpl=async()=>{throw new Error('ECONNREFUSED');};
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080'},saveRoots:roots,fetchImpl,logger,now:()=>clock});
  assert.deepEqual(await status.status(),{available:false,reason:'unreachable'});
  assert.equal(warns.length,1);
  await status.status();
  assert.equal(warns.length,1,'cached failure does not warn again');
  clock+=11*60*1000;
  assert.deepEqual(await status.status(),{available:false,reason:'unreachable'});
  assert.equal(warns.length,2);
});

test('caches successful results for 10 seconds',async()=>{
  let calls=0,clock=0;
  const fetchImpl=async()=>{calls++;return response({json:[{name:'a',progress:0.1,state:'downloading',dlspeed:0,eta:0,num_seeds:0,save_path:'D:\\Media\\Films\\a'}]});};
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080'},saveRoots:['D:\\Media\\Films'],fetchImpl,now:()=>clock});
  await status.status();await status.status();
  assert.equal(calls,1);
  clock+=9_000;await status.status();assert.equal(calls,1);
  clock+=2_000;await status.status();assert.equal(calls,2);
});

test('the torrents endpoint stays localhost-only (a LAN peer is rejected)',()=>{
  const lan=configureLan({enabled:true});
  const get={socket:{remoteAddress:'192.0.2.23',localAddress:'192.0.2.105'},headers:{host:'192.0.2.105:8787'},method:'GET'};
  assert.equal(lan.allowsRequest(get,'/api/torrents',8787),false);
  assert.equal(lan.allowsRequest(get,LIVE_PLAYLIST,8787),true,'live stays open to LAN for contrast');
});

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'neon-torrent-'));await mkdir(path.join(root,'public','art'),{recursive:true});
  await writeFile(path.join(root,'public','index.html'),'<!doctype html><title>NEON</title>');
  const media=path.join(root,'sample.mp4');await writeFile(media,'0123456789abcdef');
  const ep=[1,2,3].map(n=>({id:String(n).padStart(3,'0'),number:n,episode:n,title:`Episode ${n}`,season:1,showId:'totally-spies',showTitle:'Тотали Спайс!',duration:60,audioTracks:1,audio:[{index:0,language:'rus',title:'Track 1'}],size:16,mtime:1,file:media}));
  const state={clock:Date.now(),revision:1},epoch=Date.now()-10000;
  const plan={enabledShows:['totally-spies'],episodesPerShow:2,pending:null,revision:1};
  const channel={getPlan:async()=>plan,getSchedule:async({count=8}={})=>({...scheduleAt(ep,epoch,state.clock,count),revision:state.revision,timeZone:'Europe/Rome'}),updatePlan:async body=>({...plan,pending:body})};
  const transcoder={prepare:async()=>({status:'ready',progress:100}),cachedFile:async()=>media,pin:()=>{let done=false;return()=>{if(!done){done=true;}};},publicStatus:()=>({jobs:[],running:0,queued:0,cache:{usedBytes:1,maxBytes:2,files:1}}),close:async()=>{},retry:async()=>({status:'queued'})};
  const library={getEpisodes:()=>ep,publicSummary:()=>({shows:[],totals:{},scan:{status:'idle'},revision:1}),scan:()=>({status:'running'}),approve:async()=>({approvedCount:3})};
  const logger={info(){},warn(){},error(){},close:async()=>{}};
  const app=await createNeonServer({root,config:{port:0},library,channel,transcoder,logger,autoScan:false,autoPlayout:false});
  const url=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  return url;
}

test('the endpoint answers the disabled payload when no qBittorrent is configured',async t=>{
  const url=await fixture(t);
  const res=await fetch(url+'/api/torrents');
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{available:false,reason:'disabled'});
});

test('keeps the timeout active until the response body is fully read',async()=>{
  const fetchImpl=async(_url,init)=>({
    ok:true,
    status:200,
    json:()=>new Promise((_resolve,reject)=>{
      init.signal.addEventListener('abort',()=>reject(new Error('aborted body read')));
    }),
  });
  const status=createTorrentStatus({config:{enabled:true,url:'http://127.0.0.1:8080'},saveRoots:roots,fetchImpl,timeoutMs:20});
  const result=await status.status();
  assert.equal(result.available,false);
  assert.equal(result.reason,'unreachable');
});
