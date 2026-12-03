import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createNeonServer,VERSION} from '../lib/server.mjs';
import {parseRange,makeAccess} from '../lib/http.mjs';
import {scheduleAt} from '../schedule.mjs';
import {DaypartScheduler} from '../lib/dayparts.mjs';

const BIG_JS='export const x = "'+'neon '.repeat(2000)+'";\n';
async function fixture(t,{trackCount=1,phaseOverride=null,prepareStatus='ready',autoPlayout=false,clock=()=>Date.now(),programmeSchedule=null,archiveClip=null}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'neon-http-'));await mkdir(path.join(root,'public'));await mkdir(path.join(root,'public','art'));await mkdir(path.join(root,'public','art','v2'),{recursive:true});await writeFile(path.join(root,'public','index.html'),'<!doctype html><title>NEON</title>');
  for(const [name,body] of Object.entries({'collection.html':'<title>Collection</title>','show.html':'<title>Show</title>','portal.html':'<title>Portal</title>','not-found.html':'<!doctype html><title>Not found</title><h1>Страница не найдена</h1>','collection.js':'','collection.css':'','portal.css':'','portal.js':'','show.js':'','show-data.js':'','show.css':'','home.js':BIG_JS,'home.css':'','player.js':'','player.css':'','view-scope.js':'','playback-state.js':'','editorial-catalogue.js':''}))await writeFile(path.join(root,'public',name),body);
  for(const [name,body] of Object.entries({'teletext.html':'<title>Teletext</title>','today.html':'<title>Today</title>','teletext.js':'','today.js':'','portal-features.js':''}))await writeFile(path.join(root,'public',name),body);
  await writeFile(path.join(root,'public','art','totally-spies.jpg'),Buffer.from([0xff,0xd8,0xff,0xd9]));
  await writeFile(path.join(root,'public','art','v2','totally-spies-0123456789abcdef.jpg'),Buffer.from([0xff,0xd8,0xff,0xd9]));
  const media=path.join(root,'sample.mp4');await writeFile(media,'0123456789abcdef');
  const makeEp=(showId,showTitle,season,number)=>({id:showId==='totally-spies'?String(number).padStart(3,'0'):`${showId}-${season}-${String(number).padStart(3,'0')}`,number,episode:number,title:`Episode ${number}`,season,showId,showTitle,duration:60,audioTracks:trackCount,audio:Array.from({length:trackCount},(_,index)=>({index,streamIndex:index+20,language:index?'eng':'rus',title:`Track ${index+1}`,externalFile:path.join(root,`external-${index}.mka`)})),size:16,mtime:1,file:media});
  const ep=[1,2,3].map(n=>makeEp('totally-spies','Тотали Спайс!',1,n)).concat([1,2].map(n=>makeEp('happy-together','Счастливы вместе',1,n)),[1,2].map(n=>makeEp('gossip-girl','Сплетница',2,n)));
  const pending=makeEp('daria','Дарья',1,1);
  const counters={prepare:0,prepared:[],scan:0,approve:0,pins:0,protected:[],scheduleCounts:[]};
  const library={state:{revision:1},getEpisodes:({readyOnly=true}={})=>readyOnly?ep:[...ep,pending],publicSummary:()=>({shows:[{id:'totally-spies',title:'Тотали Спайс!',discoveredCount:3,readyCount:3}],totals:{readyCount:3,discoveredCount:3},scan:{status:'error',message:'C:\\private\\movie.mkv'},revision:1}),scan:()=>{counters.scan++;return{status:'running'};},approve:async()=>{counters.approve++;return{approvedCount:3};}};
  const plan={enabledShows:['totally-spies'],episodesPerShow:2,pending:null,revision:1};const epoch=clock()-10000;
  const channel={state:plan,now:clock,getPlan:async()=>plan,getSchedule:async({count=8,now=clock()}={})=>{counters.scheduleCounts.push(count);const schedule=programmeSchedule?programmeSchedule({now,count}):scheduleAt(ep,epoch,now,count);return{...schedule,...(phaseOverride?{phase:phaseOverride}:{}),revision:plan.revision,timeZone:'Europe/Rome'};},updatePlan:async body=>{if(!Array.isArray(body.enabledShows)||!body.enabledShows.length){const error=new Error();error.code='INVALID_PLAN';throw error;}return{...plan,pending:{...body,effectiveAt:clock()+50000}};}};
  const transcoder={prepare:async(episode,track=0,{priority=0}={})=>{counters.prepare++;counters.prepared.push({id:episode.id,track,priority});return{status:prepareStatus,url:`/media/${episode.id}/${track}`,progress:prepareStatus==='ready'?100:37,message:prepareStatus==='error'?'Unable to open C:\\private\\source.mkv':undefined};},cachedFile:async()=>media,pin:()=>{counters.pins++;let done=false;return()=>{if(!done){done=true;counters.pins--;}};},setProtectedKeys:keys=>{counters.protected=keys;},publicStatus:()=>({jobs:[],running:0,queued:0,cache:{usedBytes:16,maxBytes:100,files:1}}),close:async()=>{},retry:async()=>({status:'queued'})};
  const logger={info(){},warn(){},error(){},close:async()=>{}};
  const config={port:0};
  if(archiveClip){
    const source='processed/vhs/fixture.ts';
    const file=path.join(root,source);
    await mkdir(path.dirname(file),{recursive:true});await mkdir(path.join(root,'data'));
    await writeFile(file,'archival clip fixture');
    const {size,mtimeMs}=await stat(file);
    await writeFile(path.join(root,'data','clips-vhs.json'),JSON.stringify([{...archiveClip,sourceId:'fixture',source,type:'retro',
      approved:true,airable:true,validated:true,audioNormalized:true,size,mtimeMs}]));
    Object.assign(config,{ffmpeg:process.execPath,ffprobe:process.execPath,filler:{enabled:true,clipsRoot:root}});
  }
  const app=await createNeonServer({root,config,cacheDir:path.join(root,'cache'),library,channel,transcoder,logger,autoScan:false,autoPlayout,playoutInitialDelayMs:0});const url=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});return{app,url,counters,episodes:ep};
}

