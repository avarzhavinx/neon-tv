import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNeonServer} from '../lib/server.mjs';
import {configureLan} from '../lib/lan.mjs';

const ROME_DAY_MS = 86_400_000;

async function fixture(t,{clock=()=>Date.now(),archiveSchedule=null}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'neon-archive-'));
  await mkdir(path.join(root,'public','art'),{recursive:true});
  await writeFile(path.join(root,'public','index.html'),'<!doctype html><title>NEON</title>');
  await writeFile(path.join(root,'public','not-found.html'),'<h1>404</h1>');
  await writeFile(path.join(root,'public','archive.html'),'<!doctype html><title>Архив</title>');
  await writeFile(path.join(root,'public','archive.js'),'export const x=1;');
  await writeFile(path.join(root,'public','archive.css'),'body{}');
  const ep=[{id:'001',number:1,episode:1,title:'Episode 1',season:1,showId:'totally-spies',showTitle:'Тотали Спайс!',duration:60,audioTracks:1,audio:[{index:0,language:'rus',title:'Track 1'}],file:'x',size:1,mtime:1}];
  const plan={enabledShows:['totally-spies'],episodesPerShow:2,pending:null,revision:1};
  const channel={
    state:plan,now:clock,
    getPlan:async()=>plan,
    getSchedule:async({count=8,now,hours}={})=>{
      if(archiveSchedule)return archiveSchedule({count,now,hours});
      return {now:now??clock(),timeZone:'Europe/Rome',current:null,upcoming:[]};
    },
    annotateAirings:s=>s,
    updatePlan:async()=>({...plan}),
  };
  const transcoder={prepare:async()=>({status:'ready',progress:100}),cachedFile:async()=>null,pin:()=>()=>{},setProtectedKeys(){},publicStatus:()=>({jobs:[],running:0,queued:0,cache:{usedBytes:1,maxBytes:2,files:0}}),close:async()=>{},retry:async()=>({status:'queued'})};
  const library={getEpisodes:()=>ep,publicSummary:()=>({shows:[],totals:{},scan:{status:'idle'},revision:1}),scan:()=>({status:'running'}),approve:async()=>({approvedCount:1})};
  const logger={info(){},warn(){},error(){},close:async()=>{}};
  const app=await createNeonServer({root,config:{port:0},library,channel,transcoder,logger,autoScan:false,autoPlayout:false});
  const url=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  return {url};
}

test('archive validates the last-14-days window and defaults to yesterday',async t=>{
  const now=Date.parse('2026-12-02T15:00:00Z');
  const {url}=await fixture(t,{clock:()=>now});
  const dayStart=date=>Date.parse(`${date}T00:00:00Z`)-3600_000; // Europe/Rome is UTC+1 in December.

  const yesterday=await fetch(url+'/api/archive');
  assert.equal(yesterday.status,200);
  const defaultBody=await yesterday.json();
  assert.equal(defaultBody.day,'2026-12-01');
  assert.equal(defaultBody.dayStart,dayStart('2026-12-01'));
  assert.equal(defaultBody.until-defaultBody.dayStart,ROME_DAY_MS);

  for(const day of ['2026-12-01','2026-11-18']){
    const res=await fetch(url+`/api/archive?day=${day}`);
    assert.equal(res.status,200,day);
    const body=await res.json();
    assert.equal(body.day,day);
    assert.equal(body.dayStart,dayStart(day),day);
    assert.equal(body.until-body.dayStart,ROME_DAY_MS,day);
  }

  for(const day of ['2026-12-02','2026-11-17','2026-12-03','2026-13-45','2026-2-3','2026/12/02','02-12-2026','garbage','']){
    const res=await fetch(url+`/api/archive?day=${encodeURIComponent(day)}`);
    assert.equal(res.status,400,JSON.stringify(day));
  }
});

test('archive groups entries by Rome day, keeps midnight-spanning airings and sorts chronologically',async t=>{
  const now=Date.parse('2026-12-02T15:00:00Z');
  const mk=(id,start,end,premiere)=>({id,showId:'totally-spies',season:1,episode:1,title:`Episode ${id}`,duration:60,start,end,...(premiere===undefined?{}:{premiere})});
  const {url}=await fixture(t,{clock:()=>now,archiveSchedule:({now:start,hours})=>{
    if(start===undefined)return {now,timeZone:'Europe/Rome',current:null,upcoming:[]};
    const until=start+hours*3600_000;
    const before=mk('before',start-3600_000,start-1000);
    const spanStart=mk('span-start',start-1000,start+1000);
    const inside=mk('inside',start+3600_000,start+7200_000,true);
    const spanEnd=mk('span-end',start+23*3600_000,start+25*3600_000);
    const after=mk('after',until+1000,until+7200_000);
    return {now:start,timeZone:'Europe/Rome',current:null,upcoming:[before,spanStart,inside,spanEnd,after]};
  }});

  const res=await fetch(url+'/api/archive?day=2026-12-01');
  assert.equal(res.status,200);
  const body=await res.json();
  assert.deepEqual(body.entries.map(item=>item.id),['span-start','inside','span-end']);
  assert.equal(body.entries.find(item=>item.id==='inside').premiere,true);
  assert.ok(body.entries.every(item=>item.start<body.until&&item.end>body.dayStart));
});

