import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import {createNeonServer} from '../lib/server.mjs';
import {scheduleAt} from '../schedule.mjs';

const BIG_JS='export const x = "'+'neon '.repeat(2000)+'";\n';
async function fixture(t,{schedule=null,planPatch=null,prepare=null,jobs=[]}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'neon-hard-'));await mkdir(path.join(root,'public','art'),{recursive:true});
  for(const [name,body] of Object.entries({'index.html':'<!doctype html><title>NEON</title>','not-found.html':'<h1>404</h1>','show.html':'<title>s</title>','home.js':BIG_JS,'style.css':'body{color:red}'.repeat(100)}))await writeFile(path.join(root,'public',name),body);
  await writeFile(path.join(root,'public','art','totally-spies.jpg'),Buffer.from([0xff,0xd8,0xff,0xd9]));
  const media=path.join(root,'sample.mp4');await writeFile(media,Buffer.alloc(16*1024*1024,7));
  const ep=[1,2,3].map(n=>({id:String(n).padStart(3,'0'),number:n,episode:n,title:`Episode ${n}`,season:1,showId:'totally-spies',showTitle:'Тотали Спайс!',duration:60,audioTracks:1,audio:[{index:0,language:'rus',title:'Track 1'}],size:16,mtime:1,file:media}));
  const state={clock:Date.now(),revision:1},epoch=Date.now()-10000;
  const counters={prepared:[],pins:0,scheduleCalls:0};
  const plan={enabledShows:['totally-spies'],episodesPerShow:2,pending:null,revision:1};
  const channel={getPlan:async()=>plan,getSchedule:async({count=8}={})=>{counters.scheduleCalls++;const now=state.clock;const base=schedule?schedule({now,count}):scheduleAt(ep,epoch,now,count);return{...base,revision:state.revision,timeZone:'Europe/Rome'};},updatePlan:async body=>planPatch?planPatch(body):({...plan,pending:body})};
  const transcoder={prepare:async(episode,track=0)=>{if(prepare)await prepare(episode,track);counters.prepared.push(`${episode.id}/${track}`);return{status:'ready',progress:100};},cachedFile:async()=>media,pin:()=>{counters.pins++;let done=false;return()=>{if(!done){done=true;counters.pins--;}};},setProtectedKeys(){},publicStatus:()=>({jobs,running:0,queued:0,cache:{usedBytes:1,maxBytes:2,files:1},metrics:{encodes:3,cacheHits:1,cacheMisses:1,cacheHitRate:0.5}}),close:async()=>{},retry:async()=>({status:'queued'})};
  const library={getEpisodes:()=>ep,publicSummary:()=>({shows:[],totals:{},scan:{status:'idle'},revision:1}),scan:()=>({status:'running'}),approve:async()=>({approvedCount:3})};
  const logger={info(){},warn(){},error(){},close:async()=>{}};
  const app=await createNeonServer({root,config:{port:0},library,channel,transcoder,logger,autoScan:false,autoPlayout:false});const url=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  return{app,url,counters,state,plan,port:new URL(url).port};
}
const session=async url=>{const res=await fetch(url+'/api/session');const {csrfToken}=await res.json();return{'X-Neon-Token':csrfToken,'Cookie':res.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json'};};
const raw=(url,{method='GET',pathname='/',headers={},chunks=null}={})=>new Promise((resolve,reject)=>{
  const u=new URL(url);
  const req=http.request({host:u.hostname,port:u.port,method,path:pathname,headers,agent:false},res=>{const parts=[];res.on('data',c=>parts.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));});
  req.on('error',reject);
  if(chunks){(async()=>{for(const c of chunks){if(!req.write(c))await new Promise(r=>req.once('drain',r));}req.end();})().catch(()=>{});}else req.end();
});

test('foreign origin, foreign port, bad Host and same-site fetches are rejected on API reads',async t=>{
  const {url,port}=await fixture(t);
  for(const api of ['/api/health','/api/programme?hours=168','/api/schedule','/api/on-air','/api/jobs','/api/prepare/001/0']){
    assert.equal((await fetch(url+api,{headers:{Origin:'http://localhost:9'}})).status,403,api+' origin port');
    assert.equal((await fetch(url+api,{headers:{Origin:'https://evil.example'}})).status,403,api+' origin site');
    assert.equal((await raw(url,{pathname:api,headers:{'Sec-Fetch-Site':'same-site'}})).status,403,api+' same-site');
    assert.equal((await raw(url,{pathname:api,headers:{'Sec-Fetch-Site':'cross-site'}})).status,403,api+' cross-site');
    assert.equal((await raw(url,{pathname:api,headers:{Host:`127.0.0.1:${Number(port)+1}`}})).status,403,api+' host port');
    assert.equal((await raw(url,{pathname:api,headers:{Host:'evil.example'}})).status,403,api+' host name');
  }
  assert.equal((await raw(url,{pathname:'/api/health',headers:{'Sec-Fetch-Site':'same-origin'}})).status,200);
});

test('traversal and malformed paths never reach the filesystem',async t=>{
  const {url}=await fixture(t);
  for(const p of ['/art/..%2f..%2fpackage.jpg','/art/../index.html','/%2e%2e/%2e%2e/etc/passwd','/media/..%2f..%2fx/0','/media/001/0/../../x','/shows/..%2fx','/api/shows/..%2f..%2fx','/../lib/server.mjs','/constructor','/__proto__','/data/library.json']){
    const res=await raw(url,{pathname:p,headers:{Accept:'application/json'}});
    assert.ok([400,404].includes(res.status),`${p} -> ${res.status}`);
    assert.ok(!res.body.toString().includes('createNeonServer'));
  }
});

test('chunked request bodies over the limit are rejected without buffering them all',async t=>{
  const {url,counters}=await fixture(t);const headers=await session(url);
  const chunks=Array.from({length:40},()=>Buffer.alloc(1024,0x20));
  const res=await raw(url,{method:'POST',pathname:'/api/library/scan',headers:{...headers,'Transfer-Encoding':'chunked'},chunks});
  assert.equal(res.status,413);
  const ok=await raw(url,{method:'POST',pathname:'/api/library/scan',headers:{...headers,'Transfer-Encoding':'chunked'},chunks:[Buffer.from('{}')]});
  assert.equal(ok.status,202);void counters;
});

test('mutation queue is bounded and answers 429 when full',async t=>{
  let release;const gate=new Promise(r=>{release=r;});
  const {url}=await fixture(t,{planPatch:async()=>{await gate;return{ok:true};}});
  const headers=await session(url);
  const send=()=>fetch(url+'/api/channel',{method:'PATCH',headers,body:JSON.stringify({enabledShows:['totally-spies'],episodesPerShow:2})});
  const calls=Array.from({length:14},send);
  await new Promise(r=>setTimeout(r,300));release();
  const statuses=(await Promise.all(calls)).map(r=>r.status);
  assert.equal(statuses.filter(s=>s===202).length,8);
  assert.equal(statuses.filter(s=>s===429).length,6);
  assert.equal((await send()).status,202,'queue drains after the backlog completes');
});

test('storage and re-approval errors map to distinct statuses',async t=>{
  const storage=Object.assign(new Error('EACCES: C:\\secret\\channel.json'),{code:'STORAGE_ERROR'});
  const {url}=await fixture(t,{planPatch:async()=>{throw storage;},prepare:async()=>{throw Object.assign(new Error('Внешняя дорожка изменилась, требуется повторное одобрение.'),{code:'REAPPROVAL_REQUIRED'});}});
  const headers=await session(url);
  const patch=await fetch(url+'/api/channel',{method:'PATCH',headers,body:JSON.stringify({enabledShows:['totally-spies']})});
  const body=await patch.json();assert.equal(patch.status,500);assert.equal(body.code,'STORAGE_ERROR');assert.match(body.error,/сохранить/);assert.ok(!JSON.stringify(body).includes('secret'));
  const playback=await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:'{}'});const pb=await playback.json();assert.equal(playback.status,409);assert.equal(pb.code,'REAPPROVAL_REQUIRED');
});

