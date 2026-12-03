import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {access,mkdir,readdir,readFile} from 'node:fs/promises';
import {LibraryManager} from './library.mjs';
import {libraryOptionsFromConfig} from './library-shared.mjs';
import {ChannelManager} from './channel.mjs';
import {loadSpecialDays,localDate,localDayBounds} from './special-days.mjs';
import {DEFAULT_CACHE_MAX_BYTES,Transcoder} from './transcoder.mjs';
import {AudioNormalization} from './audio-normalization.mjs';
import {SubtitleManager} from './subtitles.mjs';
import {PlayoutWarmup} from './playout.mjs';
import {loadClipIndex} from './clip-index.mjs';
import {InterstitialMedia} from './interstitial-media.mjs';
import {InterstitialPlayout} from './interstitial-playout.mjs';
import {createLogger} from './log.mjs';
import {HttpError,json,jsonEtag,readBody,serveFile,makeAccess,securityHeaders} from './http.mjs';
import {ASSETS,serveAsset,serveNotFound} from './http-static.mjs';
import {createLibraryView,requestCount,playbackTrack,withNextStartsAt,canonicalEpisodeTitles,publicEpisode} from './http-dto.mjs';
import {createPlaybackRoutes} from './routes-playback.mjs';
import {createPublicRoutes,isKnownFilm,isKnownShow} from './routes-public.mjs';
import {describeProfile,eligibleDaypartEpisode} from './dayparts.mjs';
import {MAX_PROGRAMME_HOURS,MAX_SCHEDULE_COUNT} from '../schedule.mjs';
import {FILM_BY_ID} from './films.mjs';
import {configureLan,isLoopback,LIVE_LOGO,LIVE_PLAYLIST,LIVE_SEGMENT} from './lan.mjs';
import {LiveHls} from './live-hls.mjs';
import {liveSource} from './live-source.mjs';
import {createCastControl} from './cast-control.mjs';
import {createRemoteAuth} from './remote-auth.mjs';
import {createTorrentStatus} from './torrent-status.mjs';
import {createAirMonitor} from './air-monitor.mjs';
import {createStateBackup} from './state-backup.mjs';
import {computeStats} from './stats.mjs';
import {createWeather} from './weather.mjs';
import {horoscopeForDate} from './horoscope.mjs';

