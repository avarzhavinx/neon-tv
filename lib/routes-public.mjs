import {HttpError} from './http.mjs';
import {SHOWS} from './catalogue.mjs';
import {FILMS,FILM_BY_ID} from './films.mjs';
import {MAX_SCHEDULE_COUNT} from '../schedule.mjs';
import {canonicalEpisodeTitles,publicEpisode,pageInteger,seasonCounts,withNextStartsAt} from './http-dto.mjs';

const SHOW_BY_ID=new Map(SHOWS.map(show=>[show.id,show]));
export const isKnownShow=id=>SHOW_BY_ID.has(id);
export const isKnownFilm=id=>Object.hasOwn(FILM_BY_ID,id);

/** Public DTO builders (shows, queue, summary, health). Library-wide lists come from the per-version memoized view. */
export function createPublicRoutes({library,channel,transcoder,view,filmPosters=new Set(),version,started=Date.now()}){
  const showMemo=new Map();
  const readSchedule=async options=>{
    const schedule=await channel.getSchedule(options);
    return channel.annotateAirings?.(schedule)??schedule;
  };
  async function publicShow(showId){
    const definition=SHOW_BY_ID.get(showId);
    if(!definition)throw new HttpError(404,'Шоу не найдено.');
    const canMemo=Boolean(channel.state&&library.state&&typeof channel.now==='function');
    const channelState=channel.state??{};
    const librarySnapshot=library.state?.revision??library.state;
    const scheduleRevision=channelState.revision??null;
    const pending=channelState.pending;
    const rollingSecond=Math.floor((typeof channel.now==='function'?channel.now():Date.now())/1000);
    const seed=[librarySnapshot,scheduleRevision,pending?.revision??null,pending?.effectiveAt??null,rollingSecond];
    const cached=showMemo.get(showId);
    if(canMemo&&cached?.seed.length===seed.length&&cached.seed.every((part,index)=>part===seed[index]))return cached.value;
    const ready=(await view.get()).byShow.get(showId)??[];
    const schedule=await readSchedule({count:MAX_SCHEDULE_COUNT,hours:24});
    const now=Number.isFinite(schedule.now)?schedule.now:Date.now(),until=now+24*60*60*1000;
    const current=schedule.current?.showId===showId?publicEpisode(schedule.current):null;
    const upcoming=(schedule.upcoming??[]).filter(ep=>ep.showId===showId&&Number.isFinite(ep.start)&&ep.start>=now&&ep.start<until).map(publicEpisode);
    const value=withNextStartsAt(schedule,{show:{id:definition.id,title:definition.title,description:definition.description,readyCount:ready.length,seasons:seasonCounts(ready)},now,timeZone:schedule.timeZone||'Europe/Rome',revision:schedule.revision,phase:schedule.phase,current,upcoming});
    if(canMemo)showMemo.set(showId,{seed:[librarySnapshot,schedule.revision??scheduleRevision,schedule.pending?.revision??pending?.revision??null,schedule.pending?.effectiveAt??pending?.effectiveAt??null,Math.floor(now/1000)],value});
    return value;
  }
  async function publicShowEpisodes(showId,url){
    const definition=SHOW_BY_ID.get(showId);
    if(!definition)throw new HttpError(404,'Шоу не найдено.');
    const q=url.searchParams.get('q')??'';
    if(q.length>100)throw new HttpError(400,'Поисковый запрос не должен превышать 100 символов.');
    const rawSeason=url.searchParams.get('season');
    let season=null;
    if(rawSeason!==null&&rawSeason!==''){
      if(!/^\d+$/.test(rawSeason)||!Number.isSafeInteger(Number(rawSeason))||Number(rawSeason)<1)throw new HttpError(400,'Сезон должен быть положительным целым числом.');
      season=Number(rawSeason);
    }
    const offset=pageInteger(url,'offset',{fallback:0,min:0,max:1_000_000});
    const limit=pageInteger(url,'limit',{fallback:30,min:1,max:100});
    const ready=(await view.get()).byShow.get(showId)??[];
    const normalized=q.toLocaleLowerCase();
    const filtered=ready.filter(ep=>(season===null||Number(ep.season)===season)&&(!normalized||`${ep.title??''} ${ep.id??''}`.toLocaleLowerCase().includes(normalized)));
    return {showId,episodes:filtered.slice(offset,offset+limit).map(ep=>({id:ep.id,title:ep.title,season:ep.season,episode:ep.episode,number:ep.number,duration:ep.duration})),total:filtered.length,offset,limit,seasons:seasonCounts(ready)};
  }
  async function publicFilms(){
    const lib=await library.publicSummary();
    const byId=new Map((lib.films??[]).map(row=>[row.id,row]));
    const films=FILMS.map(({id,title,originalTitle,year,tags,holidayWindow})=>{
      const row=byId.get(id);
      return {id,title,originalTitle,year,tags,...(holidayWindow?{holidayWindow}:{}),status:row?.status??'empty',ready:Boolean(row?.readyCount),...(filmPosters.has(id)?{poster:'/art/films/'+id+'.jpg'}:{})};
    });
    let schedule;
    if(films.some(film=>film.ready)){
      try{schedule=await readSchedule({hours:168});}
      catch(error){if(error.code!=='EMPTY_LIBRARY')throw error;}
    }
    const now=schedule?.now??Date.now();
    const current=schedule?.phase!=='bumper'&&schedule?.current?.kind==='film'?publicEpisode(schedule.current):null;
    const upcoming=(schedule?.upcoming??[]).filter(item=>item.kind==='film'&&item.start>now).map(publicEpisode);
    return {films,current,upcoming,now,timeZone:schedule?.timeZone||channel.timeZone||'Europe/Rome'};
  }
  async function queueStatus(){
    const data=transcoder.publicStatus();
    let all=null;
    const lookup=async id=>{
      if(typeof library.getEpisode==='function')return library.getEpisode(id);
      all??=await library.getEpisodes({readyOnly:false});
      return all.find(ep=>ep.id===id);
    };
    const jobs=[];
    for(const job of data.jobs){const ep=await lookup(job.id);jobs.push({...job,...(ep?{showTitle:ep.showTitle,title:ep.title,episode:ep.number??ep.episode,...(ep.kind==='film'?{kind:ep.kind,filmId:ep.filmId}:{})}:{})});}
    return {...data,jobs};
  }
  async function summary(){
    const lib=await library.publicSummary(),plan=await channel.getPlan();
    const scan={...lib.scan};if(scan.message)scan.message='Проверка не завершена. Проверь доступность диска с видео.';
    return {...lib,scan,shows:lib.shows.map(show=>({...show,enabled:plan.enabledShows.includes(show.id),scheduled:!!plan.pending?.enabledShows.includes(show.id)}))};
  }
  async function health(){
    let live=null,error=null;
    try{const schedule=await channel.getSchedule({count:1});live=withNextStartsAt(schedule,{...canonicalEpisodeTitles(schedule.current),phase:schedule.phase});}
    catch(e){error=e.code==='EMPTY_LIBRARY'?'Нет готовых серий для эфира.':'Программа временно недоступна.';}
    return {version,status:error?'degraded':'ok',uptimeSeconds:Math.floor((Date.now()-started)/1000),now:Date.now(),current:live,error,media:await queueStatus(),library:await summary()};
  }
  return {publicShow,publicShowEpisodes,publicFilms,queueStatus,summary,health};
}