test('passive reads enqueue no transcoding; GET prepare is limited to the current and next episode',async t=>{
  const {url,counters}=await fixture(t);
  for(const p of ['/api/schedule','/api/schedule?count=5','/api/programme?hours=168','/api/health','/api/on-air','/api/jobs','/api/shows/totally-spies','/api/shows/totally-spies/episodes'])assert.equal((await fetch(url+p)).status,200,p);
  assert.deepEqual(counters.prepared,[],'no ffmpeg job from passive GETs');
  assert.equal((await fetch(url+'/api/prepare/001/0')).status,200);
  assert.equal((await fetch(url+'/api/prepare/002/0')).status,200);
  const far=await fetch(url+'/api/prepare/003/0');assert.equal(far.status,403);assert.equal((await far.json()).code,'NOT_ON_AIR');
  assert.equal((await fetch(url+'/api/prepare/nope/0')).status,404);
  assert.deepEqual(counters.prepared,['001/0','002/0']);
  assert.equal((await fetch(url+'/api/prepare/003/0',{method:'HEAD'})).status,200,'HEAD stays a cache probe');
  assert.deepEqual(counters.prepared,['001/0','002/0']);
});

test('unchanged forecast revalidates with 304 and changes when the schedule does',async t=>{
  const {url,state}=await fixture(t);
  const first=await fetch(url+'/api/programme?hours=168');const etag=first.headers.get('etag');const body=await first.json();
  assert.ok(etag&&first.headers.get('x-neon-now'));assert.equal(first.headers.get('cache-control'),'no-store');assert.ok(body.upcoming.length>0);
  state.clock+=3000;
  const again=await fetch(url+'/api/programme?hours=168',{headers:{'If-None-Match':etag}});
  assert.equal(again.status,304);assert.equal(await again.text(),'');assert.equal(again.headers.get('etag'),etag);assert.equal(again.headers.get('x-neon-now'),String(state.clock));
  assert.equal((await fetch(url+'/api/programme?hours=168',{headers:{'If-None-Match':'W/"other", '+etag}})).status,304);
  state.revision=2;
  const changed=await fetch(url+'/api/programme?hours=168',{headers:{'If-None-Match':etag}});assert.equal(changed.status,200);assert.notEqual(changed.headers.get('etag'),etag);
  assert.equal((await fetch(url+'/api/programme?hours=168',{method:'HEAD',headers:{'If-None-Match':changed.headers.get('etag')}})).status,304);
});

