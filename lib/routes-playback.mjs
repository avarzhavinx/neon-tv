import {HttpError} from './http.mjs';
import {publicEpisode,publicPlaybackEpisode,publicAudio,publicMediaMessage,airResumesAt,withNextStartsAt} from './http-dto.mjs';

/**
 * Schedule, playback and prepare handlers. Playback inspection is passive; the explicit heartbeat POST and the
 * on-air-limited `GET /api/prepare` may enqueue transcoding.
 */
export function createPlaybackRoutes({channel,transcoder,playout,interstitials,logger,view,version}){
  const findEpisode=id=>view.findReady(id);
  const readSchedule=async count=>{
    const schedule=await channel.getSchedule({count});
    return channel.annotateAirings?.(schedule)??schedule;
  };
  const prefetchNext=async upcoming=>{
    for(const next of upcoming.slice(0,2)){
      const episode=await findEpisode(next.id);
      if(episode)void transcoder.prepare(episode,0,{priority:-10}).catch(error=>logger.warn('prefetch.failed',error));
    }
  };
  async function passiveMedia(episode,track){
    const url=`/media/${episode.id}/${track}`;
    if(await transcoder.cachedFile(episode,track))return {status:'ready',url,progress:100};
    const job=transcoder.publicStatus?.().jobs?.find(item=>item.id===episode.id&&item.track===track);
    if(job&&['queued','encoding','error'].includes(job.status)){
      const media={status:job.status,url,progress:Number.isFinite(job.progress)?job.progress:0};
      const message=publicMediaMessage(job.message);if(message)media.message=message;return media;
    }
    return {status:'queued',url,progress:0};
  }
  async function scheduleResponse(count){
    const data=await readSchedule(Math.max(3,count));
    const current=data.current&&await findEpisode(data.current.id);
    const onAir=data.phase!=='bumper'&&data.current;
    if(!current&&data.phase!=='bumper')throw new HttpError(503,'Текущая серия недоступна.','EMPTY_LIBRARY');
    data.audioTracks=current?.audio?.length??current?.audioTracks??0;
    // This endpoint is an observational schedule snapshot. Viewer protection is refreshed only by playback POST.
    data.media=onAir?await passiveMedia(current,0):{status:'bumper',progress:0};
    data.audio=Array.from({length:data.audioTracks},(_,index)=>({index,language:current.audio?.[index]?.language||'',title:current.audio?.[index]?.title||`Дорожка ${index+1}`}));
    const counts=await view.get(),plan=await channel.getPlan();
    data.episodeCount=plan.enabledShows.reduce((sum,id)=>sum+(counts.byShow.get(id)?.length??0),0);
    data.showCounts=Object.fromEntries([...counts.byShow].map(([id,list])=>[id,list.length]));
    data.backendVersion=version;
    const resumes=airResumesAt(data);if(resumes!==undefined)data.nextStartsAt=resumes;
    const interstitial=interstitials?.current(data);
    if(interstitial)data.interstitial=interstitial;
    data.upcoming=data.upcoming.slice(0,count-1);
    return data;
  }
  async function playbackResponse(requestedTrack,{head=false,heartbeat=false}={}){
    const data=await readSchedule(4);
    const current=data.current&&await findEpisode(data.current.id);
    if(!current&&data.phase!=='bumper')throw new HttpError(503,'Текущая серия недоступна.','EMPTY_LIBRARY');
    const onAir=data.phase!=='bumper'&&current;
    const audio=current?publicAudio(current):[],audioTracks=audio.length;
    const selectedTrack=requestedTrack<audioTracks?requestedTrack:0;
    const upcoming=await Promise.all((data.upcoming??[]).slice(0,3).map(async item=>publicPlaybackEpisode(item,await findEpisode(item.id))));
    const protectedKeys=[...(onAir?[`${current.id}/${selectedTrack}`]:[]),...upcoming.slice(0,2).map(ep=>`${ep.id}/0`)];
    if(!head&&heartbeat){
      await channel.recordAiring?.(data.current);
      if(onAir)playout.heartbeat({id:current.id,start:data.current.start,track:selectedTrack});
      playout.setViewerProtectedKeys(protectedKeys);
      interstitials?.prepare(data);
    }
    let media;
    if(!onAir){
      media={status:'bumper',progress:0};
    }else if(audioTracks===0){
      media={status:'error',progress:0,message:'Для этой серии нет звуковых дорожек.'};
    }else if(head){
      const cached=await transcoder.cachedFile(current,selectedTrack);
      media={status:cached?'ready':'queued',url:`/media/${current.id}/${selectedTrack}`,progress:cached?100:0};
    }else if(heartbeat){
      const result=await transcoder.prepare(current,selectedTrack,{priority:100});
      const status=['ready','queued','encoding','error'].includes(result?.status)?result.status:'error';
      media={status,url:`/media/${current.id}/${selectedTrack}`,progress:Number.isFinite(result?.progress)?Math.max(0,Math.min(100,result.progress)):0};
      const message=publicMediaMessage(result?.message);
      if(message)media.message=message;
    }else{
      media=await passiveMedia(current,selectedTrack);
    }
    if(!head&&heartbeat)await prefetchNext(upcoming);
    const interstitial=interstitials?.current(data);
    return withNextStartsAt(data,{
      now:data.now,
      timeZone:data.timeZone||'Europe/Rome',
      phase:data.phase,
      current:publicPlaybackEpisode(data.current,current),
      next:upcoming[0]??null,
      upcoming,
      audio,
      audioTracks,
      selectedTrack,
      media,
      revision:data.revision,
      ready:true,
      ...(interstitial?{interstitial}:{}),
      ...(data.specials!==undefined?{specials:data.specials}:{}),
      ...(data.block?{block:data.block}:{}),
      ...(Number.isFinite(data.cycleHours)?{cycleHours:data.cycleHours}:{}),
    });
  }
  async function onAirResponse({head=false}={}){
    const data=await readSchedule(4);
    const interstitial=interstitials?.current(data);
    const upcoming=(data.upcoming??[]).slice(0,3).map(publicEpisode);
    return withNextStartsAt(data,{now:data.now,timeZone:data.timeZone||'Europe/Rome',phase:data.phase,current:publicEpisode(data.current),next:upcoming[0]??null,upcoming,revision:data.revision,...(interstitial?{interstitial}:{}),...(data.specials!==undefined?{specials:data.specials}:{})});
  }
  /** HEAD never enqueues; GET only for the episode on air or the very next one. */
  async function prepareResponse(id,track,{head=false}={}){
    const ep=await findEpisode(id);
    if(!ep||track>=(ep.audio?.length??ep.audioTracks))throw new HttpError(404,'Дорожка не найдена.');
    if(head)return {status:await transcoder.cachedFile(ep,track)?'ready':'queued'};
    const data=await channel.getSchedule({count:2});
    const allowed=new Set([data.phase!=='bumper'?data.current?.id:null,data.upcoming?.[0]?.id].filter(Boolean));
    if(!allowed.has(id))throw new HttpError(403,'Подготовка доступна только для текущей и следующей серии.','NOT_ON_AIR');
    return transcoder.prepare(ep,track,{priority:90});
  }
  return {findEpisode,scheduleResponse,playbackResponse,onAirResponse,prepareResponse};
}