test('archive returns an empty day when the schedule predates the channel epoch',async t=>{
  const now=Date.parse('2026-12-02T15:00:00Z');
  const {url}=await fixture(t,{clock:()=>now,archiveSchedule:({now:at})=>{
    if(at===undefined)return {now,timeZone:'Europe/Rome',current:null,upcoming:[]};
    throw new RangeError('now must be at or after epoch');
  }});
  const res=await fetch(url+'/api/archive?day=2026-11-18');
  assert.equal(res.status,200);
  const body=await res.json();
  assert.deepEqual(body.entries,[]);
});

test('archive is localhost-only and rejected on the LAN allowlist',()=>{
  const lan=configureLan({enabled:true,bind:'0.0.0.0'});
  const req={method:'GET',socket:{remoteAddress:'192.0.2.50',localAddress:'192.0.2.10'},headers:{host:'192.0.2.10:8787'}};
  assert.equal(lan.allowsRequest(req,'/api/archive',8787),false);
  assert.equal(lan.allowsRequest(req,'/live/neon.m3u8',8787),true,'control: live playlist stays open to LAN');
});

test('archive page and assets serve with correct content types',async t=>{
  const {url}=await fixture(t);
  const html=await fetch(url+'/archive',{headers:{Accept:'text/html'}});
  assert.equal(html.status,200);
  assert.match(html.headers.get('content-type'),/text\/html/);
  assert.equal((await fetch(url+'/archive.js')).headers.get('content-type'),'text/javascript; charset=utf-8');
  assert.equal((await fetch(url+'/archive.css')).headers.get('content-type'),'text/css; charset=utf-8');
});

test('archive reads the persisted airing log instead of recomputing the current grid',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'neon-archive-log-'));
  await mkdir(path.join(root,'public','art','films'),{recursive:true});
  await writeFile(path.join(root,'public','index.html'),'<title>NEON</title>');
  await writeFile(path.join(root,'public','not-found.html'),'<h1>404</h1>');
  await writeFile(path.join(root,'public','archive.html'),'<title>Архив</title>');
  await writeFile(path.join(root,'public','archive.js'),'export const x=1;');
  await writeFile(path.join(root,'public','archive.css'),'body{}');
  const now=Date.parse('2026-12-02T15:00:00Z');
  const dayStart=Date.parse('2026-12-01T00:00:00Z')-3600_000;
  const aired=[
    {id:'logged-1',showId:'totally-spies',showTitle:'Тотали Спайс!',season:1,episode:1,start:dayStart+1000,end:dayStart+2000},
    {id:'logged-2',showId:'totally-spies',showTitle:'Тотали Спайс!',season:1,episode:2,start:dayStart+3000,end:dayStart+4000},
  ];
  const plan={enabledShows:['totally-spies'],episodesPerShow:2,pending:null,revision:1};
  const channel={
    state:plan,now:()=>now,getPlan:async()=>plan,
    getSchedule:async()=>({now,timeZone:'Europe/Rome',current:null,upcoming:[]}),
    annotateAirings:s=>s,
    archiveEntries:(from,until)=>aired.filter(item=>item.start<until&&item.end>from),
    annotateArchive:entries=>entries.map(item=>({...item,premiere:item.episode===1})),
    updatePlan:async()=>({...plan}),
  };
  const transcoder={prepare:async()=>({status:'ready',progress:100}),cachedFile:async()=>null,pin:()=>()=>{},setProtectedKeys(){},publicStatus:()=>({jobs:[],running:0,queued:0,cache:{usedBytes:1,maxBytes:2,files:0}}),close:async()=>{},retry:async()=>({status:'queued'})};
  const library={getEpisodes:()=>[],publicSummary:()=>({shows:[],totals:{},scan:{status:'idle'},revision:1}),scan:()=>({status:'running'}),approve:async()=>({approvedCount:1})};
  const logger={info(){},warn(){},error(){},close:async()=>{}};
  const app=await createNeonServer({root,config:{port:0},library,channel,transcoder,logger,autoScan:false,autoPlayout:false});
  const url=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  const res=await fetch(url+'/api/archive?day=2026-12-01');
  assert.equal(res.status,200);
  const body=await res.json();
  assert.deepEqual(body.entries.map(item=>item.id),['logged-1','logged-2']);
  assert.equal(body.entries[0].premiere,true);
  assert.equal(body.entries[1].premiere,false);
});