test('a long bumper with no current episode works on every endpoint and exposes nextStartsAt',async t=>{
  const resumeAt=Date.now()+3*3600000;
  const schedule=({now})=>({now,current:null,phase:'bumper',offset:0,upcoming:[{id:'002',showId:'totally-spies',showTitle:'Тотали Спайс!',title:'Episode 2',duration:60,start:resumeAt,end:resumeAt+60000},{id:'003',showId:'totally-spies',title:'Episode 3',duration:60,start:resumeAt+60000,end:resumeAt+120000}]});
  const {url,counters}=await fixture(t,{schedule});
  const sched=await (await fetch(url+'/api/schedule')).json();assert.equal(sched.current,null);assert.equal(sched.media.status,'bumper');assert.equal(sched.nextStartsAt,resumeAt);assert.deepEqual(sched.audio,[]);
  const pb=await (await fetch(url+'/api/playback?track=1')).json();assert.equal(pb.current,null);assert.equal(pb.media.status,'bumper');assert.equal(pb.nextStartsAt,resumeAt);assert.equal(pb.selectedTrack,0);
  const air=await (await fetch(url+'/api/on-air')).json();assert.equal(air.current,null);assert.equal(air.nextStartsAt,resumeAt);
  const prog=await (await fetch(url+'/api/programme?hours=168')).json();assert.equal(prog.nextStartsAt,resumeAt);
  assert.equal((await fetch(url+'/api/health')).status,200);
  assert.equal((await fetch(url+'/api/shows/totally-spies')).status,200);
  assert.equal((await fetch(url+'/api/prepare/001/0')).status,403);
  assert.ok(!counters.prepared.includes('001/0'));
  const empty=await fetch(url+'/api/playback',{method:'HEAD'});assert.equal(empty.status,200);
});

test('queue status exposes transcoder metrics and resolves job titles without copying the library',async t=>{
  const {url}=await fixture(t,{jobs:[{id:'001',track:0,status:'encoding',progress:5,attempts:1}]});
  const jobs=await (await fetch(url+'/api/jobs')).json();
  assert.equal(jobs.metrics.encodes,3);assert.equal(jobs.jobs[0].title,'Episode 1');
  const health=await (await fetch(url+'/api/health')).json();assert.equal(health.media.metrics.cacheHitRate,0.5);
  assert.deepEqual(health.hls,{state:'idle',ready:false,segments:0,lastSegmentAt:null,slate:null,lanEnabled:false});
});

