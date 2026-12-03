const DEFAULT_INTERVAL_MS = 25_000;
const HEARTBEAT_TTL_MS = 45_000;
const FILM_FORECAST_REFRESH_MS = 5 * 60 * 1000;
const FILM_WARMUP_HOURS = 24;
const NEAR_TERM_FILM_MS = 2 * 60 * 60 * 1000;
const NEAR_TERM_PRIORITY = -20;
const FILM_WARMUP_PRIORITY = -100;

/** Keeps the next few broadcasts warm even when no browser is connected. */
export class PlayoutWarmup {
  constructor({channel,library,transcoder,prepareInterstitials,logger=console,intervalMs=DEFAULT_INTERVAL_MS,initialDelayMs=5_000,now=Date.now,setIntervalFn=setInterval,clearIntervalFn=clearInterval,setTimeoutFn=setTimeout,clearTimeoutFn=clearTimeout}={}) {
    if(!channel?.getSchedule||!library?.getEpisodes||!transcoder?.prepare)throw new TypeError('channel, library and transcoder are required');
    this.channel=channel;this.library=library;this.transcoder=transcoder;this.prepareInterstitials=prepareInterstitials;this.logger=logger;this.intervalMs=intervalMs;this.initialDelayMs=initialDelayMs;this.now=now;this.setIntervalFn=setIntervalFn;this.clearIntervalFn=clearIntervalFn;this.setTimeoutFn=setTimeoutFn;this.clearTimeoutFn=clearTimeoutFn;
    this.timer=null;this.initialTimer=null;this.running=null;this.stopped=false;this.viewerHeartbeat=null;this.viewerKeys=new Set();this.viewerKeysAt=0;this.warmupKeys=new Set();this.scheduledFilmKeys=new Set();this.filmForecastItems=[];this.filmForecastUntil=0;this.filmForecastSignature='';this.filmForecastRevision='';this.lastErrorLog=-Infinity;
  }
  heartbeat({id,start,track=0}={}) {
    if(typeof id!=='string'||!id||!Number.isFinite(start)||!Number.isInteger(track)||track<0)return;
    this.viewerHeartbeat={id,start,track,at:this.now()};
  }
  setViewerProtectedKeys(keys=[]) {
    this.viewerKeys=new Set(Array.isArray(keys)?keys.filter(key=>typeof key==='string'):[]);
    this.viewerKeysAt=this.now();
    this.#applyProtection();
  }
  #applyProtection(){
    this.transcoder.setProtectedKeys?.([...new Set([...this.viewerKeys,...this.warmupKeys])]);
    this.transcoder.setScheduledKeys?.([...this.scheduledFilmKeys]);
  }
  #logError(error){
    const time=this.now();if(time-this.lastErrorLog<30_000)return;this.lastErrorLog=time;
    try{this.logger.warn?.('playout.warmup.failed',error);}catch{}
  }
  runOnce(){
    if(this.stopped||this.running)return this.running;
    const task=this.#run().catch(error=>{this.#logError(error);}).finally(()=>{if(this.running===task)this.running=null;});
    this.running=task;return task;
  }
  async #run(){
    if(this.now()-this.viewerKeysAt>=60_000){this.viewerKeys.clear();this.viewerHeartbeat=null;}
    const ready=await this.library.getEpisodes();if(this.stopped)return;
    const byId=new Map(ready.map(ep=>[ep.id,ep]));
    const readyFilms=ready.filter(ep=>ep.kind==='film');
    const filmSignature=JSON.stringify(readyFilms.map(ep=>[ep.id,ep.size,ep.mtime]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    const revisionOf=schedule=>JSON.stringify([schedule.revision??null,schedule.pending?.revision??null,schedule.pending?.effectiveAt??null]);
    let schedule;
    if(!readyFilms.length){
      this.filmForecastItems=[];this.filmForecastUntil=0;this.filmForecastSignature='';this.filmForecastRevision='';this.scheduledFilmKeys.clear();
      schedule=await this.channel.getSchedule({count:3});
    }else{
      const refreshForecast=async()=>{
        // Only approved, ready films justify the channel's more expensive
        // day-range calculation. Refresh it periodically and on source/plan changes.
        schedule=await this.channel.getSchedule({count:3,hours:FILM_WARMUP_HOURS});
        this.filmForecastItems=(schedule.upcoming??[]).filter(item=>{const ep=byId.get(item.id);return item.kind==='film'||ep?.kind==='film';});
        this.filmForecastUntil=this.now()+FILM_FORECAST_REFRESH_MS;
        this.filmForecastSignature=filmSignature;
        this.filmForecastRevision=revisionOf(schedule);
      };
      if(this.now()>=this.filmForecastUntil||filmSignature!==this.filmForecastSignature){
        await refreshForecast();
      }else{
        schedule=await this.channel.getSchedule({count:3});
        if(revisionOf(schedule)!==this.filmForecastRevision)await refreshForecast();
      }
      this.scheduledFilmKeys=new Set(this.filmForecastItems.map(item=>`${item.id}/0`));
    }
    if(this.stopped)return;
    await this.channel.recordAiring?.(schedule.current);
    if(this.stopped)return;
    const upcoming=(schedule.upcoming??[]).slice(0,2);
    const current=byId.get(schedule.current?.id);
    const heartbeat=this.viewerHeartbeat;
    const matchingHeartbeat=heartbeat&&this.now()-heartbeat.at<HEARTBEAT_TTL_MS&&heartbeat.id===schedule.current?.id&&heartbeat.start===schedule.current?.start;
    const currentTrack=matchingHeartbeat?heartbeat.track:0;
    const warmup=[];
    if(schedule.phase!=='bumper'&&current)warmup.push({ep:current,track:currentTrack,priority:20});
    for(const item of upcoming){const ep=byId.get(item.id);if(ep)warmup.push({ep,track:0,priority:-20});}
    const now=this.now();
    const filmItems=readyFilms.length?this.filmForecastItems:[];
    for(const item of filmItems){
      const ep=byId.get(item.id);
      const dueIn=Number(item.start)-now;
      if(!ep||!Number.isFinite(dueIn)||dueIn<0||dueIn>FILM_WARMUP_HOURS*60*60*1000)continue;
      warmup.push({ep,track:0,priority:dueIn<=NEAR_TERM_FILM_MS?NEAR_TERM_PRIORITY:FILM_WARMUP_PRIORITY});
    }
    const unique=[...warmup.reduce((jobs,job)=>{const key=`${job.ep.id}/${job.track}`,prior=jobs.get(key);if(!prior||job.priority>prior.priority)jobs.set(key,job);return jobs;},new Map()).values()];
    this.warmupKeys=new Set([...unique.filter(({ep})=>ep.id===current?.id||upcoming.some(item=>item.id===ep.id)).map(job=>`${job.ep.id}/${job.track}`)]);this.#applyProtection();
    // Enqueue the current source before fingerprinting future sources. Parallel
    // prepare calls can let a faster future file occupy the encoder first.
    for(const {ep,track,priority} of unique){
      if(this.stopped)return;
      try{await this.transcoder.prepare(ep,track,{priority});}
      catch(error){this.#logError(error);}
    }
    if(!this.stopped&&typeof this.prepareInterstitials==='function'){
      try{Promise.resolve(this.prepareInterstitials(schedule)).catch(error=>this.#logError(error));}
      catch(error){this.#logError(error);}
    }
  }
  start(){
    if(this.stopped)throw new Error('Playout warmup is stopped');
    if(this.timer)return this.running??Promise.resolve();
    this.timer=this.setIntervalFn(()=>{void this.runOnce();},this.intervalMs);this.timer?.unref?.();
    this.initialTimer=this.setTimeoutFn(()=>{this.initialTimer=null;void this.runOnce();},this.initialDelayMs);this.initialTimer?.unref?.();
    return Promise.resolve();
  }
  async stop(){
    if(this.stopped)return this.running??Promise.resolve();
    this.stopped=true;if(this.timer!==null)this.clearIntervalFn(this.timer);this.timer=null;if(this.initialTimer!==null)this.clearTimeoutFn(this.initialTimer);this.initialTimer=null;
    await this.running;
  }
}
