import {displayAiringTitle,displayShowTitle,displayEpisodeLabel,displayEpisodeName} from './titles.js';
import {timestampOf} from './view-scope.js';
import {episodeKey, liveOffset, broadcastPhase, playbackPresentation, scheduledBumper, playbackToggleAction, SLEEP_MINUTES, sleepState} from './playback-state.js';
import {artwork,editorialShow,loadEditorial} from './editorial-catalogue.js';

const read=(key,fallback)=>{try{return JSON.parse(localStorage.getItem('neon-tv:'+key)??'null')??fallback;}catch{return fallback;}};
const write=(key,value)=>{try{localStorage.setItem('neon-tv:'+key,JSON.stringify(value));}catch{}};
const format=seconds=>{const n=Math.max(0,Math.floor(seconds));return String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');};
const number=ep=>ep?(ep.kind==='film'?'ФИЛЬМ':`S${String(ep.season||1).padStart(2,'0')}E${String(ep.episode??ep.number??1).padStart(2,'0')}`):'';
function bumperEpisode(episode) {
  if (episode.kind === 'film') return [episode.year, Number.isFinite(episode.duration) && `${Math.max(1, Math.round(episode.duration / 60))} мин`].filter(Boolean).join(' · ');
  return displayEpisodeLabel(episode);
}
const setText=(el,text)=>{if(el.textContent!==text)el.textContent=text;};

export function playerShortcut(event){
  if(event.isComposing||event.altKey||event.ctrlKey||event.metaKey)return '';
  const physical={KeyF:'fullscreen',KeyK:'pause',KeyM:'mute',KeyI:'info',Space:'pause',ArrowUp:'louder',ArrowDown:'quieter'};
  const logical={f:'fullscreen',k:'pause',m:'mute',i:'info',' ':'pause',ArrowUp:'louder',ArrowDown:'quieter'};
  return physical[event.code]||logical[event.key?.length===1?event.key.toLowerCase():event.key]||'';
}

// Space scrolls the page: it only pauses when the player has focus or is fullscreen.
export function pauseKeyAllowed(event,{fullscreen=false,focusInside=false}={}){
  const space=event.code==='Space'||event.key===' ';
  return !space||fullscreen||focusInside;
}

// Mute toggle that never leaves a silent "sound on" state: unmuting from volume 0 restores the last audible level.
export function toggleMuteState({volume=.7,muted=false,last=.7}={}){
  if(!(muted||volume<=0))return {volume,muted:true};
  return {volume:volume>0?volume:(last>0?last:.7),muted:false};
}

export function claimWins(message,id,lastClaim){
  return message?.type==='claim'&&typeof message.id==='string'&&message.id!==id&&Number.isFinite(message.at)&&(message.at>lastClaim||message.at===lastClaim&&message.id>id);
}

// Keep the native and in-page fullscreen paths behind the same user action.
// No media source, playback intent or cinema preference changes here.
export function createScreenMode(element,doc,onChange=()=>{}) {
  let fallback=false,pending=false,revision=0,disposed=false;
  const native=()=>doc.fullscreenElement===element||Boolean(doc.fullscreenElement&&element.contains(doc.fullscreenElement));
  const active=()=>fallback||native();
  function sync(){element.classList.toggle('is-fullscreen',active());element.classList.toggle('is-fullscreen-fallback',fallback);doc.body.classList.toggle('tv-fullscreen',active());onChange(active());}
  async function exit(){
    revision++;fallback=false;
    if(native())try{await doc.exitFullscreen();}catch{}
    sync();
  }
  async function toggle(){
    if(disposed)return;
    if(active()){await exit();return;}
    if(pending)return;
    pending=true;const request=++revision;
    try{
      if(typeof element.requestFullscreen!=='function')throw Error('Fullscreen unavailable');
      await element.requestFullscreen();
      if(disposed||request!==revision){if(native())await doc.exitFullscreen();return;}
    }catch{if(!disposed&&request===revision)fallback=true;}
    finally{pending=false;if(!disposed)sync();}
  }
  doc.addEventListener('fullscreenchange',sync);
  return {active,toggle,exit,dispose(){disposed=true;revision++;fallback=false;doc.removeEventListener('fullscreenchange',sync);if(native())void doc.exitFullscreen().catch(()=>{});element.classList.remove('is-fullscreen','is-fullscreen-fallback');doc.body.classList.remove('tv-fullscreen');}};
}

export function createPlayer(site, initialPath='/') {
  const element=document.createElement('section');
  element.id='neon-player';element.className='tv-player';element.setAttribute('aria-label','Плеер прямого эфира');
  element.innerHTML=`
    <div class="tv-titlebar"><span class="tv-brand">NEON<span>TV</span></span><span class="tv-status" id="tv-status" role="status" aria-live="polite" aria-atomic="true">Подключение</span><div class="tv-window-actions"><button id="tv-collapse" type="button" aria-label="Свернуть плеер" title="Свернуть">−</button><button id="tv-dismiss" type="button" aria-label="Остановить и скрыть мини-плеер" title="Остановить">×</button></div></div>
    <div class="tv-stage" id="tv-stage"><video id="tv-video" tabindex="0" aria-label="Трансляция NEON TV" title="Двойной клик — полный экран. F — полный экран, Esc — выход." playsinline muted preload="metadata" disablepictureinpicture><track id="tv-subtitle" kind="subtitles"></video><button id="tv-exit" class="tv-exit" type="button" aria-label="Выйти из большого экрана">× Закрыть</button><div class="tv-scanlines" aria-hidden="true"></div><strong class="tv-countdown" id="tv-countdown" hidden></strong><span class="tv-watermark" aria-hidden="true">NEON<span>TV</span></span><div class="tv-video-labels" id="tv-video-labels" hidden><span id="tv-age" hidden></span><span id="tv-premiere" hidden></span></div><div class="tv-bumper" id="tv-bumper" aria-hidden="true" hidden><div class="tv-bumper-orbit"></div><div class="tv-bumper-card"><span class="tv-bumper-kicker">СЛЕДОМ В ЭФИРЕ</span><strong class="tv-bumper-brand">NEON<span>TV</span></strong><span class="tv-bumper-show" id="tv-bumper-show"></span><span class="tv-bumper-episode" id="tv-bumper-episode"></span></div><div class="tv-bumper-countdown"><span>НАЧАЛО ЧЕРЕЗ</span><strong id="tv-bumper-countdown">08</strong><span>СЕК</span></div></div><span class="tv-sr-only" id="tv-bumper-announcement" aria-live="polite" aria-atomic="true"></span><div class="tv-buffer" id="tv-buffer" role="status" hidden>ЗАГРУЗКА…</div><div class="tv-info" id="tv-info" hidden><div class="tv-info-head"><span>NEON TV · ИНФО</span><time id="tv-info-clock"></time></div><div class="tv-info-row"><span class="tv-info-label">СЕЙЧАС</span><strong id="tv-info-now"></strong><span id="tv-info-now-sub"></span><span class="tv-info-left" id="tv-info-left"></span></div><div class="tv-info-row tv-info-next"><span class="tv-info-label">ДАЛЕЕ</span><strong id="tv-info-next"></strong><span id="tv-info-next-time"></span></div></div><div class="tv-overlay" id="tv-overlay" role="status"><span class="tv-overlay-eyebrow" id="tv-overlay-eyebrow">НА СВОЕЙ ВОЛНЕ</span><strong id="tv-overlay-title">Подключаем эфир</strong><span id="tv-overlay-note"></span><progress id="tv-preparation" max="100" hidden></progress><button id="tv-start" type="button" hidden>Смотреть эфир</button></div><div id="tv-hud" class="tv-hud" role="status" hidden></div><div class="tv-caption"><span id="tv-caption-show">NEON TV</span><span id="tv-caption-audio"></span></div></div>
    <div class="tv-controls" id="tv-controls"><button type="button" id="tv-play" aria-label="Смотреть эфир">▶</button><span class="tv-vol" id="tv-vol"><button type="button" id="tv-mute" aria-label="Без звука" aria-pressed="true">Звук выкл</button><button type="button" id="tv-volpop" aria-label="Регулятор громкости" aria-expanded="false" aria-controls="tv-volume">▴</button><input id="tv-volume" aria-label="Громкость" type="range" min="0" max="1" step="0.05"></span><select id="tv-audio-fs" aria-label="Звуковая дорожка" hidden></select><button type="button" id="tv-subs" aria-pressed="false" title="Субтитры" hidden>Субтитры</button><button type="button" class="tv-live" id="tv-live">● К эфиру</button><button type="button" id="tv-from-start" disabled>Смотреть с начала</button><button type="button" id="tv-info-btn" aria-pressed="false" title="Что в эфире (I)">ИНФО</button><button type="button" id="tv-options" aria-expanded="false" aria-controls="tv-settings">Настройки</button><button type="button" id="tv-theatre" aria-pressed="false">Кино</button><button type="button" id="tv-fullscreen" aria-label="На весь экран">⛶</button></div>
    <div class="tv-programme" role="group" aria-label="Сейчас в эфире"><a id="tv-show-link" href="/collection"><strong id="tv-show-title">Твоя телевизионная волна</strong></a><span class="tv-episode" id="tv-episode"></span><p id="tv-episode-title"></p><div class="tv-timeline"><span id="tv-elapsed">00:00</span><div class="tv-timeline-track" role="progressbar" aria-label="Ход передачи" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i id="tv-progress"></i></div><span id="tv-remaining"></span></div><div class="tv-next"><span>ДАЛЕЕ</span><a id="tv-next-link" href="/programme">Загружаем программу…</a><time id="tv-next-time"></time></div><ol id="tv-upcoming" class="tv-upcoming"></ol><div class="tv-led-clock"><time id="tv-led-time"></time><span>ВРЕМЯ В ЭФИРЕ · РИМ</span></div></div>
    <div class="tv-settings" id="tv-settings" hidden><label>Звуковая дорожка<select id="tv-audio" aria-label="Звуковая дорожка"><option>Дорожка появится при подключении</option></select></label><label>Субтитры<select id="tv-subs-menu" aria-label="Субтитры"><option value="off">Выкл</option></select></label><label>Таймер сна<select id="tv-sleep"><option value="0">Выключен</option>${SLEEP_MINUTES.map(minutes=>`<option value="${minutes}">${minutes} мин</option>`).join('')}</select></label><span id="tv-sleep-note" role="status"></span><button type="button" id="tv-cast" disabled>На телевизор</button><span id="tv-cast-note" role="status"></span><button type="button" id="tv-crt" aria-pressed="true">Эффект ТВ: вкл</button><p>Эфир идёт по часам. После паузы ты возвращаешься к текущему моменту.</p></div>
    <div class="tv-shortcuts">SPACE / K — пауза в плеере <span>M — звук</span><span>↑ / ↓ — громкость</span><span>F / двойной клик — полный экран</span><span>I — инфо</span><span>Esc — выход</span><a href="/about#questions">Помощь зрителю ↗</a></div>`;
  site.insertBefore(element,site.querySelector('[data-route-outlet]'));
  const $=id=>element.querySelector('#'+id),video=$('tv-video'),subTrack=$('tv-subtitle');
  const disposers=[],timers=new Set();
  const sessionRead=(key)=>{try{return sessionStorage.getItem('neon-tv:'+key);}catch{return null;}};const sessionWrite=(key,value)=>{try{sessionStorage.setItem('neon-tv:'+key,value);}catch{}};
  let path=initialPath,active=initialPath==='/'||sessionRead('watch-active')==='1',intent=sessionRead('watch-intent')==='pause'?'pause':'play',snapshot=null,clock={epoch:Date.now(),monotonic:performance.now()},media=null,online=true,blocked=false,buffering=false;
  let actionRevision=0,pauseReason='',hudTimer=null,idleTimer=null;
  let replay=null,sleepDeadline=null,sleepBase=null;
  let audioCaption='',upcomingSignature='',lastHeartbeat=0,heartbeatKey='',currentKey='',sourceKey='',expectedSource='',selectedTrack=0,generation=0,busy=false,controller=null,nextPoll=0,failures=0,dismissed=false,disposed=false,settingsOpen=false,collapsed=false,trackSignature='',lastClaim=0,nativeError='',networkRetries=0,lastBumperAnnouncement='';
  let subs=[],subChoice='off',subRevision=0;
  const now=()=>clock.epoch+(performance.now()-clock.monotonic);
  const listen=(target,type,handler)=>{target.addEventListener(type,handler);disposers.push(()=>target.removeEventListener(type,handler));};
  const later=(fn,delay)=>{const id=setTimeout(()=>{timers.delete(id);if(!disposed)fn();},delay);timers.add(id);return id;};
  const id=crypto.randomUUID(),broadcast=typeof BroadcastChannel==='function'?new BroadcastChannel('neon-tv-playback'):null;
  element.dataset.instance=id;element.dataset.sourceLoads='0';
  const claim=()=>{lastClaim=Date.now();broadcast?.postMessage({type:'claim',id,at:lastClaim});};
  if(broadcast)listen(broadcast,'message',event=>{if(active&&intent==='play'&&claimWins(event.data,id,lastClaim)){sessionWrite('watch-intent','pause');actionRevision++;controller?.abort();intent='pause';pauseReason='other-tab';video.pause();blocked=false;render();notify();}});
  // iOS/iPadOS ignore video.volume (always 1): detect by UA and by a write that does not stick, then offer mute only.
  const volumeSupported=(()=>{
    try{
      const ua=navigator.userAgent||'';if(/iPhone|iPad|iPod/.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1))return false;
      const before=video.volume;video.volume=.5;const ok=Math.abs(video.volume-.5)<.01;video.volume=before;return ok;
    }catch{return false;}
  })();
  element.classList.toggle('no-volume',!volumeSupported);
  const storedVolume=Math.max(0,Math.min(1,Number(read('volume',.7))||0));
  let lastVolume=storedVolume>0?storedVolume:(Math.max(0,Math.min(1,Number(read('lastVolume',.7))||0))||.7);
  if(volumeSupported)video.volume=storedVolume;video.muted=read('muted',true)!==false||(volumeSupported&&storedVolume===0);
  let infoOpen=false,infoTimer=null,stallTimer=null,wasIdle=false;
  const ledClock=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Rome',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const clockText=t=>new Intl.DateTimeFormat('ru-RU',{timeZone:snapshot?.timeZone||'Europe/Rome',hour:'2-digit',minute:'2-digit'}).format(t);
  const current=()=>snapshot?.current;
  const next=()=>snapshot?.next??snapshot?.upcoming?.[0]??(snapshot&&!snapshot.current&&timestampOf(snapshot.nextStartsAt)!==null?{start:timestampOf(snapshot.nextStartsAt),pending:true}:undefined);
  function currentInterstitial(time=now()){
    if(replay)return null;
    const clip=snapshot?.interstitial;
    return clip&&clip.start<=time&&time<clip.end&&broadcastPhase(current(),next(),time)==='bumper'?clip:null;
  }
  const interstitialKey=clip=>clip?`interstitial/${clip.id}@${clip.start-(clip.sourceOffset??0)*1000}`:'';
  function playableSource(time=now()){
    if(replay)return Boolean(expectedSource&&sourceKey===replay.key);
    const clip=currentInterstitial(time);
    return expectedSource&&(clip?sourceKey===interstitialKey(clip):broadcastPhase(current(),next(),time)==='episode');
  }
  function currentOffset(time=now()){
    if(replay)return Number.isFinite(video.currentTime)?video.currentTime:0;
    const clip=currentInterstitial(time);
    if(!clip)return liveOffset(current(),time);
    const elapsed=Math.max(0,(time-clip.start)/1000);
    const offset=(clip.sourceOffset??0)+elapsed;
    return clip.loopSeconds?offset%clip.loopSeconds:offset;
  }
  function notify(){element.dispatchEvent(new CustomEvent('neon:player-state',{bubbles:true,detail:{active,intent,showId:current()?.showId,episodeId:current()?.id,track:selectedTrack,online,broadcast:snapshot?{...snapshot,now:now()}:null}}));}
  const silent=()=>video.muted||(volumeSupported&&video.volume===0);
  function syncSound(){
    const off=silent(),level=off?0:video.volume;
    setText($('tv-mute'),off?'Звук выкл':'Звук вкл');$('tv-mute').setAttribute('aria-pressed',String(off));
    $('tv-volume').value=String(level);$('tv-volume').setAttribute('aria-valuetext',off?'Без звука':Math.round(level*100)+'%');
  }
  function applySound({volume=video.volume,muted=video.muted}){
    if(sleepBase!==null)sleepBase=volume;
    if(volumeSupported)video.volume=volume;video.muted=muted;
    if(volume>0){lastVolume=volume;write('lastVolume',volume);}
    write('volume',volume);write('muted',muted);syncSound();
  }
  function restoreSleepVolume(){
    if(sleepBase!==null&&volumeSupported)video.volume=sleepBase;
    sleepBase=null;
  }
  function updateSleep(){
    if(sleepDeadline===null)return;
    const at=Date.now();
    const state=sleepState(sleepDeadline,at);
    if(state.finished){
      sleepDeadline=null;
      $('tv-sleep').value='0';
      setText($('tv-sleep-note'),'Таймер сработал');
      pause();
      restoreSleepVolume();
      render();
    }else if(state.gain<1&&volumeSupported&&intent==='play'){
      sleepBase??=video.volume;
      video.volume=sleepBase*state.gain;
    }
  }
  function toggleMute(){applySound(toggleMuteState({volume:video.volume,muted:video.muted,last:lastVolume}));if(blocked)resume();}
  function nudgeVolume(step){
    if(!volumeSupported)return false;
    if(silent()){if(step>0)applySound(toggleMuteState({volume:video.volume,muted:video.muted,last:lastVolume}));}
    else{const v=Math.max(0,Math.min(1,Math.round((video.volume+step)*100)/100));applySound({volume:v,muted:v===0});}
    return true;
  }
  function setVolumePopover(open){$('tv-controls').classList.toggle('vol-open',open);$('tv-volpop').setAttribute('aria-expanded',String(open));}
  function setPoster(ep){
    if(ep?.kind==='film'&&ep.filmId)video.poster=artwork(ep.filmId,'');
    else if(ep?.showId)video.poster=artwork(ep.showId);
  }
  void loadEditorial().then(()=>{if(!disposed)setPoster(current());});
  function clearSource(){generation++;sourceKey='';expectedSource='';video.pause();video.removeAttribute('src');video.load();buffering=false;nativeError='';networkRetries=0;}
  function syncMedia(key,url){
    if(key!==sourceKey){
      sourceKey=key;expectedSource=new URL(url,location.href).href;generation++;
      element.dataset.sourceLoads=String(Number(element.dataset.sourceLoads)+1);
      video.src=url;video.load();buffering=true;nativeError='';blocked=false;
    }else if(!video.paused&&video.readyState>=2&&playableSource()&&Math.abs(video.currentTime-currentOffset())>4){
      video.currentTime=currentOffset();
    }
    if(video.readyState>=2&&video.paused&&!blocked)void tryPlay(false);
  }
  let playbackBoundary;
  function watchPlaybackBoundary(until){
    clearTimeout(playbackBoundary);
    if(!Number.isFinite(until)||until<=now())return;
    playbackBoundary=setTimeout(()=>{
      if(disposed)return;
      if(!playableSource()&&!video.paused)video.pause();
      nextPoll=0;void poll(true);render();
    },Math.ceil(until-now()));
  }
  disposers.push(()=>clearTimeout(playbackBoundary));
  function adopt(data){
    snapshot=data;clock={epoch:data.now,monotonic:performance.now()};const key=episodeKey(data.current);
    if(key!==currentKey){
      currentKey=key;
      if(!replay){clearSource();media=null;selectedTrack=data.current?Math.max(0,Number(read('audio:'+data.current.showId,0))||0):0;trackSignature='';audioCaption='';setPoster(data.current);}
      void loadSubtitles(data.current);
    }
  }
  function subOptions(){
    const options=[{value:'off',label:'Выкл'}];
    for(const track of subs){
      if(track.language==='rus'){if(!options.some(o=>o.value==='rus'))options.push({value:'rus',label:'Русские'});}
      else if(track.language==='eng'){if(!options.some(o=>o.value==='eng'))options.push({value:'eng',label:'English'});}
      else options.push({value:String(track.index),label:track.label});
    }
    return options;
  }
  function activeSubTrack(){
    if(subChoice==='off'||!subs.length)return null;
    if(subChoice==='rus'||subChoice==='eng')return subs.find(t=>t.language===subChoice)??null;
    return subs.find(t=>String(t.index)===subChoice)??null;
  }
  function applySubtitles(){
    const track=activeSubTrack();
    if(!track){
      subTrack.mode='disabled';
      if(subTrack.hasAttribute('src'))subTrack.removeAttribute('src');
      subTrack.default=false;
    }else{
      if(subTrack.getAttribute('src')!==track.src)subTrack.src=track.src;
      subTrack.default=true;
      subTrack.mode='showing';
    }
  }
  function renderSubtitles(){
    const options=subOptions(),active=subChoice!=='off';
    const button=$('tv-subs');
    button.hidden=options.length<2;
    button.setAttribute('aria-pressed',String(active));
    const selected=options.find(o=>o.value===subChoice);
    setText(button,active&&selected?`Субтитры: ${selected.label}`:'Субтитры');
    const menu=$('tv-subs-menu');
    menu.replaceChildren(...options.map(o=>new Option(o.label,o.value)));
    menu.value=subChoice;
    menu.disabled=options.length<2;
  }
  function setSubtitles(value){
    subChoice=value;write('subs',value);
    applySubtitles();renderSubtitles();
  }
  function cycleSubtitles(){
    const options=subOptions();
    if(options.length<2)return;
    const index=options.findIndex(o=>o.value===subChoice);
    setSubtitles(options[(index+1)%options.length].value);
    feedback(`Субтитры: ${options.find(o=>o.value===subChoice)?.label??'Выкл'}`);
  }
  async function loadSubtitles(ep){
    const revision=++subRevision;
    if(!ep){subs=[];applySubtitles();renderSubtitles();return;}
    try{
      const response=await fetch('/api/subtitles/'+ep.id,{cache:'no-store',signal:AbortSignal.timeout(8000)});
      if(disposed||revision!==subRevision)return;
      if(!response.ok){subs=[];}
      else{const data=await response.json();subs=Array.isArray(data.tracks)?data.tracks:[];}
      const preference=read('subs','off');
      const options=subOptions();
      subChoice=options.some(o=>o.value===preference)?preference:'off';
      applySubtitles();renderSubtitles();
    }catch{/* subtitles stay off on any failure */}
  }
  function tracks(data){
    const audio=data.audio??[],languages={rus:'Русский',eng:'Английский',jpn:'Японский',ita:'Итальянский',kor:'Корейский',chi:'Китайский',zho:'Китайский',ukr:'Украинский',fra:'Французский',fre:'Французский',deu:'Немецкий',ger:'Немецкий',spa:'Испанский'};
    const labels=audio.map((a,i)=>[languages[a.language?.toLowerCase()]||'Дорожка '+(i+1),a.title].filter(Boolean).join(' · '));
    if(!labels.length)labels.push('Дорожка 1');const signature=JSON.stringify(labels);
    if(signature!==trackSignature){trackSignature=signature;for(const select of [$('tv-audio'),$('tv-audio-fs')])select.replaceChildren(...labels.map((label,index)=>new Option(label,String(index))));$('tv-audio-fs').hidden=labels.length<2;}
    selectedTrack=Number.isInteger(data.selectedTrack)?data.selectedTrack:0;$('tv-audio').value=String(selectedTrack);$('tv-audio-fs').value=String(selectedTrack);$('tv-audio').disabled=false;
    const activeTrack=audio[selectedTrack];
    audioCaption=activeTrack?[activeTrack.language?.toUpperCase(),activeTrack.title].filter(Boolean).join(' · '):'';
  }
  function renderInfo(){
    if(!infoOpen)return;
    const ep=current(),following=next(),clip=currentInterstitial(),time=now(),item=clip||ep;
    const name=entry=>entry?(entry.kind==='film'?'КИНО · '+displayShowTitle(entry):displayShowTitle(entry)):'';
    setText($('tv-info-clock'),clockText(time));
    setText($('tv-info-now'),clip?clip.title:(name(ep)||'Эфир NEON TV'));
    setText($('tv-info-now-sub'),clip?'ЭФИР':displayEpisodeLabel(ep));
    setText($('tv-info-left'),item&&item.end>time?'ещё '+format((item.end-time)/1000):'');
    setText($('tv-info-next'),name(following)||'Скоро узнаем');
    setText($('tv-info-next-time'),following&&Number.isFinite(Number(following.start))?[number(following),clockText(following.start)].filter(Boolean).join(' · '):'');
  }
  function setInfo(on){
    infoOpen=on;$('tv-info').hidden=!on;$('tv-info-btn').setAttribute('aria-pressed',String(on));
    if(infoTimer){clearTimeout(infoTimer);timers.delete(infoTimer);infoTimer=null;}
    if(on){renderInfo();infoTimer=later(()=>{infoTimer=null;setInfo(false);},9000);}
  }
  function render(){
    const ep=replay?.episode??current(),following=next(),time=now(),phase=replay?'episode':broadcastPhase(ep,following,time);
    const clip=currentInterstitial(time);
    const bugs=$('tv-video-labels');
    const showBug=ep&&phase==='episode'&&intent==='play'&&!clip&&!replay;
    bugs.hidden=!showBug;
    if(showBug){
      const age=editorialShow(ep.showId)?.age;
      $('tv-age').hidden=age!=='16+';
      setText($('tv-age'),age==='16+'?age:'');
      $('tv-premiere').hidden=typeof ep.premiere!=='boolean';
      setText($('tv-premiere'),ep.premiere?'ПРЕМЬЕРА':'ПОВТОР');
    }
    const countdown=snapshot?.specials?.countdown;
    const festive=!replay&&countdown&&time>=countdown.start&&time<countdown.end;
    $('tv-countdown').hidden=!festive;
    if(festive)setText($('tv-countdown'),time<countdown.midnight
      ? 'ДО НОВОГО ГОДА · '+format((countdown.midnight-time+999)/1000)
      : 'С НОВЫМ ГОДОМ!');
    element.hidden=!active||(dismissed&&path!=='/');
    const immersive=document.body.classList.contains('tv-theatre')||element.classList.contains('is-fullscreen');element.classList.toggle('is-docked',path!=='/'&&!immersive);element.classList.toggle('is-collapsed',collapsed&&path!=='/'&&!immersive);
    $('tv-collapse').setAttribute('aria-label',collapsed?'Развернуть мини-плеер':'Свернуть мини-плеер');$('tv-collapse').textContent=collapsed?'▣':'−';
    const canPause=playbackToggleAction(intent,blocked)==='pause';
    $('tv-play').textContent=canPause?'Ⅱ':'▶';$('tv-play').setAttribute('aria-label',canPause?'Пауза':'Смотреть эфир');
    $('tv-from-start').hidden=Boolean(replay);
    $('tv-from-start').disabled=!playableSource()||Boolean(clip)||video.readyState<1;
    $('tv-live').classList.toggle('is-return',Boolean(replay));
    syncSound();
    if(clip){
      const label={music:'Клип',ad:'Реклама',promo:'Промо',station:'Ночной эфир',retro:'Ретро-перебивка'}[clip.type]||'Заставка';
      setText($('tv-show-title'),label);setText($('tv-caption-show'),clip.title);$('tv-show-link').href='/programme';
      setText($('tv-episode'),'ЭФИР');setText($('tv-episode-title'),clip.title);
    }else if(ep){const film=ep.kind==='film',title=displayShowTitle(ep);setText($('tv-show-title'),title);setText($('tv-caption-show'),film?'КИНО · '+title:title);$('tv-show-link').href=film?'/cinema':'/shows/'+encodeURIComponent(ep.showId||'');setText($('tv-episode'),number(ep));setText($('tv-episode-title'),displayEpisodeName(ep));}
    if(following){const film=following.kind==='film',title=displayShowTitle(following),label=displayEpisodeLabel(following);setText($('tv-next-link'),(film?'КИНО · ':'')+title+(label?' · '+label:''));$('tv-next-link').href=film?'/cinema':'/shows/'+encodeURIComponent(following.showId||'');setText($('tv-next-time'),clockText(following.start));}
    setText($('tv-caption-audio'),clip?'':audioCaption);
    setText($('tv-led-time'),ledClock.format(time));
    const upcoming=(snapshot?.upcoming??(following&&!following.pending?[following]:[])).slice(0,3);
    const signature=JSON.stringify(upcoming.map(item=>[item.id,item.start]));
    if(signature!==upcomingSignature){
      upcomingSignature=signature;
      $('tv-upcoming').replaceChildren(...upcoming.slice(1).map(item=>{
        const row=document.createElement('li'),stamp=document.createElement('time'),link=document.createElement('a');
        stamp.textContent=clockText(item.start);
        link.href=item.kind==='film'?'/cinema':'/shows/'+encodeURIComponent(item.showId??'');
        link.textContent=displayAiringTitle(item);
        row.append(stamp,link);
        return row;
      }));
    }
    const ready=video.readyState>=2&&Boolean(playableSource(time))&&!video.paused;
    const interlude=!clip&&!ep&&phase==='bumper'&&Number.isFinite(following?.start);
    const bumper=!replay&&intent==='play'&&!interlude&&!(clip&&(ready||blocked))?scheduledBumper(ep,following,time):null;
    element.classList.toggle('is-interlude',interlude);
    const state=playbackPresentation({episode:ep,next:following,now:replay?ep.start:time,intent,media,blocked,online,ready});
    if(replay&&ready&&intent==='play')state.text='Смотрим с начала';
    if(replay&&video.ended){state.text='Передача закончилась';state.action='Смотреть с начала';}
    if(clip&&intent==='play'&&ready){state.state='playing';state.text=clip.type==='music'?'Сейчас в эфире · клип':clip.title;state.overlay=false;}
    if(clip&&intent==='play'&&blocked){state.state='blocked';state.text='Эфир готов к просмотру';state.action='Смотреть со звуком';}
    if(intent==='pause'&&pauseReason==='other-tab'){state.text='Просмотр открыт в другой вкладке';state.action='Продолжить здесь';}
    if(nativeError&&intent==='play'){state.state='error';state.text=nativeError;state.overlay=true;state.action='Повторить';}
    if(buffering&&intent==='play'&&phase==='episode'&&online&&!blocked&&!nativeError&&media?.status==='ready'){state.state='buffering';state.text='Буферизация эфира';state.overlay=false;state.action=null;}
    $('tv-buffer').hidden=state.state!=='buffering';
    element.dataset.state=state.state;setText($('tv-status'),state.text);$('tv-bumper').hidden=!bumper;$('tv-overlay').hidden=!state.overlay||Boolean(bumper);
    if(bumper){
      setText($('tv-bumper-show'),displayShowTitle(following));
      const details=bumperEpisode(following);
      setText($('tv-bumper-episode'),details);
      setText($('tv-bumper-countdown'),String(bumper.secondsRemaining).padStart(2,'0'));
      const bumperKey=episodeKey(following);
      if(bumperKey!==lastBumperAnnouncement){
        setText($('tv-bumper-announcement'),`Скоро в эфире: ${displayAiringTitle(following)}${following.kind==='film'&&details?'. '+details:''}.`);
        lastBumperAnnouncement=bumperKey;
      }
    }else if(lastBumperAnnouncement){
      setText($('tv-bumper-announcement'),'');lastBumperAnnouncement='';
    }
    setText($('tv-overlay-eyebrow'),phase==='bumper'?'ОСТАВАЙСЯ НА НАШЕЙ ВОЛНЕ':'ЛИЧНЫЙ ЭФИР / 24 ЧАСА');
    const followingTitle=following?displayAiringTitle(following):'продолжение эфира';
    setText($('tv-overlay-title'),interlude&&intent==='play'?'Эфир продолжится в '+clockText(following.start):phase==='bumper'&&intent==='play'&&!blocked?'Далее — '+followingTitle:state.text);
    if(interlude&&intent==='play'){setText($('tv-status'),'Перерыв в эфире');setText($('tv-overlay-eyebrow'),'ТЕХНИЧЕСКИЙ ПЕРЕРЫВ · NEON TV');}
    setText($('tv-overlay-note'),state.state==='preparing'?'Первое подключение может занять несколько минут. Можно пока заглянуть в коллекцию.':intent!=='play'?(pauseReason==='other-tab'?'Нажми «Продолжить здесь», чтобы перенести просмотр в эту вкладку.':'Нажми «Продолжить», чтобы вернуться к текущему моменту.'):state.state==='blocked'?'Браузер ждёт твоего нажатия, чтобы включить воспроизведение.':'');
    $('tv-start').hidden=!state.action;if(state.action)setText($('tv-start'),state.action==='Смотреть со звуком'&&video.muted?'Смотреть эфир':state.action);
    const progress=Number(media?.progress);$('tv-preparation').hidden=state.state!=='preparing';if(Number.isFinite(progress))$('tv-preparation').value=Math.max(0,Math.min(100,progress));else $('tv-preparation').removeAttribute('value');
    $('tv-audio').disabled=$('tv-audio-fs').disabled=Boolean(replay)||phase!=='episode';
    renderInfo();
    const item=clip||ep;
    if(item){const elapsed=clip||replay?currentOffset(time):liveOffset(ep,time),position=replay?item.start+elapsed*1000:time,percent=Math.max(0,Math.min(100,(position-item.start)/(item.end-item.start)*100));setText($('tv-elapsed'),format(elapsed));setText($('tv-remaining'),clip||phase==='episode'?'ещё '+format((item.end-position)/1000):bumper?'заставка · '+bumper.secondsRemaining+' с':'');$('tv-progress').style.width=percent+'%';$('tv-progress').parentElement.setAttribute('aria-valuenow',String(Math.round(percent)));}
    document.body.classList.toggle('has-player-dock',active&&!dismissed&&path!=='/');
    document.body.classList.toggle('has-expanded-player-dock',active&&!dismissed&&path!=='/'&&!collapsed);
  }
  async function request(url,options){
    const response=await fetch(url,{cache:'no-store',signal:controller.signal,...options});
    if(!response.ok)throw Object.assign(Error('station'),{status:response.status});
    return response.json();
  }
  let sessionToken;
  async function heartbeat(track){
    const send=async()=>{
      sessionToken??=(await request('/api/session')).csrfToken;
      return request('/api/playback/heartbeat',{
        method:'POST',headers:{'Content-Type':'application/json','X-Neon-Token':sessionToken},body:JSON.stringify({track}),
      });
    };
    try{return await send();}
    catch(error){if(error.status!==403)throw error;sessionToken=undefined;return send();}
  }
  function playGap(){
    if(intent!=='play'||!scheduledBumper(current(),next(),now()))return false;
    const clip=currentInterstitial(),boundary=clip?.end??next().start;
    const ready=clip?.media?.status==='ready';
    video.loop=Boolean(clip?.loopSeconds);
    if(ready)syncMedia(interstitialKey(clip),clip.media.url);
    else if(!video.paused)video.pause();
    watchPlaybackBoundary(boundary);
    online=true;failures=0;nextPoll=Date.now()+Math.min(ready?2000:1000,Math.max(0,boundary-now()));
    render();notify();return true;
  }
  async function poll(force=false){
    if(disposed||!active||busy||(!force&&Date.now()<nextPoll))return;
    const phase=broadcastPhase(current(),next(),now());
    busy=true;const requestRevision=actionRevision;controller=new AbortController();const timeout=setTimeout(()=>controller?.abort(),7000);
    try{
      if(replay||!snapshot||phase!=='episode'||intent!=='play'){
        const data=await request('/api/on-air');if(disposed||requestRevision!==actionRevision)return;adopt(data);
      }
      if(intent==='play'&&!replay){
        const wanted=Math.max(0,Number(read('audio:'+current()?.showId,selectedTrack))||0);
        const key=[episodeKey(current()),broadcastPhase(current(),next(),now()),wanted].join('/');
        const pulse=key!==heartbeatKey||Date.now()-lastHeartbeat>=15000;
        const data=pulse
          ?await heartbeat(wanted)
          :await request('/api/playback?track='+wanted);
        if(disposed||requestRevision!==actionRevision)return;
        if(pulse){lastHeartbeat=Date.now();heartbeatKey=key;}
        adopt(data);tracks(data);media=data.media;online=true;failures=0;
        if(playGap())return;
        video.loop=false;
        if(media?.status==='ready')syncMedia(episodeKey(current())+'/'+selectedTrack,media.url);
      }else{online=true;failures=0;}
      nextPoll=Date.now()+(!replay&&intent==='play'?(document.hidden?10000:media?.status==='ready'?5000:2000):15000);
      watchPlaybackBoundary(!replay&&intent==='play'?current()?.end:undefined);
      render();notify();
    }catch(error){if(disposed||requestRevision!==actionRevision)return;online=false;failures++;nextPoll=Date.now()+Math.min(15000,2000*2**Math.min(failures,3));render();}
    finally{clearTimeout(timeout);busy=false;controller=null;}
  }
  async function tryPlay(userGesture){
    if(disposed||intent!=='play'||!playableSource()||(blocked&&!userGesture))return;
    if(userGesture){blocked=false;claim();}const requestGeneration=generation;
    try{await video.play();if(disposed||requestGeneration!==generation||intent!=='play')return;blocked=false;buffering=false;render();}
    catch(error){if(disposed||requestGeneration!==generation||intent!=='play')return;blocked=error.name==='NotAllowedError';if(!blocked&&error.name!=='AbortError')nativeError='Не удалось открыть видео';render();}
  }
  function pause(){pauseReason='';sessionWrite('watch-intent','pause');actionRevision++;controller?.abort();intent='pause';blocked=false;video.pause();restoreSleepVolume();render();notify();}
  function resume(){pauseReason='';sessionWrite('watch-active','1');sessionWrite('watch-intent','play');actionRevision++;controller?.abort();active=true;dismissed=false;intent='play';blocked=false;nativeError='';claim();if(playableSource()&&video.readyState>=1){video.currentTime=replay&&video.ended?0:currentOffset();void tryPlay(true);}nextPoll=0;void poll(true);render();notify();}
  function returnToLive(){
    if(replay){
      replay=null;
      clearSource();
      media=null;
      heartbeatKey='';
      trackSignature='';
      audioCaption='';
      setPoster(current());
    }
    resume();
  }
  function startReplay(){
    const ep=current();
    if(!ep||currentInterstitial()||!playableSource()||video.readyState<1)return;
    replay={episode:ep,key:sourceKey};
    video.loop=false;
    video.currentTime=0;
    watchPlaybackBoundary();
    resume();
  }
  async function retry(){
    networkRetries=0;nativeError='';blocked=false;
    if(replay){
      replay.restoreAt=video.currentTime;
      video.load();
      resume();
      return;
    }
    if(!currentInterstitial()&&media?.status==='error'&&current()){
      try{const s=await(await fetch('/api/session',{cache:'no-store'})).json();const r=await fetch('/api/jobs/'+current().id+'/'+selectedTrack+'/retry',{method:'POST',headers:{'Content-Type':'application/json','X-Neon-Token':s.csrfToken},body:'{}'});if(!r.ok){const error=await r.json();nativeError=error.error||'Повтор пока недоступен';render();return;}}catch{online=false;render();return;}
    }
    sourceKey='';resume();
  }
  listen($('tv-play'),'click',()=>{if(playbackToggleAction(intent,blocked)==='pause')pause();else resume();});
  listen($('tv-start'),'click',()=>{if(media?.status==='error'||nativeError)void retry();else resume();});
  listen($('tv-live'),'click',returnToLive);
  listen($('tv-from-start'),'click',startReplay);
  listen($('tv-sleep'),'change',()=>{
    restoreSleepVolume();
    const minutes=Number($('tv-sleep').value);
    sleepDeadline=SLEEP_MINUTES.includes(minutes)?Date.now()+minutes*60000:null;
    setText($('tv-sleep-note'),minutes?`Сон через ${minutes} мин`:'');
    render();
  });
  listen($('tv-mute'),'click',toggleMute);
  listen($('tv-volume'),'input',()=>{const v=Number($('tv-volume').value);applySound({volume:v,muted:v===0});});
  listen($('tv-volpop'),'click',()=>setVolumePopover(!$('tv-controls').classList.contains('vol-open')));
  listen(document,'pointerdown',event=>{if($('tv-controls').classList.contains('vol-open')&&!event.target.closest?.('#tv-vol'))setVolumePopover(false);});
  const changeTrack=value=>{if(!current())return;actionRevision++;controller?.abort();write('audio:'+current().showId,Number(value));selectedTrack=Number(value);$('tv-audio').value=$('tv-audio-fs').value=String(selectedTrack);clearSource();media=null;blocked=false;nextPoll=0;void poll(true);render();feedback('Переключаем дорожку…');};
  listen($('tv-audio'),'change',()=>changeTrack($('tv-audio').value));
  listen($('tv-audio-fs'),'change',()=>changeTrack($('tv-audio-fs').value));
  listen($('tv-subs'),'click',cycleSubtitles);
  listen($('tv-subs-menu'),'change',()=>setSubtitles($('tv-subs-menu').value));
  listen($('tv-info-btn'),'click',()=>setInfo(!infoOpen));
  const castButton=$('tv-cast'),castNote=$('tv-cast-note');
  let castStatus={enabled:false,active:false},castBusy=false,castRefreshing=false,castRevision=0;
  function renderCast(){
    const {enabled,active,busy,error,device}=castStatus;
    castButton.disabled=!enabled||castBusy||busy===true;
    castButton.dataset.state=error?'error':active?'on':'off';
    castButton.setAttribute('aria-pressed',String(active));
    castButton.textContent=active?'Остановить ТВ':error?'На телевизор · ошибка':'На телевизор';
    castButton.title=enabled||error?'':'Включи lan.enabled в config.json';
    castNote.textContent=castBusy||busy?'Подключение к Chromecast…':error||
      (active?(device?'На ТВ · '+device:'На ТВ'):enabled?'Трансляция выключена':'');
  }
  async function refreshCast(){
    if(castBusy||castRefreshing)return;
    castRefreshing=true;
    const revision=castRevision;
    try{
      const response=await fetch('/api/cast',{cache:'no-store',signal:AbortSignal.timeout(10_000)});
      if(!response.ok)throw Error('Статус Chromecast недоступен.');
      const status=await response.json();
      if(!disposed&&revision===castRevision){castStatus=status;renderCast();}
    }catch{
      if(!disposed&&revision===castRevision){
        castStatus={...castStatus,busy:false,error:'Статус Chromecast недоступен.'};renderCast();
      }
    }finally{castRefreshing=false;}
  }
  listen(castButton,'click',async()=>{
    if(castBusy||castStatus.busy)return;
    castRevision++;
    castBusy=true;renderCast();
    try{
      const session=await fetch('/api/session',{cache:'no-store'});
      const {csrfToken}=await session.json();
      const response=await fetch('/api/cast',{
        method:'POST',headers:{'Content-Type':'application/json','X-Neon-Token':csrfToken},
        body:JSON.stringify({action:castStatus.active?'stop':'start'}),
      });
      const result=await response.json();
      if(!response.ok)throw Error(result.error||'Chromecast недоступен.');
      castStatus=result;
    }catch(error){castStatus={...castStatus,error:error.message};}
    finally{castBusy=false;if(!disposed)renderCast();}
  });
  renderCast();
  const castTimer=setInterval(()=>{if(settingsOpen&&!document.hidden)void refreshCast();},15_000);
  disposers.push(()=>clearInterval(castTimer));
  listen($('tv-options'),'click',()=>{settingsOpen=!settingsOpen;$('tv-settings').hidden=!settingsOpen;$('tv-options').setAttribute('aria-expanded',String(settingsOpen));if(settingsOpen)void refreshCast();});
  function crt(on){element.classList.toggle('no-crt',!on);$('tv-crt').setAttribute('aria-pressed',String(on));$('tv-crt').textContent='Эффект ТВ: '+(on?'вкл':'выкл');write('crt',on);}crt(read('crt',true)!==false);
  listen($('tv-crt'),'click',()=>crt(!element.classList.contains('no-crt')?false:true));
  function theatre(on){document.body.classList.toggle('tv-theatre',on);$('tv-theatre').setAttribute('aria-pressed',String(on));render();}
  listen($('tv-theatre'),'click',()=>theatre(!document.body.classList.contains('tv-theatre')));
  const screen=createScreenMode(element,document,on=>{
    if(on){settingsOpen=false;$('tv-settings').hidden=true;$('tv-options').setAttribute('aria-expanded','false');}
    if(on)wakeScreen();else{cancelIdle();element.classList.remove('is-screen-idle');$('tv-hud').hidden=true;}
    const label=on?'Выйти из полного экрана':'На весь экран';
    $('tv-fullscreen').setAttribute('aria-label',label);$('tv-fullscreen').setAttribute('aria-pressed',String(on));
    $('tv-fullscreen').title=label+' (F / двойной клик)';render();
  });
  disposers.push(()=>screen.dispose());
  listen($('tv-exit'),'click',()=>{if(screen.active())void screen.exit();else theatre(false);});
  listen($('tv-fullscreen'),'click',()=>void screen.toggle());
  $('tv-fullscreen').title='На весь экран (F / двойной клик)';
  function cancelIdle(){if(idleTimer){clearTimeout(idleTimer);timers.delete(idleTimer);idleTimer=null;}}
  function wakeScreen(){
    cancelIdle();element.classList.remove('is-screen-idle');
    if(screen.active())idleTimer=later(()=>{
      idleTimer=null;if(!screen.active())return;
      const controls=$('tv-controls'),focused=controls.contains(document.activeElement)&&document.activeElement.matches(':focus-visible');
      if(focused||(matchMedia('(hover:hover)').matches&&controls.matches(':hover'))||controls.classList.contains('vol-open')){wakeScreen();return;}
      if(intent==='play'&&!blocked&&!$('tv-exit').matches(':focus-visible'))element.classList.add('is-screen-idle');
    },2500);
  }
  function feedback(text){
    if(!screen.active())return;
    if(hudTimer){clearTimeout(hudTimer);timers.delete(hudTimer);}
    setText($('tv-hud'),text);$('tv-hud').hidden=false;
    hudTimer=later(()=>{hudTimer=null;$('tv-hud').hidden=true;},1200);
  }
  listen(element,'pointerdown',()=>{wasIdle=element.classList.contains('is-screen-idle');});
  listen(element,'pointermove',wakeScreen);listen(element,'pointerdown',wakeScreen);
  listen(element,'focusin',wakeScreen);
  listen(video,'pause',()=>{if(intent==='pause')wakeScreen();});
  listen(video,'playing',()=>{if(!element.classList.contains('is-screen-idle'))wakeScreen();});
  listen($('tv-stage'),'dblclick',event=>{
    if(event.target.closest('button,a,input,select,textarea'))return;
    event.preventDefault();void screen.toggle();
  });
  // Fullscreen: one tap/click on the picture shows the control overlay, or hides it when it is already visible.
  listen($('tv-stage'),'click',event=>{
    if(!screen.active()||event.target.closest('button,a,input,select,textarea'))return;
    if(wasIdle){wasIdle=false;wakeScreen();return;}
    if(event.detail>1)return;
    cancelIdle();element.classList.add('is-screen-idle');
  });
  listen($('tv-collapse'),'click',()=>{settingsOpen=false;$('tv-settings').hidden=true;$('tv-options').setAttribute('aria-expanded','false');collapsed=!collapsed;render();});
  listen($('tv-dismiss'),'click',()=>{dismissed=true;active=false;replay=null;clearSource();heartbeatKey='';sessionWrite('watch-active','0');pause();render();});
  listen(video,'loadedmetadata',()=>{
    applySubtitles();
    if(!playableSource()||video.currentSrc!==expectedSource)return;
    video.currentTime=replay?.restoreAt??currentOffset();
    if(replay)delete replay.restoreAt;
    if(intent==='play')void tryPlay(false);
  });
  listen(video,'playing',()=>{if(intent!=='play'||!playableSource()){video.pause();return;}sessionWrite('watch-active','1');networkRetries=0;buffering=false;nativeError='';render();});
  const clearStall=()=>{if(stallTimer){clearTimeout(stallTimer);timers.delete(stallTimer);stallTimer=null;}};
  // A stuck connection: after 5 s without data show the badge and ask the station again (re-seek / reload source).
  const armStall=()=>{
    if(intent!=='play'||!expectedSource||stallTimer)return;
    stallTimer=later(()=>{stallTimer=null;if(intent!=='play'||video.paused||video.readyState>=3)return;buffering=true;nextPoll=0;void poll(true);render();},5000);
  };
  listen(video,'waiting',()=>{buffering=true;armStall();render();});
  listen(video,'stalled',armStall);
  listen(video,'playing',clearStall);
  listen(window,'offline',()=>{online=false;render();});
  listen(window,'online',()=>{
    online=true;failures=0;networkRetries=0;nativeError='';nextPoll=0;
    if(intent==='play'&&expectedSource){
      if(video.error||video.networkState===HTMLMediaElement.NETWORK_NO_SOURCE){
        if(replay){replay.restoreAt=video.currentTime;video.load();}
        else sourceKey='';
      }
      else if(video.paused&&video.readyState>=2&&!blocked)void tryPlay(false);
      else if(video.readyState<3)video.load();
    }
    void poll(true);render();
  });
  listen(video,'pause',render);
  listen(video,'canplay',()=>{clearStall();buffering=false;if(intent==='play'&&!blocked)void tryPlay(false);render();});
  listen(video,'ended',()=>{if(replay){pause();return;}video.pause();nextPoll=0;void poll(true);render();});
  listen(video,'error',()=>{if(!expectedSource)return;nativeError='Видеосигнал временно недоступен';render();if(networkRetries++<2)later(()=>{if(intent==='play'){if(replay){replay.restoreAt=video.currentTime;video.load();}else{sourceKey='';nextPoll=0;void poll(true);}}},3000*networkRetries);});
  listen(document,'visibilitychange',()=>{if(!document.hidden){nextPoll=0;void poll(true);}});
  const mobile=matchMedia('(max-width:600px)');listen(mobile,'change',event=>{if(event.matches&&path!=='/')collapsed=true;render();});
  listen(document,'keydown',event=>{
    if(screen.active())wakeScreen();
    if(event.key==='Escape'){
      // One level per press: volume popover, then INFO card, then fullscreen, then theatre mode.
      if($('tv-controls').classList.contains('vol-open'))setVolumePopover(false);
      else if(infoOpen)setInfo(false);
      else if(screen.active())void screen.exit();
      else theatre(false);
      return;
    }
    if(!active||path!=='/'&&!screen.active()&&!element.contains(document.activeElement)||event.target.closest('input,select,textarea,[contenteditable]'))return;
    const action=playerShortcut(event);if(!action)return;
    if(action==='pause'&&!pauseKeyAllowed(event,{fullscreen:screen.active(),focusInside:element.contains(document.activeElement)}))return;
    if(action==='fullscreen'){if(!event.repeat){event.preventDefault();void screen.toggle();}return;}
    if(event.target.closest('button,a')&&action==='pause')return;
    if(action==='louder'||action==='quieter'){
      if(!screen.active()&&event.target!==video)return;
      if(!nudgeVolume(action==='louder'?.05:-.05))return;
      event.preventDefault();feedback(silent()?'Звук выключен':'Громкость '+Math.round(video.volume*100)+'%');return;
    }
    if(event.repeat)return;
    if(action==='info'){if(element.classList.contains('is-docked'))return;event.preventDefault();setInfo(!infoOpen);return;}
    event.preventDefault();
    if(action==='pause'){if(playbackToggleAction(intent,blocked)==='pause')pause();else resume();}
    else if(action==='mute'){toggleMute();feedback(silent()?'Звук выключен':'Звук включён');}
  });
  const timer=setInterval(()=>{if(disposed)return;updateSleep();if(!playableSource()&&!video.paused)video.pause();if(!element.hidden&&!document.hidden)render();if(active)void poll();},500);disposers.push(()=>clearInterval(timer));
  // The boundary check/poll above keep running while hidden; the DOM is only repainted when visible, and once on return.
  listen(document,'visibilitychange',()=>{if(!document.hidden&&!disposed)render();});
  function setRoute(newPath){settingsOpen=false;$('tv-settings').hidden=true;$('tv-options').setAttribute('aria-expanded','false');path=newPath;if(path==='/'){active=true;dismissed=false;collapsed=false;}else{if(screen.active())void screen.exit();theatre(false);if(matchMedia('(max-width:600px)').matches)collapsed=true;}render();if(active){nextPoll=0;void poll(true);}}
  if(active&&intent==='play')claim();setRoute(initialPath);
  return {element,setRoute,resume:returnToLive,pause,showSettings(){settingsOpen=true;$('tv-settings').hidden=false;$('tv-options').setAttribute('aria-expanded','true');void refreshCast();},getState:()=>({active,intent,current:current(),selectedTrack,source:video.currentSrc}),dispose(){disposed=true;controller?.abort();video.pause();for(const id of timers)clearTimeout(id);for(const fn of disposers)fn();broadcast?.close();element.remove();document.body.classList.remove('has-player-dock','has-expanded-player-dock','tv-theatre');}};
}
