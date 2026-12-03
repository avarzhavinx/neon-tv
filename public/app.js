/**
 * DEPRECATED: legacy v6 single-page player. No current page loads this file; it is only served so that
 * tabs opened before the portal shell (portal.js + player.js) keep working until they are reloaded.
 * Do not add features here. A test guards that no HTML page references it.
 */
import {displayTitle} from './titles.js';
const $=id=>document.getElementById(id),video=$('video');
let schedule=null,activeId=null,track=0,loadedKey=null,wantsPlay=true,hasStarted=false,serverDelta=0;
let pollBusy=false,playGeneration=0,sourceGeneration=0,guideExpanded=false,expectedSource='';
let libraryBusy=false;
const storage={get(key){try{return localStorage.getItem(`neon-tv:${key}`);}catch{return null;}},set(key,value){try{localStorage.setItem(`neon-tv:${key}`,String(value));}catch{}}};
const fmt=s=>{s=Math.max(0,Math.floor(s));return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`;};
const clock=t=>new Date(t).toLocaleTimeString('ru-RU',{timeZone:schedule?.timeZone||'Europe/Rome',hour:'2-digit',minute:'2-digit'});
function status(text,show=true){const loading=$('loading');loading.hidden=!show;$('loading-text').textContent=text;}
function connection(state,text){const el=$('connection-state');if(el){if(el.textContent!==text)el.textContent=text;el.dataset.state=state;}}
function signal(state,text){const el=$('signal-status');if(el){if(el.textContent!==text)el.textContent=text;el.dataset.state=state;}}
const episodeLabel=ep=>String(ep.number??ep.episode??ep.id).padStart(3,'0');
function render(data){
  schedule=data;serverDelta=data.now-Date.now();
  if(activeId!==data.current.id){activeId=data.current.id;loadedKey=null;expectedSource='';hasStarted=false;sourceGeneration++;video.pause();video.removeAttribute('src');video.load();$('start').hidden=true;}
  const showTitle=data.current.showTitle||'Тотали Спайс!';
  document.querySelector('.player-intro>span:last-child').textContent=data.block?.title||data.current.blockTitle||'Прямой эфир';
  document.querySelector('.banner-subtitle').textContent=data.block?.title||'На нашей волне';
  $('episode-number').textContent=`Серия ${episodeLabel(data.current)}`;$('episode-title').textContent=displayTitle(data.current);$('guide-current').textContent=episodeLabel(data.current);
  document.querySelector('.episode-heading h2').textContent=showTitle;
  document.querySelector('.guide-live>strong').textContent=showTitle;
  document.querySelector('.screen-bottom>span:first-child').textContent=showTitle.toUpperCase();
  document.querySelector('.banner-title').textContent=showTitle;
  document.querySelector('.header-banner').classList.toggle('text-banner',!!data.current.showId&&data.current.showId!=='totally-spies');
  $('video').setAttribute('aria-label','Эфир: '+showTitle);
  $('current-show-details').href='/shows/'+data.current.showId;
  document.querySelector('.header-banner').setAttribute('aria-label','Смотреть: '+showTitle);
  video.removeAttribute('poster');
  const next=data.upcoming[0];if(next)$('bumper').querySelector('p:last-child').textContent=`Далее — «${next.showTitle||'Тотали Спайс!'}»`;
  $('library-info').textContent=data.showCounts?`${data.showCounts['totally-spies']||0} серий в медиатеке`:`${data.episodeCount} серий · ${Math.round(data.cycleHours)} часов на одной волне`;
  const guide=$('guide');const items=data.upcoming.slice(0,guideExpanded?7:4);const guideKey=JSON.stringify(items.map(ep=>[ep.id,ep.start,ep.title,ep.showTitle]));if(guide.dataset.key!==guideKey){const hadGuideFocus=guide.contains(document.activeElement),focusHref=hadGuideFocus?document.activeElement.getAttribute('href'):null;guide.replaceChildren();
  items.forEach(ep=>{const row=document.createElement('div');row.className='guide-row';const time=document.createElement('time');time.textContent=clock(ep.start);const body=document.createElement('div');const title=document.createElement('a');title.className='guide-show-link';title.href='/shows/'+ep.showId;title.textContent=`${ep.showTitle||'Тотали Спайс!'} · ${episodeLabel(ep)}`;const detail=document.createElement('p');detail.textContent=displayTitle(ep);body.append(title,detail);row.append(time,body);guide.append(row);});guide.dataset.key=guideKey;if(hadGuideFocus){const links=[...guide.querySelectorAll('a')];(links.find(a=>a.getAttribute('href')===focusHref)||links[0])?.focus({preventScroll:true});}}
  const more=$('guide-more');if(more){const remaining=Math.max(0,Math.min(7,data.upcoming.length)-items.length);more.hidden=data.upcoming.length<=4;more.textContent=guideExpanded?'Свернуть':`Ещё ${remaining} ${remaining===1?'серия':'серии'} из программы`;more.setAttribute('aria-expanded',String(guideExpanded));}
  renderTracks(data.audioTracks||1,data.audio);
}
function renderTracks(count,audio=[]){const select=$('audio');if(!select)return;const n=Math.max(1,Number(count)||1),languages={rus:'Русский',eng:'Английский',jpn:'Японский'};const labels=Array.from({length:n},(_,i)=>{const entry=audio?.[i],language=languages[entry?.language?.toLowerCase()];return language?`${language}${entry.title&&!/^Дорожка/.test(entry.title)?' · '+entry.title:''}`:entry?.title||`Дорожка ${i+1}`;});const signature=labels.join('|');const old=track;if(select.dataset.tracks!==signature){select.replaceChildren();for(let i=0;i<n;i++){const option=document.createElement('option');option.value=String(i);option.textContent=labels[i];select.append(option);}select.dataset.tracks=signature;}track=Math.min(old,n-1);select.value=String(track);}
async function pollLibrary(){
  if(libraryBusy)return;libraryBusy=true;
  try{const response=await fetch('/api/catalogue',{cache:'no-store'});if(!response.ok)throw Error('catalogue');const data=await response.json();
    for(const show of data.shows){const card=document.querySelector(`.catalogue-card[data-show-id="${show.id}"]`);if(!card)continue;const current=schedule?.current.showId===show.id;card.dataset.state=current?'live':show.readyCount?'ready':'soon';const meta=card.querySelector('.catalogue-meta');meta.dataset.base??=meta.textContent;meta.textContent=meta.dataset.base+' · '+show.readyCount+' видео';card.querySelector('.catalogue-status').textContent=current?'● Сейчас в эфире':show.enabled?'В программе':show.readyCount?'Готово к эфиру':show.discoveredCount?'Ожидает проверки':'Скоро';}
    const count=document.querySelector('.collection-count');if(count){count.dataset.loaded='true';count.textContent=`${data.shows.filter(s=>s.readyCount>0).length} ГОТОВЫХ ШОУ / ${data.shows.filter(s=>s.enabled).length} В ПРОГРАММЕ`;}
  }catch{const count=document.querySelector('.collection-count');if(count&&!count.dataset.loaded)count.textContent='МЕДИАТЕКА ВРЕМЕННО НЕДОСТУПНА';}finally{libraryBusy=false;}
}
async function poll(){
  if(pollBusy)return;pollBusy=true;
  try{
    const res=await fetch('/api/schedule',{cache:'no-store'});if(!res.ok)throw Error('schedule');const data=await res.json();render(data);
    const id=data.current.id,selectedTrack=track,requestKey=`${id}/${selectedTrack}`,generation=sourceGeneration;
    const media=selectedTrack===0?data.media:await (async()=>{const r=await fetch(`/api/prepare/${id}/${selectedTrack}`,{cache:'no-store'});if(!r.ok)throw Error('prepare');return r.json();})();
    if(activeId!==id||track!==selectedTrack||sourceGeneration!==generation)return;
    if(media.status==='ready'){
      if(loadedKey!==requestKey){loadedKey=requestKey;sourceGeneration++;playGeneration++;expectedSource=new URL(media.url,location.href).href;video.src=media.url;video.load();status('Подключаем эфир…');connection('buffering','Буферизация эфира');signal('waiting','Подключение сигнала');video.dataset.generation=String(sourceGeneration);}
      else if(video.readyState>=2){
        if(!wantsPlay){status('',false);connection('paused','Эфир на паузе');signal('paused','Пауза · сигнал доступен');}
        else if(!video.paused){status('',false);connection('connected','Эфир идёт');signal('good','Сигнал стабильный');}
        else if(!inBumper())void play();
      }
      if(!video.paused&&!inBumper()&&Math.abs(video.currentTime-liveOffset())>5)video.currentTime=liveOffset();
    }else if(media.status==='error'){status(media.message||'Не удалось подготовить видео.');connection('error','Ошибка подготовки эфира');signal('error','Нет видеосигнала');}
    else{const progress=Number.isFinite(media.progress)?` — ${media.progress}%`:'';status(media.status==='queued'?'В очереди на подготовку…':`Подготавливаем выбранную дорожку${progress}`);connection('preparing',media.status==='queued'?'Эфир в очереди':'Подготовка эфира');signal('waiting','Ждём видеосигнал');}
    tick();
  }catch{connection('offline','Нет связи с каналом');signal('offline','Сигнал недоступен');status('Нет связи с каналом. Проверь, запущен ли сервер.');}
  finally{pollBusy=false;}
}
function liveOffset(){return schedule?Math.max(0,Math.min(schedule.current.duration-.1,(Date.now()+serverDelta-schedule.current.start)/1000)):0;}
function inBumper(){return !!schedule&&(Date.now()+serverDelta)>=schedule.current.end;}
function currentSource(){return !!expectedSource&&video.currentSrc===expectedSource;}
function updatePlay(){$('play').textContent=video.paused?'▶':'Ⅱ';$('play').setAttribute('aria-label',video.paused?'Смотреть':'Пауза');}
async function play(){const generation=++playGeneration,source=expectedSource;if(!schedule||inBumper())return;try{if(video.readyState<1){status('Подключаем эфир…');return;}await video.play();if(generation!==playGeneration||source!==expectedSource||!wantsPlay)return;hasStarted=true;status('',false);$('start').hidden=true;}catch{if(generation!==playGeneration||source!==expectedSource||!wantsPlay)return;status('Эфир готов. Нажми «Смотреть эфир», чтобы начать.');connection('waiting','Нажми, чтобы смотреть');signal('waiting','Сигнал готов');$('start').hidden=false;}updatePlay();}
function pause(){wantsPlay=false;playGeneration++;video.pause();updatePlay();connection('paused','Эфир на паузе');signal('paused','Пауза · сигнал доступен');}
video.addEventListener('loadedmetadata',()=>{if(!currentSource())return;video.currentTime=liveOffset();if(wantsPlay&&!inBumper())void play();});
video.addEventListener('playing',()=>{if(!currentSource()||!wantsPlay)return;hasStarted=true;status('',false);connection('connected','Эфир идёт');signal('good','Сигнал стабильный');updatePlay();});
video.addEventListener('waiting',()=>{if(currentSource()&&wantsPlay){connection('buffering','Буферизация эфира');signal('weak','Сигнал прерывается');status('Буферизация эфира…');}});
video.addEventListener('stalled',()=>{if(currentSource()&&wantsPlay){connection('buffering','Эфир загружается');signal('weak','Сигнал прерывается');}});
video.addEventListener('canplay',()=>{if(currentSource()&&wantsPlay&&!inBumper()&&video.paused)void play();});
video.addEventListener('pause',updatePlay);
video.addEventListener('error',()=>{if(!currentSource())return;status('Не удалось открыть видео. Повторяем подключение…');connection('error','Повторное подключение');signal('error','Нет видеосигнала');loadedKey=null;});
video.addEventListener('ended',()=>{if(!currentSource())return;if(!inBumper()){video.currentTime=liveOffset();if(wantsPlay)void play();}else void poll();});
$('start').onclick=()=>{wantsPlay=true;video.currentTime=liveOffset();void play();};
$('play').onclick=()=>{if(video.paused){wantsPlay=true;video.currentTime=liveOffset();void play();}else pause();};
function soundLabel(){const muted=video.muted;$('sound').querySelector('span').textContent=muted?'Включить звук':'Звук включён';$('sound').setAttribute('aria-label',muted?'Включить звук':'Выключить звук');}
$('sound').onclick=()=>{video.muted=!video.muted;storage.set('muted',video.muted);soundLabel();};
const savedVolumeRaw=storage.get('volume'),savedVolume=Number(savedVolumeRaw);video.volume=savedVolumeRaw!==null&&Number.isFinite(savedVolume)&&savedVolume>=0&&savedVolume<=1?savedVolume:.7;$('volume').value=String(video.volume);
const savedMuted=storage.get('muted');if(savedMuted==='true')video.muted=true;else if(savedMuted==='false')video.muted=false;soundLabel();
$('volume').oninput=e=>{video.volume=Number(e.target.value);video.muted=video.volume===0;storage.set('volume',video.volume);if(video.volume>0)storage.set('muted','false');soundLabel();};
$('live').onclick=()=>{wantsPlay=true;if(video.readyState>=1)video.currentTime=liveOffset();void play();void poll();};
function closeExpanded(){if(document.fullscreenElement){void document.exitFullscreen().catch(()=>{});}else $('screen').classList.remove('expanded');}
$('fullscreen').onclick=async()=>{if(document.fullscreenElement||$('screen').classList.contains('expanded'))return closeExpanded();try{await $('screen').requestFullscreen();}catch{$('screen').classList.add('expanded');}};
$('exit-expanded').onclick=closeExpanded;
function setTheater(on){document.body.classList.toggle('theatre-mode',on);const button=$('theater');if(button){button.setAttribute('aria-pressed',String(on));button.setAttribute('aria-label',on?'Выйти из режима просмотра':'Режим просмотра');}storage.set('theatre',on);}
if(storage.get('crt')==='false'){$('crt').setAttribute('aria-pressed','false');$('crt').querySelector('span').textContent='ВЫКЛ';$('scanlines').hidden=true;}
$('crt').onclick=()=>{const on=$('crt').getAttribute('aria-pressed')!=='true';$('crt').setAttribute('aria-pressed',String(on));$('crt').querySelector('span').textContent=on?'ВКЛ':'ВЫКЛ';$('scanlines').hidden=!on;storage.set('crt',on);};
$('audio').onchange=e=>{const next=Number(e.target.value);if(next===track)return;track=next;loadedKey=null;expectedSource='';hasStarted=false;sourceGeneration++;video.pause();video.removeAttribute('src');video.load();void poll();};
const theater=$('theater');if(theater){setTheater(storage.get('theatre')==='true');theater.onclick=()=>{const on=!document.body.classList.contains('theatre-mode');setTheater(on);storage.set('theatre',on);};}
function tick(){const date=new Date();$('clock').textContent=date.toLocaleTimeString('ru-RU',{timeZone:schedule?.timeZone||'Europe/Rome'});$('today').textContent=date.toLocaleDateString('ru-RU',{timeZone:schedule?.timeZone||'Europe/Rome',day:'2-digit',month:'2-digit',year:'numeric'});$('guide-date').textContent=date.toLocaleDateString('ru-RU',{timeZone:schedule?.timeZone||'Europe/Rome',weekday:'long',day:'numeric',month:'short'}).toUpperCase();if(!schedule)return;
  const offset=(Date.now()+serverDelta-schedule.current.start)/1000,bumper=inBumper();$('bumper').hidden=!bumper;$('elapsed').textContent=fmt(Math.max(0,Math.min(offset,schedule.current.duration)));$('remaining').textContent=bumper?'Далее — следующая серия':`ещё ${fmt(schedule.current.duration-offset)}`;$('progress').style.width=`${Math.max(0,Math.min(100,offset/schedule.current.duration*100))}%`;
  if(bumper){if(!video.paused)video.pause();connection('bumper','Заставка • следующая серия через 8 секунд');signal('waiting','Пауза между сериями');}
  else if(wantsPlay&&hasStarted&&video.paused&&video.readyState>=2)void play();
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void poll();});
function updateNavigation(){const known=['#air','#program','#settings','#about','#news','#shows','#collection'];const current=known.includes(location.hash)?location.hash:'#air';document.querySelectorAll('.navigation a').forEach(link=>{const href=link.getAttribute('href');const active=href===current||(href==='/'&&current==='#air')||(current==='#collection'&&href==='#shows');link.classList.toggle('selected',active);if(active)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');});}
window.addEventListener('hashchange',updateNavigation);updateNavigation();
const more=$('guide-more');if(more)more.onclick=()=>{guideExpanded=!guideExpanded;if(schedule)render(schedule);};
function isTyping(target){return target instanceof Element&&!!target.closest('input,select,textarea,button,a[href],[contenteditable="true"],[role="textbox"]');}
document.addEventListener('keydown',e=>{const key=e.key.toLowerCase();if(key==='escape'){if(document.fullscreenElement||$('screen').classList.contains('expanded'))closeExpanded();else if(document.body.classList.contains('theatre-mode'))setTheater(false);return;}if(isTyping(e.target)||e.altKey||e.ctrlKey||e.metaKey)return;if(key===' '||key==='k'){e.preventDefault();if(video.paused){wantsPlay=true;video.currentTime=liveOffset();void play();}else pause();}else if(key==='m'){video.muted=!video.muted;storage.set('muted',video.muted);soundLabel();}else if(key==='f')$('fullscreen').click();});
$('year').textContent=new Date().getFullYear();void pollLibrary();setInterval(()=>{if(!document.hidden)void pollLibrary();},15000);void poll();setInterval(poll,2000);setInterval(tick,1000);