export const VERSION='8.0.0';
export const MAX_PENDING_MUTATIONS=8;
const ID=/^[a-z0-9_-]{1,80}$/i;
const STORAGE_MESSAGE='Не удалось сохранить изменения на диск. Проверь свободное место и права на папку данных; изменения не применены.';
// Errors that keep their own status instead of being folded into a generic "rejected" answer.
const passthrough=error=>error instanceof HttpError||error?.code==='STORAGE_ERROR'||error?.code==='REAPPROVAL_REQUIRED';
const forecastTag=body=>{const {now,until,offset,...stable}=body;return 'W/"'+createHash('sha1').update(JSON.stringify(stable)).digest('base64url')+'"';};
function assertRemoteOrigin(req){
  const origin=req.headers.origin;
  if(origin&&origin!==`http://${req.headers.host}`)throw new HttpError(403,'Запрос с другого сайта отклонён.');
  if(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')throw new HttpError(403,'Запрос с другого сайта отклонён.');
}

const ISO_DAY=/^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS=86_400_000;
const ARCHIVE_LOOKBACK_DAYS=14;
/** Resolves a `day` query value into Rome day bounds. `today` is the live day; anything else must be an ISO date within [-1, +7] days. */
function programmeDayBounds(value,now,timeZone){
  if(value==='today')return localDayBounds(now,timeZone);
  const match=ISO_DAY.exec(value??'');
  if(!match)throw new HttpError(400,'Дата должна быть в формате ГГГГ-ММ-ДД.');
  const [,year,month,day]=match;
  const parsed=new Date(Date.UTC(+year,+month-1,+day));
  if(parsed.getUTCFullYear()!==+year||parsed.getUTCMonth()!==+month-1||parsed.getUTCDate()!==+day)
    throw new HttpError(400,'Дата должна быть в формате ГГГГ-ММ-ДД.');
  const dateKey=`${year}-${month}-${day}`;
  const todayKey=localDate(now,timeZone).date;
  const offset=Math.round((Date.parse(dateKey+'T00:00:00Z')-Date.parse(todayKey+'T00:00:00Z'))/DAY_MS);
  if(offset<-1||offset>7)throw new HttpError(400,'Программа доступна от вчерашнего дня до семи дней вперёд.');
  return localDayBounds(Date.parse(dateKey+'T12:00:00Z'),timeZone);
}

/** Resolves the archive `day` value into Rome day bounds. Defaults to yesterday; otherwise an ISO date within the last 14 days. */
function archiveDayBounds(value,now,timeZone){
  const todayKey=localDate(now,timeZone).date;
  const todayStamp=Date.parse(todayKey+'T00:00:00Z');
  let dateKey;
  if(value===null||value===undefined){
    dateKey=new Date(todayStamp-DAY_MS).toISOString().slice(0,10);
  }else{
    const match=ISO_DAY.exec(value);
    if(!match)throw new HttpError(400,'Дата должна быть в формате ГГГГ-ММ-ДД.');
    const [,year,month,day]=match;
    const parsed=new Date(Date.UTC(+year,+month-1,+day));
    if(parsed.getUTCFullYear()!==+year||parsed.getUTCMonth()!==+month-1||parsed.getUTCDate()!==+day)
      throw new HttpError(400,'Дата должна быть в формате ГГГГ-ММ-ДД.');
    dateKey=`${year}-${month}-${day}`;
  }
  const offset=Math.round((Date.parse(dateKey+'T00:00:00Z')-todayStamp)/DAY_MS);
  if(offset<-ARCHIVE_LOOKBACK_DAYS||offset>-1)throw new HttpError(400,'Архив доступен за последние 14 дней.');
  return {date:dateKey,...localDayBounds(Date.parse(dateKey+'T12:00:00Z'),timeZone)};
}

export async function createNeonServer({root,config,stateRoot=root,cacheDir,library,channel,transcoder,subtitles,weather,logger,now=Date.now,liveReadrate,autoScan=true,autoPlayout=autoScan,playoutInitialDelayMs=5_000,playoutIntervalMs=25_000}={}){
  if(!root||!config)throw new TypeError('root and config are required');
  const port=Number(config.port??8787);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Invalid local port');
  const lan=configureLan(config.lan);
  cacheDir??=path.resolve(root,'../../work/neon-tv-cache');
  const driveRoot=value=>{const drive=path.parse(String(value)).root;return drive||String(value);};
  const airDiskPaths=[...new Set([cacheDir,config.library,config.filmLibrary].filter(Boolean).map(driveRoot))];
  logger??=createLogger(path.join(stateRoot,'data','logs'));
  await mkdir(path.join(stateRoot,'data'),{recursive:true});
  const stateBackup=createStateBackup({root,stateRoot,config,logger});
  const remoteAuth=createRemoteAuth({stateFile:path.join(stateRoot,'data','remote-auth.json')});
  await remoteAuth.init();
  const audioNormalization=new AudioNormalization(config.audioNormalization,{file:path.join(stateRoot,'data','loudness.json'),logger});
  await audioNormalization.init();
  if(!library){
    await access(config.ffprobe);library=new LibraryManager(libraryOptionsFromConfig(config,{root:stateRoot,logger,
      verifiedMediaFile:path.join(root,'data','verified-media.json'),mediaExclusionsFile:path.join(root,'data','media-exclusions.json')}));
    await library.init();
  }
  if(!channel){channel=new ChannelManager({root:stateRoot,library,logger,now,timeZone:config.timeZone||'Europe/Rome',specialDays:await loadSpecialDays(root),backupChannelState:()=>stateBackup.runNow({force:true,fresh:true})});await channel.init();}
  if(!transcoder){
    await access(config.ffmpeg);transcoder=new Transcoder({cacheDir,ffmpeg:config.ffmpeg,ffprobe:config.ffprobe,maxBytes:config.cacheMaxBytes??DEFAULT_CACHE_MAX_BYTES,logger,audioNormalization});
    await transcoder.init();
  }
  if(!subtitles){
    subtitles=new SubtitleManager({cacheDir:transcoder.cacheDir??cacheDir,ffmpeg:config.ffmpeg,ffprobe:config.ffprobe,logger});
    await subtitles.init();
  }
  const started=Date.now(),clients=new Set();let closing=false,accessControl=makeAccess(port),interval,scanTimer;
  let statsCache=null;
  let mutation=Promise.resolve(),pendingMutations=0;
  const mutate=fn=>{
    if(pendingMutations>=MAX_PENDING_MUTATIONS)throw new HttpError(429,'Слишком много операций ждут выполнения. Подожди немного и повтори.','QUEUE_FULL');
    pendingMutations++;
    const next=mutation.then(fn,fn);mutation=next.catch(()=>{});
    return next.finally(()=>{pendingMutations--;});
  };
  const filmArtDir=path.join(root,'public','art','films');
  const artFiles=await readdir(filmArtDir,{withFileTypes:true}).catch(error=>{
    if(error.code!=='ENOENT')logger.warn('film.art.unavailable',error);
    return [];
  });
  const filmPosters=new Set(artFiles.filter(item=>item.isFile()&&item.name.endsWith('.jpg')).map(item=>item.name.slice(0,-4)));
  const view=createLibraryView(library);
  let interstitials,hasArchiveClips=false;
  if(config.filler?.enabled===true){
    const clipIndex=await loadClipIndex({root:config.filler.clipsRoot,manifests:['clips-jools.json','clips-vhs.json'].map(file=>path.join(root,'data',file)),logger});
    hasArchiveClips=clipIndex.some(clip=>clip.origin==='vhs');
    const fillerCache=path.join(cacheDir,'interstitials');
    const renderer=new InterstitialMedia({ffmpeg:config.ffmpeg,ffprobe:config.ffprobe,cacheDir:fillerCache,logo:path.join(root,'assets','NEON-TV.png'),audioNormalization});
    interstitials=new InterstitialPlayout({config:config.filler,clipIndex,renderer,cacheDir:fillerCache,findEpisode:view.findReady,logger,
      retroStateFile:hasArchiveClips?path.join(stateRoot,'data','filler-retro.json'):undefined});
  }
  const playout=new PlayoutWarmup({channel,library,transcoder,logger,initialDelayMs:playoutInitialDelayMs,intervalMs:playoutIntervalMs,prepareInterstitials:interstitials&&((schedule)=>interstitials.prepare(schedule))});
  const playback=createPlaybackRoutes({channel,transcoder,playout,interstitials,logger,view,version:VERSION});
  const {publicShow,publicShowEpisodes,publicFilms,queueStatus,summary,health:publicHealth}=createPublicRoutes({library,channel,transcoder,view,filmPosters,version:VERSION,started});
  const findEpisode=playback.findEpisode;
  const logo=path.join(root,'assets','NEON-TV.png');
  const source=liveSource({channel,transcoder,findEpisode,interstitials,logger,slate:path.join(root,'assets','neon-live-slate.mp4')});
  const live=new LiveHls({dir:path.join(stateRoot,'data','live'),ffmpeg:config.ffmpeg,ffprobe:config.ffprobe,source,logger,now,readrate:liveReadrate});
  const cast=createCastControl({lan,stateFile:path.join(stateRoot,'data','cast-state.json'),logger,warmup:()=>live.playlist({waitMs:45_000})});
  const torrentStatus=createTorrentStatus({config:config.torrents,saveRoots:[...(config.libraryExtraRoots??[]),config.filmLibrary].filter(Boolean),logger});
  weather??=createWeather({logger});
  const airMonitor=createAirMonitor({channel,view,transcoder,live,liveDir:path.join(stateRoot,'data','live'),cast,config,stateRoot,diskPaths:airDiskPaths,ffmpeg:config.ffmpeg,ffprobe:config.ffprobe,logger});
  const health=async()=>({...await publicHealth(),hls:{...live.status(),lanEnabled:lan.enabled&&lan.bind==='0.0.0.0'}});
  const programmeSnapshot=async options=>{
    const schedule=await channel.getSchedule(options);
    return channel.annotateAirings?.(schedule)??schedule;
  };
  const publicProgramme=(data,schedule=data)=>({...data,
    ...(data.current?{current:canonicalEpisodeTitles(data.current)}:{}),
    ...(data.next?{next:canonicalEpisodeTitles(data.next)}:{}),
    ...(Array.isArray(data.upcoming)?{upcoming:data.upcoming.map(canonicalEpisodeTitles)}:{}),
    ...(Array.isArray(data.entries)?{entries:data.entries.map(canonicalEpisodeTitles)}:{}),
    ...(hasArchiveClips?{archiveClips:interstitials.segments({...schedule,upcoming:schedule.upcoming?.slice(0,3)})
      .filter(({end,media})=>end>schedule.now&&media.origin==='vhs')
      .map(({start,end,media})=>({start,end,kind:media.kind,title:media.displayTitle}))}:{}),
  });
  async function programmeResponse(req,res,url){
    const day=url.searchParams.get('day');
    if(day!==null){
      const live=await channel.getSchedule({count:2});
      const zone=live.timeZone||config.timeZone||'Europe/Rome';
      const {start,end}=programmeDayBounds(day,live.now,zone);
      const since=Math.max(start,Math.min(live.now,channel.state?.epoch??start));
      const forecast=await programmeSnapshot({count:MAX_SCHEDULE_COUNT,now:since,hours:Math.max(1,(end-since)/3600000)});
      const programmes=[forecast.current,...(forecast.upcoming??[])].filter(item=>item&&item.start<end&&item.end>start);
      const body=publicProgramme({...live,dayStart:start,until:end,upcoming:programmes},live);
      return jsonEtag(req,res,body,forecastTag(body),{'Cache-Control':'no-store','X-Neon-Now':String(live.now)});
    }
    const hours=Number(url.searchParams.get('hours')??24);
    if(!Number.isFinite(hours)||hours<1||hours>MAX_PROGRAMME_HOURS)throw new HttpError(400,'Программа доступна на срок от 1 до 168 часов.');
    const data=await programmeSnapshot({count:MAX_SCHEDULE_COUNT,hours});
    const until=data.now+hours*3600000;
    const body=publicProgramme(withNextStartsAt(data,{...data,upcoming:data.upcoming.filter(ep=>ep.start<until),until}));
    // The tag ignores the moving clock, so an unchanged forecast revalidates with a 304; X-Neon-Now keeps clients in sync.
    return jsonEtag(req,res,body,forecastTag(body),{'Cache-Control':'no-store','X-Neon-Now':String(data.now)});
  }
  async function archiveResponse(req,res,url){
    const day=url.searchParams.get('day');
    const live=await channel.getSchedule({count:2});
    const zone=live.timeZone||config.timeZone||'Europe/Rome';
    const {date,start,end}=archiveDayBounds(day,live.now,zone);
    let entries;
    if(typeof channel.archiveEntries==='function'){
      const aired=channel.archiveEntries(start,end);
      entries=Array.isArray(aired)?aired.filter(item=>item&&item.start<end&&item.end>start):[];
      entries=typeof channel.annotateArchive==='function'?channel.annotateArchive(entries):entries;
    }else{
      let forecast;
      try{
        const schedule=await channel.getSchedule({count:MAX_SCHEDULE_COUNT,now:start,hours:Math.max(1,(end-start)/3600000)});
        forecast=channel.annotateAirings?.(schedule)??schedule;
      }catch(error){
        if(error.code==='EMPTY_LIBRARY'||error instanceof RangeError)forecast={current:null,upcoming:[]};
        else throw error;
      }
      entries=[forecast.current,...(forecast.upcoming??[])].filter(item=>item&&item.start<end&&item.end>start);
    }
    return json(req,res,{day:date,dayStart:start,until:end,now:live.now,timeZone:zone,entries:entries.map(canonicalEpisodeTitles)});
  }
  async function editorialResponse(req,res){
    const readJson=async(file,fallback)=>{
      try{return JSON.parse(await readFile(file,'utf8'));}
      catch(error){if(error.code!=='ENOENT')throw error;return fallback;}
    };
    const [editorial,artManifest]=await Promise.all([
      readJson(path.join(root,'data','editorial.json'),{shows:{},films:{}}),
      readJson(path.join(root,'public','art','v2','manifest.json'),{}),
    ]);
    const art=artManifest?.art&&typeof artManifest.art==='object'?artManifest.art:{};
    const films=Object.fromEntries(Object.entries(editorial.films??{}).map(([id,record])=>{
      const film=FILM_BY_ID[id];
      return [id,film?{...record,title:film.title,originalTitle:film.originalTitle,
        aliases:[...new Set([...(Array.isArray(record?.aliases)?record.aliases:[]),film.originalTitle])]}:record];
    }));
    return json(req,res,{...editorial,films,art,dayparts:describeProfile()});
  }
  async function forecastToken(){
    const s=await channel.getSchedule({count:1});
    return `${s.revision}:${s.phase}:${s.current?.id??''}:${s.current?.start??''}:${library.state?.revision??''}`;
  }
  async function remoteStatus(){
    const [castState,schedule]=await Promise.all([cast.refresh(),channel.getSchedule({count:2}).catch(error=>{
      if(error.code==='EMPTY_LIBRARY')return {};
      throw error;
    })]);
    const current=schedule.phase==='bumper'
      ? {title:interstitials?.current(schedule)?.title??'Заставка NEON TV'}
      : publicEpisode(schedule.current);
    return {
      cast:castState,
      current,
      next:publicEpisode(schedule.upcoming?.[0]),
      timeZone:schedule.timeZone||config.timeZone||'Europe/Rome',
    };
  }
  async function handleMutation(req,res,url){
    if(url.pathname==='/api/remote/pair'&&req.method==='POST'){
      if(!lan.allowsRemoteRequest(req,url.pathname,req.socket.localPort))throw new HttpError(403,'Подключение доступно с разрешённых адресов.');
      assertRemoteOrigin(req);
      const body=await readBody(req);
      return json(req,res,await remoteAuth.pair(body.pin,req,res));
    }
    if(url.pathname.startsWith('/api/remote/')&&req.method==='POST'){
      assertRemoteOrigin(req);
      remoteAuth.authorize(req);
      const body=await readBody(req);
      if(url.pathname==='/api/remote/volume')return json(req,res,await cast.volume(body.action));
      if(url.pathname==='/api/remote/cast')return json(req,res,await cast.command({action:body.action},server.address().port));
      throw new HttpError(404,'Маршрут не найден.');
    }
    accessControl.authorize(req);
    const body=await readBody(req);
    if(req.method==='POST'&&url.pathname==='/api/cast'){
      return json(req,res,await cast.command(body,server.address().port));
    }
    if(req.method==='POST'&&url.pathname==='/api/playback/heartbeat'){
      const raw=body.track??0;
      if(!(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>=0))throw new HttpError(400,'Invalid audio track number.');
      return json(req,res,await playback.playbackResponse(raw,{heartbeat:true}));
    }
    if(req.method==='POST'&&url.pathname==='/api/library/scan'){
      const job=await mutate(()=>library.scan({force:true}));return json(req,res,{scan:job},202);
    }
    if(req.method==='POST'&&url.pathname==='/api/air-check/run'){
      try{return json(req,res,await airMonitor.runNow());}
      catch(error){
        if(error.code==='RATE_LIMITED')throw new HttpError(429,error.message,'RATE_LIMITED');
        if(error.code==='DISABLED')throw new HttpError(409,error.message,'AIR_CHECK_DISABLED');
        throw error;
      }
    }
    if(req.method==='POST'&&url.pathname==='/api/channel/rewind'){
      if(!isLoopback(req.socket.remoteAddress))throw new HttpError(403,'Перемотка доступна только на компьютере с NEON TV.');
      const validShows=value=>value===undefined||(Array.isArray(value)&&value.length<=200&&value.every(show=>typeof show==='string'&&/^[a-z0-9_-]{1,80}$/i.test(show)));
      if(Object.keys(body).some(key=>!['exceptShows','shows'].includes(key))||!validShows(body.exceptShows)||!validShows(body.shows))
        throw new HttpError(400,'Ожидаются списки идентификаторов шоу.','INVALID_REWIND');
      try{return json(req,res,await mutate(()=>channel.rewindShows(body)));}
      catch(error){
        if(error.code==='INVALID_PLAN'||error.code==='REWIND_CONFLICT')throw new HttpError(error.status,error.message,error.code);
        throw error;
      }
    }
    const approve=/^\/api\/library\/([a-z0-9-]+)\/approve$/.exec(url.pathname);
    if(req.method==='POST'&&approve){
      if(body.acknowledgeComplete!==true)throw new HttpError(400,'Сначала дождись завершения загрузки на 100%.');
      try{return json(req,res,await mutate(()=>library.approve(approve[1],body)));}
      catch(error){if(passthrough(error))throw error;logger.warn('library.approval.rejected',error);throw new HttpError(409,isKnownFilm(approve[1])?'Фильм ещё не прошёл проверку стабильности. Дождись 100% загрузки, обнови медиатеку и повтори попытку.':'Серии ещё не прошли проверку стабильности. Дождись 100% загрузки, обнови медиатеку и повтори попытку.','NOT_READY');}
    }
    if(req.method==='PATCH'&&url.pathname==='/api/channel'){
      try{return json(req,res,await mutate(()=>channel.updatePlan(body)),202);}
      catch(error){if(error.code==='INVALID_PLAN'||error instanceof RangeError)throw new HttpError(400,'Выбери от одного до десяти готовых шоу и размер блока от 1 до 6 серий.','INVALID_PLAN');throw error;}
    }
    const retry=/^\/api\/jobs\/([a-z0-9_-]{1,80})\/(\d{1,2})\/retry$/i.exec(url.pathname);
    if(req.method==='POST'&&retry){
      const ep=await findEpisode(retry[1]);if(!ep)throw new HttpError(404,'Серия не найдена.');
      try{return json(req,res,await mutate(()=>transcoder.retry(ep,Number(retry[2]))),202);}
      catch(error){if(passthrough(error))throw error;logger.warn('transcode.retry.rejected',error);throw new HttpError(409,'Повтор недоступен: задача уже выполняется или достигнут предел попыток.');}
    }
    throw new HttpError(404,'Маршрут не найден.');
  }
  async function handleEvents(req,res){
    if(req.method==='HEAD'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});return res.end();}
    if(clients.size>=8)throw new HttpError(429,'Открыто слишком много пультов управления.');
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
    res.write('retry: 3000\n\n');clients.add(res);
    const keepAlive=setInterval(()=>{if(!res.destroyed&&!res.writableEnded)res.write(': ping\n\n');},20_000);keepAlive.unref();
    res.once('close',()=>{clearInterval(keepAlive);clients.delete(res);});
    res.write(`event: state\ndata: ${JSON.stringify(await health())}\n\n`);
  }
  async function handleMedia(req,res,match){
    const ep=await findEpisode(match[1]),track=Number(match[2]);
    if(!ep||!ID.test(ep.id)||track>=(ep.audio?.length??ep.audioTracks))throw new HttpError(404,'Серия не найдена.');
    const release=transcoder.pin(ep,track);
    let file;try{file=await transcoder.cachedFile(ep,track);}catch(error){release();throw error;}
    if(!file){release();return json(req,res,{error:'Видео ещё готовится.'},425,{'Retry-After':'2'});}
    return serveFile(req,res,file,'video/mp4',{onDone:release});
  }
  async function statsResponse(){
    const now=Date.now();
    if(statsCache&&now-statsCache.at<60_000)return statsCache.value;
    const viewData=await view.get();
    const episodesByShow=new Map();
    for(const [showId,list] of viewData.byShow){
      const eligible=list.filter(eligibleDaypartEpisode);
      if(eligible.length)episodesByShow.set(showId,eligible);
    }
    const airings=typeof channel.airings==='function'?channel.airings(now):[];
    const firstAiredAt=typeof channel.firstAiredAt==='function'?(item)=>channel.firstAiredAt(item):null;
    const value=computeStats(airings,{
      now,
      timeZone:channel.timeZone||config.timeZone||'Europe/Rome',
      enabledShows:Array.isArray(channel.state?.enabledShows)?channel.state.enabledShows:[],
      episodesByShow,
      firstAiredAt,
    });
    statsCache={at:now,value};
    return value;
  }

  async function handleApiGet(req,res,url){
    switch(url.pathname){
      case '/api/cast':return json(req,res,await cast.refresh());
      case '/api/remote/pairing':return json(req,res,{...remoteAuth.getPairingInfo(),enabled:lan.enabled&&lan.bind==='0.0.0.0',addresses:lan.castInterfaces().map(item=>item.address)});
      case '/api/remote/status':remoteAuth.authorize(req);return json(req,res,await remoteStatus());
      case '/api/stats':return json(req,res,await statsResponse());
      case '/api/session':return json(req,res,accessControl.issue(req,res));
      case '/api/playback':return json(req,res,await playback.playbackResponse(playbackTrack(url),{head:req.method==='HEAD'}));
      case '/api/on-air':return json(req,res,await playback.onAirResponse({head:req.method==='HEAD'}));
      case '/api/health':return json(req,res,await health());
      case '/api/library':case '/api/catalogue':return json(req,res,await summary());
      case '/api/channel':return json(req,res,await channel.getPlan());
      case '/api/films':return json(req,res,await publicFilms());
      case '/api/jobs':return json(req,res,await queueStatus());
      case '/api/torrents':return json(req,res,await torrentStatus.status());
      case '/api/weather':return json(req,res,await weather.status());
      case '/api/horoscope':return json(req,res,horoscopeForDate(Date.now()));
      case '/api/air-check':return json(req,res,airMonitor.publicStatus());
      case '/api/backup':return json(req,res,await stateBackup.status());
      case '/api/programme':return await programmeResponse(req,res,url);
      case '/api/archive':return await archiveResponse(req,res,url);
      case '/api/editorial':return await editorialResponse(req,res);
      case '/api/events':return await handleEvents(req,res);
      case '/api/schedule':
        if(req.method==='HEAD'){const data=await channel.getSchedule({count:requestCount(url)});return json(req,res,data);}
        return json(req,res,await playback.scheduleResponse(requestCount(url)));
    }
    const showEpisodesRoute=/^\/api\/shows\/([a-z0-9_-]{1,80})\/episodes$/i.exec(url.pathname);
    if(showEpisodesRoute)return json(req,res,await publicShowEpisodes(showEpisodesRoute[1],url));
    const showRoute=/^\/api\/shows\/([a-z0-9_-]{1,80})$/i.exec(url.pathname);
    if(showRoute)return json(req,res,await publicShow(showRoute[1]));
    const prepare=/^\/api\/prepare\/([a-z0-9_-]{1,80})\/(\d{1,2})$/i.exec(url.pathname);
    if(prepare)return json(req,res,await playback.prepareResponse(prepare[1],Number(prepare[2]),{head:req.method==='HEAD'}));
    const subtitlesRoute=/^\/api\/subtitles\/([a-z0-9_-]{1,80})$/i.exec(url.pathname);
    if(subtitlesRoute){
      const ep=await findEpisode(subtitlesRoute[1]);
      if(!ep)throw new HttpError(404,'Серия не найдена.');
      return json(req,res,{tracks:await subtitles.tracks(ep)});
    }
    throw new HttpError(404,'Маршрут не найден.');
  }
  async function handleRead(req,res,url){
    if(url.pathname.startsWith('/api/'))return handleApiGet(req,res,url);
    const interstitial=/^\/media\/interstitial\/([a-f0-9]{32})$/.exec(url.pathname);
    if(interstitial){
      const file=interstitials?.file(interstitial[1]);
      if(!file)throw new HttpError(404,'Заставка недоступна.');
      return serveFile(req,res,file,'video/mp4');
    }
    const media=/^\/media\/([a-z0-9_-]{1,80})\/(\d{1,2})$/i.exec(url.pathname);
    if(media)return handleMedia(req,res,media);
    const subtitleFile=/^\/subtitles\/([a-z0-9_-]{1,80})\/(\d{1,2})\.vtt$/i.exec(url.pathname);
    if(subtitleFile){
      const ep=await findEpisode(subtitleFile[1]);
      if(!ep)throw new HttpError(404,'Серия не найдена.');
      const file=await subtitles.vttFile(ep,Number(subtitleFile[2]));
      return serveFile(req,res,file,'text/vtt; charset=utf-8');
    }
    const showPage=/^\/shows\/([a-z0-9_-]{1,80})$/i.exec(url.pathname);
    if(showPage){
      if(!isKnownShow(showPage[1])){
        if(req.headers.accept?.includes('text/html'))return serveNotFound(req,res,root);
        throw new HttpError(404,'Шоу не найдено.');
      }
      return serveAsset(req,res,path.join(root,'public','show.html'),'text/html; charset=utf-8');
    }
    const filmArt=/^\/art\/films\/([a-z0-9_-]{1,80})\.jpg$/i.exec(url.pathname);
    if(filmArt&&isKnownFilm(filmArt[1]))return serveAsset(req,res,path.join(filmArtDir,filmArt[1]+'.jpg'),'image/jpeg');
    const versionedArt=/^\/art\/v2\/([a-z0-9_-]+-[a-f0-9]{16}\.jpg)$/i.exec(url.pathname);
    if(versionedArt)return serveAsset(req,res,path.join(root,'public','art','v2',versionedArt[1]),'image/jpeg',{immutable:true});
    const art=/^\/art\/([a-z0-9_-]{1,80})\.jpg$/i.exec(url.pathname);
    if(art&&isKnownShow(art[1]))return serveAsset(req,res,path.join(root,'public','art',`${art[1]}.jpg`),'image/jpeg');
    if(Object.hasOwn(ASSETS,url.pathname)){
      const [file,type]=ASSETS[url.pathname];
      return serveAsset(req,res,path.join(root,'public',file),type);
    }
    if(req.headers.accept?.includes('text/html'))return serveNotFound(req,res,root);
    throw new HttpError(404,'Страница не найдена.');
  }
  async function handleLive(req,res,pathname){
    if(req.method!=='GET')throw new HttpError(405,'Live HLS accepts GET.');
    res.setHeader('Access-Control-Allow-Origin','*');
    res.setHeader('Access-Control-Expose-Headers','Content-Range, Accept-Ranges');
    res.setHeader('Cross-Origin-Resource-Policy','cross-origin');
    if(pathname===LIVE_LOGO)return serveAsset(req,res,logo,'image/png');
    if(pathname===LIVE_PLAYLIST){
      const playlist=await live.playlist();
      if(!playlist)return json(req,res,{error:'Эфир готовится.'},503,{'Retry-After':'1'});
      res.writeHead(200,{'Content-Type':'application/x-mpegURL','Cache-Control':'no-store','Content-Length':Buffer.byteLength(playlist)});
      return res.end(playlist);
    }
    const match=LIVE_SEGMENT.exec(pathname);
    const file=match&&live.file(match[1]);
    if(!file)throw new HttpError(404,'Сегмент эфира недоступен.');
    return serveFile(req,res,file,'video/mp2t',{cacheControl:'public, max-age=60'});
  }
  const server=http.createServer(async(req,res)=>{
    securityHeaders(res);
    try{
      const url=new URL(req.url,'http://127.0.0.1');
      if(isLoopback(req.socket.remoteAddress))accessControl.checkHost(req);
      else if(!lan.allowsRequest(req,url.pathname,req.socket.localPort)&&!lan.allowsRemoteRequest(req,url.pathname,req.socket.localPort))throw new HttpError(403,'Этот маршрут доступен только на компьютере с NEON TV.');
      if(closing)throw new HttpError(503,'Канал перезапускается.');
      if(url.pathname.startsWith('/live/'))return await handleLive(req,res,url.pathname);
      if(req.method==='GET'||req.method==='HEAD')return await handleRead(req,res,url);
      if(!['POST','PATCH'].includes(req.method)){res.setHeader('Allow','GET, HEAD, POST, PATCH');throw new HttpError(405,'Метод не поддерживается.');}
      return await handleMutation(req,res,url);
    }catch(error){
      let status=error.status??(error.code==='ENOENT'?404:500),message,code=error instanceof HttpError?error.code:'SERVER_ERROR';
      if(error.code==='STORAGE_ERROR'){status=500;code='STORAGE_ERROR';message=STORAGE_MESSAGE;}
      else if(error.code==='REAPPROVAL_REQUIRED'){status=409;code='REAPPROVAL_REQUIRED';message=error.message;}
      if(code==='CAST_FAILED')message=error.message;
      if(status>=500)logger.error('request.failed',error);
      message??=status<500&&error instanceof HttpError?error.message:status===404?'Файл недоступен.':'Канал временно недоступен. Обнови страницу пульта.';
      if(!res.headersSent){
        json(req,res,{error:message,code},status,status===413?{Connection:'close'}:{});
      }else res.destroy();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  server.on('clientError',(_error,socket)=>{if(socket.writable)socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');});
  async function listen(){
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,lan.bind,()=>{server.off('error',reject);resolve();});});
    accessControl=makeAccess(server.address().port);
    logger.info('channel.started',{port:server.address().port,version:VERSION});
    let streaming=false,lastForecast=null;
    interval=setInterval(async()=>{
      if(streaming||!clients.size)return;streaming=true;
      try{
        const frames=[`event: state\ndata: ${JSON.stringify(await health())}\n\n`];
        try{const token=await forecastToken();if(lastForecast!==null&&token!==lastForecast)frames.push(`event: forecast\ndata: ${JSON.stringify({token})}\n\n`);lastForecast=token;}catch{/* health already reports a degraded schedule */}
        const body=frames.join('');
        for(const res of clients){if(res.writableLength>256*1024){res.end();clients.delete(res);}else res.write(body);}
      }
      catch(error){logger.warn('events.refresh.failed',error);}finally{streaming=false;}
    },2000);interval.unref();
    if(autoScan){
      const scan=()=>{try{library.scan();}catch(error){logger.warn('library.scan.failed',error);}};
      scan();scanTimer=setInterval(scan,Math.max(30000,config.scanIntervalMs??120000));scanTimer.unref();
    }
    if(autoPlayout)void playout.start();
    void cast.recover(server.address().port).catch(error=>logger.warn('cast.recovery.failed',error));
    airMonitor.start();
    await stateBackup.start();
    return `http://127.0.0.1:${server.address().port}`;
  }
  async function close(){
    if(closing)return;closing=true;clearInterval(interval);clearInterval(scanTimer);
    for(const client of clients)client.end();clients.clear();
    const stopped=new Promise(resolve=>server.close(resolve));server.closeIdleConnections();
    const force=setTimeout(()=>server.closeAllConnections(),2000);force.unref();
    await cast.close();await live.close();await playout.stop();await interstitials?.close();await transcoder.close();await subtitles?.close?.();await audioNormalization.flush();await library.close?.();await mutation;await channel.close?.();await airMonitor.close();await stateBackup.close();await stopped;clearTimeout(force);await logger.close?.();
  }
  return {server,listen,close,library,channel,transcoder,health,playout,stateBackup,live};
}
