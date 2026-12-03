import {HttpError} from './http.mjs';
import {FILM_BY_ID} from './films.mjs';
import {SHOWS} from './catalogue.mjs';
import {stripLocalReleaseTail} from './release-overrides.mjs';
import {cleanEmbeddedTitle} from '../public/titles.js';

const SHOW_TITLE_BY_ID=Object.freeze(Object.fromEntries(SHOWS.map(show=>[show.id,show.title])));

const PUBLIC_EPISODE_FIELDS=['id','showId','showTitle','season','episode','number','title','duration','start','end','blockTitle','blockId','kind','filmId','holiday','special','premiere'];
export function canonicalEpisodeTitles(episode){
  if(!episode)return null;
  const result={...episode};
  if(episode.kind==='film'){
    const film=FILM_BY_ID[episode.filmId??episode.showId];
    if(film){result.title=film.title;result.showTitle=film.title;}
  }else{
    if(SHOW_TITLE_BY_ID[episode.showId])result.showTitle=SHOW_TITLE_BY_ID[episode.showId];
    if(typeof result.title==='string')result.title=stripLocalReleaseTail(result.title);
  }
  return result;
}
export function publicEpisode(episode){
  if(!episode)return null;
  const canonical=canonicalEpisodeTitles(episode);
  return Object.fromEntries(PUBLIC_EPISODE_FIELDS.filter(key=>canonical[key]!==undefined).map(key=>[key,canonical[key]]));
}
/** Playback titles come only from inspected embedded metadata or a verified guide entry. */
export function publicPlaybackEpisode(airing, libraryEpisode){
  if(!airing)return null;
  const result=publicEpisode(airing);
  if(result.kind==='film')return result;
  const guideTitle=airing.holiday?.confidence==='verified'&&typeof airing.holiday.title==='string'
    ?airing.holiday.title.trim():'';
  const embeddedTitle=cleanEmbeddedTitle({...airing,...libraryEpisode},stripLocalReleaseTail(libraryEpisode?.embeddedTitle));
  const number=result.episode??result.number??libraryEpisode?.episode??libraryEpisode?.number;
  result.title=guideTitle||embeddedTitle||(number==null?'Серия':`Серия ${number}`);
  if(result.holiday&&!guideTitle){
    result.holiday={...result.holiday};
    delete result.holiday.title;
  }
  if(result.season===undefined&&libraryEpisode?.season!==undefined)result.season=libraryEpisode.season;
  if(result.episode===undefined&&libraryEpisode?.episode!==undefined)result.episode=libraryEpisode.episode;
  if(result.number===undefined&&libraryEpisode?.number!==undefined)result.number=libraryEpisode.number;
  return result;
}
export function episodeOrder(a,b){
  return Number(a.season)-Number(b.season)||Number(a.episode??a.number)-Number(b.episode??b.number)||String(a.id).localeCompare(String(b.id),'en',{numeric:true});
}
export function pageInteger(url,name,{fallback,min,max}={}){
  if(!url.searchParams.has(name))return fallback;
  const raw=url.searchParams.get(name);
  if(!/^\d+$/.test(raw??''))throw new HttpError(400,`Параметр ${name} должен быть целым неотрицательным числом.`);
  const value=Number(raw);
  if(!Number.isSafeInteger(value)||value<min||value>max)throw new HttpError(400,`Недопустимое значение параметра ${name}.`);
  return value;
}
export function requestCount(url){
  if(url.searchParams.has('count')){
    const n=Number(url.searchParams.get('count'));
    if(!Number.isInteger(n)||n<1||n>256)throw new HttpError(400,'Число передач должно быть от 1 до 256.');
    return n;
  }
  return 8;
}
export function playbackTrack(url){
  if(!url.searchParams.has('track'))return 0;
  const raw=url.searchParams.get('track');
  if(!/^\d+$/.test(raw??''))throw new HttpError(400,'Номер звуковой дорожки должен быть целым неотрицательным числом.');
  const track=Number(raw);
  if(!Number.isSafeInteger(track))throw new HttpError(400,'Номер звуковой дорожки слишком велик.');
  return track;
}
export function publicAudio(episode){
  const source=Array.isArray(episode.audio)?episode.audio:[];
  const count=Array.isArray(episode.audio)?source.length:Number.isInteger(episode.audioTracks)?Math.max(0,episode.audioTracks):0;
  return Array.from({length:count},(_,index)=>({
    index,
    language:typeof source[index]?.language==='string'?source[index].language:'',
    title:typeof source[index]?.title==='string'?source[index].title:`Дорожка ${index+1}`,
  }));
}
export function publicMediaMessage(message){
  if(typeof message!=='string'||!message)return undefined;
  return message.replace(/[A-Za-z]:\\[^\s"'<>]*/g,'исходный файл').replace(/(?:\/(?:[^\s"'<>]+)){2,}/g,'исходный файл').slice(0,240);
}
export function seasonCounts(items){
  const counts=new Map();
  for(const ep of items){const season=Number(ep.season);if(Number.isInteger(season)&&season>0)counts.set(season,(counts.get(season)??0)+1);}
  return [...counts].sort(([a],[b])=>a-b).map(([season,count])=>({season,count}));
}
/** When no episode is on air (long bumper) the UI needs to know when the air resumes; null when unknown. */
export function airResumesAt(data){
  if(!data||(data.phase!=='bumper'&&data.current))return undefined;
  if(Number.isFinite(data.nextStartsAt))return data.nextStartsAt;
  const next=data.upcoming?.find(ep=>Number.isFinite(ep?.start)&&ep.start>(data.now??0));
  if(next)return next.start;
  return Number.isFinite(data.pending?.effectiveAt)?data.pending.effectiveAt:null;
}
export const withNextStartsAt=(data,body)=>{const at=airResumesAt(data);return at===undefined?body:{...body,nextStartsAt:at};};

/**
 * Ready-episode view memoized per library snapshot. LibraryManager replaces `state` on every change, so identity of
 * state (plus source availability) is a sound version key. Libraries without `state` (test doubles) are never cached.
 */
export function createLibraryView(library){
  let memo=null;
  async function get(){
    const key=library.state?[library.state,library.sourceAvailable,library.sourceValidated,library.filmSourceAvailable,library.filmSourceValidated]:null;
    if(key&&memo&&memo.key.every((v,i)=>v===key[i]))return memo.value;
    const ready=await library.getEpisodes();
    const byShow=new Map();
    for(const ep of ready){if(ep.kind==='film')continue;const list=byShow.get(ep.showId);if(list)list.push(ep);else byShow.set(ep.showId,[ep]);}
    for(const list of byShow.values())list.sort(episodeOrder);
    const value={ready,byShow};
    if(key)memo={key,value};
    return value;
  }
  async function findReady(id){
    if(typeof library.getReadyEpisode==='function')return library.getReadyEpisode(id);
    return (await get()).ready.find(ep=>ep.id===id);
  }
  return {get,findReady};
}