test('guide forecasts the same archival label and interval as on-air playout',async t=>{
  const gap=Date.parse('2026-06-10T10:00:00Z');
  let time=gap-5000;
  const current={id:'001',showId:'totally-spies',start:gap-60000,end:gap};
  const next={id:'002',showId:'totally-spies',start:gap+90000,end:gap+150000};
  const {url}=await fixture(t,{clock:()=>time,programmeSchedule:({now})=>({now,current,upcoming:[next],phase:now<gap?'episode':'bumper'}),
    archiveClip:{kind:'promo',artist:null,title:'Анонс',channel:'MTV',year:2001,duration:6}});
  const guide=await(await fetch(url+'/api/programme')).json();
  const [clip]=guide.archiveClips;
  assert.equal(guide.upcoming[0].start,next.start);
  assert.deepEqual(clip,{start:gap+25000,end:gap+31000,kind:'promo',title:'Анонс (MTV, 2001)'});
  time=clip.start;
  const onAir=await(await fetch(url+'/api/on-air')).json();
  assert.equal(onAir.interstitial.title,clip.title);
  assert.equal(onAir.interstitial.type,'retro');
  assert.equal(onAir.interstitial.start,clip.start);
  assert.equal(onAir.interstitial.end,clip.end);
});
test('server starts background playout after listen without a browser and stops it on close',async t=>{
  const {app,counters}=await fixture(t,{autoPlayout:true});
  for(let i=0;i<50&&counters.prepared.length<3;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(counters.prepared.slice(0,3).map(({id,track,priority})=>({id,track,priority})),[
    {id:'001',track:0,priority:20},{id:'002',track:0,priority:-20},{id:'003',track:0,priority:-20},
  ]);
  await app.close();assert.equal(app.playout.timer,null);
});
async function session(url){const res=await fetch(url+'/api/session');const {csrfToken}=await res.json();return{'X-Neon-Token':csrfToken,'Cookie':res.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json'};}

test('range parsing rejects unsafe numbers and handles suffix and open ranges',()=>{
  assert.deepEqual(parseRange('bytes=-4',16),{start:12,end:15});assert.deepEqual(parseRange('bytes=3-',16),{start:3,end:15});
  for(const value of ['bytes=-0','bytes=16-','bytes=3-1','bytes=0-1,3-4','bytes=999999999999999999999-'])assert.throws(()=>parseRange(value,16),{status:416});
});
test('invalid session tokens, including multibyte values, fail with 403',()=>{
  const access=makeAccess(8787),headers={};const issued=access.issue({headers:{}},{setHeader:(k,v)=>{headers[k]=v;}});
  const req={headers:{cookie:headers['Set-Cookie'].split(';')[0],'x-neon-token':'Я'.repeat(64)}};assert.throws(()=>access.authorize(req),{status:403});req.headers['x-neon-token']=issued.csrfToken;assert.doesNotThrow(()=>access.authorize(req));
});
test('mutations require a same-origin session, bounded JSON and explicit completion',async t=>{
  const {url,counters}=await fixture(t);assert.equal((await fetch(url+'/api/library/scan',{method:'POST',body:'{}'})).status,403);
  const headers=await session(url);
  assert.equal((await fetch(url+'/api/library/scan',{method:'POST',headers,body:'{}'})).status,202);assert.equal(counters.scan,1);
  assert.equal((await fetch(url+'/api/library/scan',{method:'POST',headers:{...headers,Origin:'https://untrusted.invalid'},body:'{}'})).status,403);
  assert.equal((await fetch(url+'/api/library/scan',{method:'POST',headers,body:'{'})).status,400);
  assert.equal((await fetch(url+'/api/library/scan',{method:'POST',headers,body:'x'.repeat(20000)})).status,413);
  assert.equal((await fetch(url+'/api/library/nana/approve',{method:'POST',headers,body:'{}'})).status,400);assert.equal(counters.approve,0);
  assert.equal((await fetch(url+'/api/channel',{method:'PATCH',headers,body:JSON.stringify({enabledShows:[]})})).status,400);
  assert.equal((await fetch(url+'/api/channel',{method:'PATCH',headers,body:JSON.stringify({enabledShows:['totally-spies'],episodesPerShow:2})})).status,202);
});
test('media GET/HEAD, ETag and ranges preserve bytes and release stream pins',async t=>{
  const {url,counters}=await fixture(t);
  const res=await fetch(url+'/media/001/0',{headers:{Range:'bytes=0-3'}});assert.equal(res.status,206);assert.equal(res.headers.get('content-range'),'bytes 0-3/16');assert.equal(await res.text(),'0123');
  assert.equal(counters.pins,0);
  const suffix=await fetch(url+'/media/001/0',{headers:{Range:'bytes=-4'}});assert.equal(await suffix.text(),'cdef');
  assert.equal((await fetch(url+'/media/001/0',{headers:{Range:'bytes=-0'}})).status,416);
  const head=await fetch(url+'/media/001/0',{method:'HEAD'});assert.equal(head.headers.get('content-length'),'16');assert.equal(await head.text(),'');
  assert.equal((await fetch(url+'/media/001/0',{headers:{'If-None-Match':head.headers.get('etag')}})).status,304);
  const mismatch=await fetch(url+'/media/001/0',{headers:{Range:'bytes=0-3','If-Range':'"old"'}});assert.equal(mismatch.status,200);assert.equal((await mismatch.text()).length,16);
});
test('schedule stays passive; playback heartbeat protects its forecast and paths stay private',async t=>{
  const {url,counters}=await fixture(t);
  const first=await fetch(url+'/api/schedule?count=1');const schedule=await first.json();assert.equal(schedule.upcoming.length,0);assert.deepEqual(counters.protected,[]);
  const headers=await session(url);await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:'{}'});assert.deepEqual(counters.protected,['001/0','002/0','003/0']);
  const before=counters.prepare;const head=await fetch(url+'/api/schedule',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(counters.prepare,before);assert.equal(head.headers.get('content-length'),null);
  const health=await (await fetch(url+'/api/health')).text();assert.ok(!health.includes('private'));assert.equal((await fetch(url+'/data/library.json')).status,404);
  assert.equal((await fetch(url+'/api/schedule?count=100000')).status,400);
});

test('programme keeps the 24-hour default and returns the exact 168-hour elapsed-time range',async t=>{
  const now=Date.parse('2026-03-28T23:30:00Z');
  const syntheticSchedule=({now,count})=>({
    now,
    current:{id:'current',start:now-60_000,end:now},
    upcoming:Array.from({length:count-1},(_,index)=>({
      id:`synthetic-${index+1}`,
      start:now+(index+1)*600_000,
      end:now+(index+1)*600_000+600_000,
    })),
  });
  const {url,counters}=await fixture(t,{clock:()=>now,programmeSchedule:syntheticSchedule});

  for(const hours of ['0','0.5','168.01','169','Infinity'])
    assert.equal((await fetch(url+`/api/programme?hours=${hours}`)).status,400,hours);

  const defaultResponse=await fetch(url+'/api/programme');
  const defaultBody=await defaultResponse.json();
  const explicit24=await (await fetch(url+'/api/programme?hours=24')).json();
  assert.equal(defaultResponse.status,200);
  assert.equal(defaultBody.until,now+24*60*60*1000);
  assert.deepEqual(defaultBody.upcoming,explicit24.upcoming);

  const weekResponse=await fetch(url+'/api/programme?hours=168');
  assert.equal(weekResponse.status,200);
  const week=await weekResponse.json();
  const until=now+168*60*60*1000;
  assert.equal(week.until,until);
  assert.equal(until-now,604_800_000);
  assert.equal(counters.scheduleCounts.at(-1),1024);
  assert.equal(week.upcoming.length,1007);
  assert.equal(week.upcoming.at(-1).id,'synthetic-1007');
  assert.equal(week.upcoming.at(-1).start,until-600_000);
  assert.ok(week.upcoming.every(item=>item.start<until));
  assert.ok(!week.upcoming.some(item=>item.start===until));

  const romeHour=value=>new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Rome',hour:'2-digit',hourCycle:'h23'}).format(value);
  assert.equal(romeHour(now),'00');
  assert.equal(romeHour(until),'01');
});
test('programme endpoints canonicalize stale show and film titles while preserving anchors',async t=>{
  const now=Date.parse('2026-12-01T12:00:00Z');
  const filmId='film-sex-and-the-city-2';
  const rawFilm={id:filmId,kind:'film',filmId,showId:filmId,title:'Fixture Film 2xRus Eng',showTitle:'Sex and the City',
    filmAnchor:'holiday-evening',start:now-60_000,end:now+60_000,duration:1200};
  const rawShow={id:'nana-1-1',kind:'show',showId:'nana',showTitle:'NANA',title:'NANA 720p',season:1,episode:1,
    start:now+120_000,end:now+180_000,duration:60};
  const {url}=await fixture(t,{clock:()=>now,programmeSchedule:({now:at})=>({now:at,current:rawFilm,upcoming:[rawShow]})});
  for(const path of ['/api/programme?hours=24','/api/programme?day=today']){
    const response=await fetch(url+path);assert.equal(response.status,200,path);
    const body=await response.json();
    assert.equal(body.current.title,'Секс в большом городе 2',path);
    assert.equal(body.current.filmAnchor,'holiday-evening',path);
    assert.equal(body.upcoming.find(item=>item.showId==='nana').showTitle,'Нана',path);
  }
});
test('today programme includes past broadcasts and uses the 23-hour Rome DST day',async t=>{
  const now=Date.parse('2026-03-29T15:00:00Z');
  const {url}=await fixture(t,{clock:()=>now,programmeSchedule:({now,count})=>({
    now,current:{id:'current',start:now-60_000,end:now+60_000},
    upcoming:Array.from({length:count-1},(_,index)=>({id:'slot-'+index,start:now+(index+1)*3600_000,end:now+(index+2)*3600_000})),
  })});
  const response=await fetch(url+'/api/programme?day=today');
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.now,now);
  assert.equal(body.dayStart,Date.parse('2026-03-28T23:00:00Z'));
  assert.equal(body.until-body.dayStart,23*3600_000);
  assert.ok(body.upcoming.some(item=>item.end<now),'shows already aired');
  assert.ok(body.upcoming.some(item=>item.start>now),'shows still to air');
  assert.ok(body.upcoming.every(item=>item.start<body.until&&item.end>body.dayStart));
});
test('programme day param accepts today and ISO dates from yesterday through +7 days, rejecting the rest',async t=>{
  const now=Date.parse('2026-12-02T15:00:00Z');
  const {url}=await fixture(t,{clock:()=>now});
  const dayStart=date=>Date.parse(`${date}T00:00:00Z`)-3600_000; // Europe/Rome is UTC+1 in December.
  const valid=['today','2026-12-01','2026-12-02','2026-12-05','2026-12-09'];
  for(const day of valid){
    const res=await fetch(url+`/api/programme?day=${day}`);
    assert.equal(res.status,200,day);
    const body=await res.json();
    if(day!=='today'){assert.equal(body.dayStart,dayStart(day),day);assert.equal(body.until-body.dayStart,86400_000,day);}
  }
  for(const day of ['2026-11-30','2026-12-10','2026-12-20','2027-01-01']){
    const res=await fetch(url+`/api/programme?day=${day}`);
    assert.equal(res.status,400,day);
  }
  for(const day of ['2026-13-45','2026-2-3','2026/12/02','02-12-2026','garbage','']){
    const res=await fetch(url+`/api/programme?day=${day}`);
    assert.equal(res.status,400,day);
  }
});
test('rebinding Host and cross-site API access are rejected',async t=>{
  const {url}=await fixture(t);
  const status=await new Promise((resolve,reject)=>{const req=http.get(url+'/api/health',{headers:{Host:'attacker.invalid'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);});assert.equal(status,403);
  assert.equal((await fetch(url+'/api/session',{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
});
test('SSE returns live snapshots and disconnects cleanly',async t=>{
  const {url}=await fixture(t);const controller=new AbortController();const res=await fetch(url+'/api/events',{signal:controller.signal});assert.equal(res.headers.get('content-type'),'text/event-stream');const reader=res.body.getReader();let text='';
  while(!text.includes('event: state')){const {value,done}=await reader.read();if(done)break;text+=new TextDecoder().decode(value);}
  assert.match(text,/event: state/);assert.ok(text.includes(JSON.stringify(VERSION)), 'SSE exposes the running release version');controller.abort();await reader.cancel().catch(()=>{});
});

test('show APIs expose ready public data, exact 24-hour schedule and bounded pagination',async t=>{
  const fixedNow=Date.now();const {url,counters}=await fixture(t,{clock:()=>fixedNow});
  const details=await fetch(url+'/api/shows/totally-spies');assert.equal(details.status,200);
  const body=await details.json();assert.deepEqual(body.show.seasons,[{season:1,count:3}]);assert.equal(body.show.readyCount,3);
  assert.equal(body.current.showId,'totally-spies');assert.ok(body.upcoming.every(ep=>ep.start<body.now+24*60*60*1000));
  const scheduleCalls=counters.scheduleCounts.length;assert.equal((await fetch(url+'/api/shows/totally-spies')).status,200);assert.equal(counters.scheduleCounts.length,scheduleCalls,'same revision and rolling second reuses show response');
  assert.ok(!JSON.stringify(body).includes('sample.mp4'));assert.ok(!JSON.stringify(body).includes('audio'));
  const page=await fetch(url+'/api/shows/totally-spies/episodes?season=1&q=Episode&offset=1&limit=1');assert.equal(page.status,200);
  const pageBody=await page.json();assert.equal(pageBody.total,3);assert.equal(pageBody.offset,1);assert.equal(pageBody.limit,1);assert.equal(pageBody.episodes.length,1);assert.equal(pageBody.episodes[0].number,2);
  assert.deepEqual(Object.keys(pageBody.episodes[0]).sort(),['duration','episode','id','number','season','title']);
  const pending=await fetch(url+'/api/shows/daria/episodes');assert.equal((await pending.json()).total,0);
  assert.equal((await fetch(url+'/api/shows/unknown')).status,404);
  for(const query of ['?offset=-1','?limit=0','?limit=101','?season=-2','?q='+encodeURIComponent('x'.repeat(101))])assert.equal((await fetch(url+`/api/shows/totally-spies/episodes${query}`)).status,400,query);
  assert.equal(counters.prepare,0);
  assert.ok(counters.scheduleCounts.includes(1024));
});

test('on-air endpoint stays lightweight and show pages, portal routes, MIME and friendly 404 work',async t=>{
  const {url,counters}=await fixture(t);
  const onAir=await fetch(url+'/api/on-air');assert.equal(onAir.status,200);const live=await onAir.json();
  assert.equal(live.timeZone,'Europe/Rome');assert.equal(live.revision,1);assert.ok(live.current);assert.ok(live.next);assert.equal(live.upcoming.length,3);assert.equal(counters.scheduleCounts.at(-1),4);assert.equal(counters.prepare,0);assert.ok(!JSON.stringify(live).includes('sample.mp4'));
  const editorial=await fetch(url+'/api/editorial');const editorialBody=await editorial.json();assert.deepEqual(editorialBody.shows,{});assert.deepEqual(editorialBody.films,{});assert.deepEqual(editorialBody.art,{});assert.ok(Array.isArray(editorialBody.dayparts));assert.equal(editorial.headers.get('cache-control'),'no-store');
  for(const route of ['/collection','/about','/news','/today','/teletext','/shows/totally-spies']){const res=await fetch(url+route,{headers:{Accept:'text/html'}});assert.equal(res.status,200,route);assert.match(res.headers.get('content-type'),/text\/html/);}
  for(const [route,type] of [['/portal.css','text/css'],['/portal.js','text/javascript'],['/portal-features.js','text/javascript'],['/teletext.js','text/javascript'],['/today.js','text/javascript'],['/home.js','text/javascript'],['/home.css','text/css'],['/player.js','text/javascript'],['/player.css','text/css'],['/view-scope.js','text/javascript'],['/playback-state.js','text/javascript'],['/editorial-catalogue.js','text/javascript'],['/collection.js','text/javascript'],['/collection.css','text/css'],['/show.js','text/javascript'],['/show-data.js','text/javascript'],['/show.css','text/css'],['/art/totally-spies.jpg','image/jpeg'],['/art/v2/totally-spies-0123456789abcdef.jpg','image/jpeg']]){const res=await fetch(url+route);assert.equal(res.status,200,route);assert.match(res.headers.get('content-type'),new RegExp(type.replace('/','\\/')),route);}
  const page404=await fetch(url+'/unknown-page',{headers:{Accept:'text/html'}});assert.equal(page404.status,404);assert.match(page404.headers.get('content-type'),/text\/html/);assert.match(await page404.text(),/Страница не найдена/);
  const show404=await fetch(url+'/shows/unknown',{headers:{Accept:'text/html'}});assert.equal(show404.status,404);assert.match(show404.headers.get('content-type'),/text\/html/);
  assert.equal((await fetch(url+'/shows/unknown',{headers:{Accept:'application/json'}})).status,404);
  assert.equal((await fetch(url+'/art/unknown.jpg')).status,404);
  assert.equal((await fetch(url+'/art/v2/..%2Ftotally-spies.jpg')).status,404);
  const json404=await fetch(url+'/api/shows/unknown',{headers:{Accept:'text/html'}});assert.equal(json404.status,404);assert.match(json404.headers.get('content-type'),/application\/json/);
});

test('on-air advertises a variable ident through its last millisecond and switches to the advertised episode', async t => {
  const epoch = Date.parse('2026-11-30T06:00:00+01:00');
  const blocks = [{ id: 'all-day', title: 'В эфире', startHour: 0, endHour: 24, shows: ['totally-spies'] }];
  const scheduler = new DaypartScheduler({
    epoch, profile: { weekday: blocks, weekend: blocks },
    episodes: [1, 2, 3].map(episode => ({
      id: String(episode).padStart(3, '0'), showId: 'totally-spies', season: 1, episode, duration: 61,
    })),
  });
  let now = epoch;
  const { url, counters } = await fixture(t, {
    clock: () => now,
    programmeSchedule: ({ now, count }) => scheduler.at(now, count),
  });
  const onAir = async () => (await fetch(url + '/api/on-air')).json();
  const first = await onAir();
  assert.equal(first.phase, 'episode');
  assert.equal(first.next.start - first.current.end, 239_000);
  now = first.current.end;
  assert.equal((await onAir()).phase, 'bumper');
  now = first.next.start - 1;
  const last = await onAir();
  assert.equal(last.phase, 'bumper');
  assert.deepEqual(last.next, first.next);
  assert.equal(counters.prepare, 0);
  assert.equal((await (await fetch(url + '/api/playback')).json()).media.status, 'bumper');
  now = first.next.start;
  const next = await onAir();
  assert.equal(next.phase, 'episode');
  assert.deepEqual(next.current, first.next);
  assert.equal((await (await fetch(url + '/api/playback')).json()).media.status, 'ready');
});

test('playback selects exactly the requested current track and returns only public metadata',async t=>{
  const {url,counters}=await fixture(t,{trackCount:2,prepareStatus:'queued'});
  const res=await fetch(url+'/api/playback?track=1');assert.equal(res.status,200);const body=await res.json();
  assert.equal(body.current.id,'001');assert.equal(body.current.title,'Серия 1');assert.equal(body.current.season,1);
  assert.equal(body.next.title,'Серия 2');assert.equal(body.next.season,1);
  assert.equal(body.selectedTrack,1);assert.equal(body.audioTracks,2);assert.equal(body.audio.length,2);
  assert.deepEqual(Object.keys(body.audio[1]).sort(),['index','language','title']);
  assert.deepEqual(body.media,{status:'ready',url:'/media/001/1',progress:100});
  assert.deepEqual(counters.prepared,[]);assert.deepEqual(counters.protected,[]);
  const headers=await session(url);const post=await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:JSON.stringify({track:1})});assert.equal(post.status,200);
  assert.deepEqual((await post.json()).media,{status:'queued',url:'/media/001/1',progress:37});
  assert.deepEqual(counters.prepared,[{id:'001',track:1,priority:100},{id:'002',track:0,priority:-10},{id:'003',track:0,priority:-10}]);
  assert.deepEqual(counters.protected,['001/1','002/0','003/0']);
  const text=JSON.stringify(body);for(const secret of ['externalFile','streamIndex','sample.mp4','source.mkv','file'])assert.ok(!text.includes(secret),secret);
  assert.equal(body.revision,1);assert.equal(body.upcoming.length,3);assert.equal(body.next.id,body.upcoming[0].id);
});

test('playback uses embedded titles from ready media despite stale schedule titles',async t=>{
  const {url,episodes}=await fixture(t);
  episodes[0].title='Example Series 720p GenericTag';episodes[0].embeddedTitle='The Freshman';
  episodes[1].title='Example Series S01E02 WEB-DL';episodes[1].embeddedTitle='Spy Gladiators';
  const body=await (await fetch(url+'/api/playback')).json();
  assert.equal(body.current.title,'The Freshman');
  assert.equal(body.next.title,'Spy Gladiators');
});

test('playback falls back to track zero when an episode has fewer tracks and validates track syntax',async t=>{
  const {url,counters}=await fixture(t,{trackCount:1});
  const body=await (await fetch(url+'/api/playback?track=1')).json();
  assert.equal(body.selectedTrack,0);assert.equal(body.audioTracks,1);
  assert.deepEqual(counters.prepared,[]);
  const headers=await session(url);assert.equal((await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:JSON.stringify({track:1})})).status,200);
  assert.deepEqual(counters.prepared,[{id:'001',track:0,priority:100},{id:'002',track:0,priority:-10},{id:'003',track:0,priority:-10}]);
  for(const query of ['-1','1.5','abc',''])assert.equal((await fetch(url+`/api/playback?track=${query}`)).status,400,query);
  for(const track of [-1,1.5,'1'])assert.equal((await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:JSON.stringify({track})})).status,400,String(track));
  assert.equal((await fetch(url+'/api/playback/heartbeat',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403);
});

test('bumper playback does not prepare the ended episode and only prefetches next two',async t=>{
  const {url,counters}=await fixture(t,{trackCount:2,phaseOverride:'bumper'});
  const body=await (await fetch(url+'/api/playback?track=1')).json();
  assert.equal(body.phase,'bumper');assert.equal(body.media.status,'bumper');assert.equal(body.selectedTrack,1);
  assert.deepEqual(counters.prepared,[]);
  const headers=await session(url);await fetch(url+'/api/playback/heartbeat',{method:'POST',headers,body:JSON.stringify({track:1})});
  assert.deepEqual(counters.prepared,[{id:'002',track:0,priority:-10},{id:'003',track:0,priority:-10}]);
  assert.deepEqual(counters.protected,['002/0','003/0']);
});

test('HEAD playback inspects cache without preparing or changing protected keys',async t=>{
  const {url,counters}=await fixture(t);
  const res=await fetch(url+'/api/playback',{method:'HEAD'});assert.equal(res.status,200);assert.equal(await res.text(),'');
  assert.equal(counters.prepare,0);assert.deepEqual(counters.protected,[]);
});