test('static assets: validators, compression, revalidated art, security headers and HEAD',async t=>{
  const {url}=await fixture(t);
  assert.equal((await raw(url,{pathname:'/app.js'})).status,404);
  const plain=await raw(url,{pathname:'/home.js'});assert.equal(plain.status,200);assert.equal(plain.headers['cache-control'],'no-cache');assert.ok(plain.headers.etag);assert.equal(plain.headers['content-encoding'],undefined);assert.equal(plain.headers.vary,'Accept-Encoding');
  const gz=await raw(url,{pathname:'/home.js',headers:{'Accept-Encoding':'gzip'}});assert.equal(gz.headers['content-encoding'],'gzip');assert.equal(zlib.gunzipSync(gz.body).toString(),BIG_JS);assert.ok(gz.body.length<BIG_JS.length/4);
  const br=await raw(url,{pathname:'/home.js',headers:{'Accept-Encoding':'gzip, br'}});assert.equal(br.headers['content-encoding'],'br');assert.equal(zlib.brotliDecompressSync(br.body).toString(),BIG_JS);
  assert.notEqual(br.headers.etag,gz.headers.etag);
  assert.equal((await raw(url,{pathname:'/home.js',headers:{'Accept-Encoding':'br','If-None-Match':br.headers.etag}})).status,304);
  assert.equal((await raw(url,{pathname:'/home.js',headers:{'If-None-Match':plain.headers.etag}})).status,304);
  const nope=await raw(url,{pathname:'/home.js',headers:{'Accept-Encoding':'br;q=0, gzip;q=0'}});assert.equal(nope.headers['content-encoding'],undefined);
  const head=await raw(url,{method:'HEAD',pathname:'/home.js',headers:{'Accept-Encoding':'gzip'}});assert.equal(head.status,200);assert.equal(head.body.length,0);assert.equal(Number(head.headers['content-length']),gz.body.length);
  const art=await raw(url,{pathname:'/art/totally-spies.jpg'});assert.equal(art.headers['cache-control'],'no-cache');assert.ok(art.headers.etag);assert.equal(art.headers['content-encoding'],undefined);
  assert.equal((await raw(url,{pathname:'/art/totally-spies.jpg',headers:{'If-None-Match':art.headers.etag}})).status,304);
  const range=await raw(url,{pathname:'/art/totally-spies.jpg',headers:{Range:'bytes=1-2'}});assert.equal(range.status,206);assert.equal(range.headers['content-range'],'bytes 1-2/4');
  assert.equal((await raw(url,{pathname:'/art/totally-spies.jpg',headers:{Range:'bytes=9-'}})).status,416);
  const csp=plain.headers['content-security-policy'];assert.match(csp,/default-src 'self'/);assert.match(csp,/frame-ancestors 'none'/);
  assert.equal(plain.headers['x-content-type-options'],'nosniff');assert.equal(plain.headers['referrer-policy'],'no-referrer');assert.equal(plain.headers['x-frame-options'],'DENY');
  const html=await raw(url,{pathname:'/',headers:{Accept:'text/html'}});assert.equal(html.headers['cache-control'],'no-cache');
});

test('an aborted media stream releases its cache pin',async t=>{
  const {url,counters}=await fixture(t);
  await new Promise((resolve,reject)=>{
    const u=new URL(url);const req=http.get({host:u.hostname,port:u.port,path:'/media/001/0',agent:false},res=>{
      assert.equal(res.statusCode,200);res.once('data',()=>{assert.equal(counters.pins,1);req.destroy();resolve();});
    });req.on('error',e=>{if(e.code!=='ECONNRESET')reject(e);});
  });
  for(let i=0;i<100&&counters.pins>0;i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(counters.pins,0);
});

test('SSE announces a forecast change when the schedule revision moves',async t=>{
  const {url,state}=await fixture(t);
  const u=new URL(url);let text='';
  const req=http.get({host:u.hostname,port:u.port,path:'/api/events',agent:false},res=>{res.setEncoding('utf8');res.on('data',c=>{text+=c;});});
  t.after(()=>req.destroy());
  for(let i=0;i<100&&!text.includes('event: state');i++)await new Promise(r=>setTimeout(r,50));
  await new Promise(r=>setTimeout(r,2300));state.revision=5;
  for(let i=0;i<200&&!text.includes('event: forecast');i++)await new Promise(r=>setTimeout(r,50));
  assert.match(text,/event: forecast\ndata: \{"token":"5:/);
});
