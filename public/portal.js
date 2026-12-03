import {createPlayer} from './player.js';
import {loadEditorial} from './editorial-catalogue.js';
import {FAVOURITE_KEY,readFavourites} from './favourites.js';
import {displayAiringTitle} from './titles.js';
import {editorialSearch,selectTickerItems} from './portal-features.js';

const site=document.querySelector('.site');
const viewport=document.querySelector('meta[name="viewport"]');
if(viewport&&!viewport.content.includes('viewport-fit='))viewport.content+=',viewport-fit=cover';
if(!document.querySelector('link[rel="icon"]')){const icon=document.createElement('link');icon.rel='icon';icon.type='image/svg+xml';icon.href='/favicon.svg';document.head.append(icon);}
const originalMain=site?.querySelector('main');
if(!site||!originalMain)throw Error('NEON TV page is missing its main region');
const outlet=document.createElement('div');outlet.dataset.routeOutlet='';originalMain.replaceWith(outlet);outlet.append(originalMain);
const headerHost=site.querySelector('[data-portal-header]')||site.insertBefore(document.createElement('div'),outlet);
const footerHost=site.querySelector('[data-portal-footer]')||site.appendChild(document.createElement('div'));
const navigation=[['/','Эфир'],['/collection','Коллекция'],['/cinema','Кино'],['/programme','Программа'],['/archive','Архив'],['/today','Сегодня'],['/teletext','Телетекст'],['/stats','Статистика'],['/news','Журнал канала'],['/about','О канале']];
headerHost.innerHTML=`<div class="portal-top"><span>NEON TV :: на своей волне</span><span>Личный телеканал · 24/7</span></div><header class="portal-masthead"><div><a class="portal-wordmark" href="/" aria-label="NEON TV — главная">NEON<span>TV</span></a><p>ТВОЙ ТЕЛЕВИЗИОННЫЙ ПОРТАЛ</p></div><div class="portal-heading-note">Любимые истории уже дома.<small>Эфир продолжается, пока ты выбираешь следующую встречу.</small></div></header><nav class="navigation portal-navigation" aria-label="Разделы канала">${navigation.map(([url,label])=>`<a href="${url}">${label}</a>`).join('')}</nav><div class="portal-search-strip"><label class="portal-search-label" for="portal-search">Поиск по NEON TV <kbd>/</kbd></label><input id="portal-search" type="search" autocomplete="off" placeholder="Название шоу или фильма" aria-label="Поиск по шоу и фильмам" aria-controls="portal-search-results"><div id="portal-search-results" class="portal-search-results" role="listbox" hidden></div></div><section class="portal-ticker" aria-label="Новости эфира"><span class="portal-ticker-brand">NEON / ИНФО</span><div class="portal-ticker-window"><div id="portal-ticker-copy" class="portal-ticker-copy" aria-live="polite">Загружаем программу эфира…</div></div><button id="portal-ticker-pause" type="button" aria-pressed="false">Пауза</button></section><div class="portal-now" id="app-on-air" data-state="connecting"><span class="portal-now-indicator"><i></i><span id="app-signal">ПОДКЛЮЧЕНИЕ</span></span><div class="portal-now-copy"><a class="portal-now-show" id="app-current-show" href="/">Подключаем нашу волну…</a><span class="portal-now-episode" id="app-current-episode"></span><div class="portal-now-progress" aria-hidden="true"><i id="app-current-progress"></i></div></div><time class="portal-now-time" id="app-clock">--:--:--</time><a class="portal-now-link" href="/#air">▶ На экран</a></div>`;
footerHost.innerHTML=`<footer class="portal-footer"><div class="portal-footer-main"><a href="/" class="portal-footer-brand">NEON TV</a><div class="portal-footer-links"><a href="/collection">Все шоу</a><a href="/collection?filter=favourites">Избранное <span data-favourite-count></span></a><a href="/programme">Программа</a><a href="/about#questions">Помощь</a><a href="/control">Настроить канал</a><a href="#top">Наверх ↑</a></div><div class="portal-footer-badges" aria-hidden="true"><span>24 ЧАСА<small>НА ОДНОЙ ВОЛНЕ</small></span><span>I ♥ TV<small>СМОТРИМ ДОМА</small></span><span class="portal-counter">ВЫ У НАС<b data-visit-counter>000001</b><small>ВИЗИТОВ С ЭТОГО ПК</small></span></div></div><small>© ${new Date().getFullYear()} NEON TV · Только твои любимые истории.</small></footer>`;
const searchInput=headerHost.querySelector('#portal-search'),searchResults=headerHost.querySelector('#portal-search-results');
let editorialSearchData=null;
function renderSearchResults(){
  const query=searchInput.value.trim();searchResults.replaceChildren();
  if(!query){searchResults.hidden=true;return;}
  const matches=editorialSearch(editorialSearchData||{},query);
  if(!matches.length){const empty=document.createElement('p');empty.className='portal-search-empty';empty.textContent=editorialSearchData?'Ничего не найдено':'Каталог пока недоступен';searchResults.append(empty);}
  for(const item of matches){const link=document.createElement('a');link.className='portal-search-result';link.href=item.href;link.role='option';link.dataset.searchResult='';link.textContent=item.title;link.addEventListener('click',()=>{searchResults.hidden=true;});const kind=document.createElement('small');kind.textContent=item.kind==='show'?'Шоу':'Фильм';link.append(kind);searchResults.append(link);}
  searchResults.hidden=false;
}
searchInput.addEventListener('input',renderSearchResults);
searchInput.addEventListener('keydown',event=>{if(event.key==='Escape'){searchInput.value='';searchResults.hidden=true;}else if(event.key==='Enter'){const first=searchResults.querySelector('a[href]');if(first){event.preventDefault();first.click();}}else if(event.key==='ArrowDown'){searchResults.querySelector('a[href]')?.focus();}});
document.addEventListener('keydown',event=>{if(event.key!=='/'||event.ctrlKey||event.metaKey||event.altKey)return;const active=document.activeElement;if(active?.matches?.('input,textarea,select,[contenteditable="true"]'))return;event.preventDefault();searchInput.focus();searchInput.select();});
document.addEventListener('click',event=>{if(!headerHost.querySelector('.portal-search-strip')?.contains(event.target))searchResults.hidden=true;});
void loadEditorial().then(data=>{editorialSearchData=data;if(searchInput.value.trim())renderSearchResults();});
const tickerCopy=headerHost.querySelector('#portal-ticker-copy'),tickerPause=headerHost.querySelector('#portal-ticker-pause');
let tickerItems=[],tickerIndex=0,tickerPaused=false;
const tickerMotion=matchMedia('(prefers-reduced-motion: reduce)');
function renderTicker(){
  tickerCopy.replaceChildren();
  if(!tickerItems.length){tickerCopy.textContent='Открой программу эфира на ближайшие показы';tickerCopy.classList.add('is-static');return;}
  tickerCopy.classList.remove('is-static');
  const visible=tickerMotion.matches?tickerItems:[tickerItems[tickerIndex%tickerItems.length]];
  for(const item of visible){
    const label=document.createElement('b'),link=document.createElement('a');
    label.textContent=item.type;link.href=item.href||'/programme';link.textContent=item.text;tickerCopy.append(label,link);
  }
  tickerCopy.classList.toggle('is-paused',tickerPaused);
}
async function refreshTicker(){try{const response=await fetch('/api/programme?hours=24',{cache:'no-store'});if(!response.ok)throw Error('programme');tickerItems=selectTickerItems(await response.json());tickerIndex%=Math.max(1,tickerItems.length);renderTicker();}catch{if(!tickerItems.length){tickerCopy.textContent='Программа эфира обновляется';tickerCopy.classList.add('is-static');}}}
tickerPause.addEventListener('click',()=>{tickerPaused=!tickerPaused;tickerPause.setAttribute('aria-pressed',String(tickerPaused));tickerPause.textContent=tickerPaused?'Продолжить':'Пауза';renderTicker();});
tickerMotion.addEventListener('change',renderTicker);
setInterval(()=>{if(!tickerPaused&&!tickerMotion.matches&&tickerItems.length>1){tickerIndex=(tickerIndex+1)%tickerItems.length;renderTicker();}},18000);
setInterval(()=>{if(!document.hidden)void refreshTicker();},600000);
void refreshTicker();
document.body.id='top';
{const counter=footerHost.querySelector('[data-visit-counter]');if(counter){let visits=1;try{visits=(Number(localStorage.getItem('neon-tv:visits'))||0)+(sessionStorage.getItem('neon-tv:visit-counted')?0:1)||1;localStorage.setItem('neon-tv:visits',String(visits));sessionStorage.setItem('neon-tv:visit-counted','1');}catch{}counter.textContent=String(visits).padStart(6,'0');}}
const announcer=document.createElement('div');announcer.className='sr-only';announcer.setAttribute('aria-live','polite');document.body.append(announcer);
const navigationStatus=document.createElement('div');navigationStatus.className='app-navigation-status';navigationStatus.hidden=true;navigationStatus.setAttribute('role','status');site.insertBefore(navigationStatus,outlet);
const progress=document.createElement('div');progress.className='portal-navigation-progress';progress.setAttribute('aria-hidden','true');document.body.append(progress);
const stylePromises=new Map();
function style(href){
  const url=new URL(href,location.href);if(url.origin!==location.origin)return Promise.reject(Error('External style is not supported'));
  if(stylePromises.has(url.href))return stylePromises.get(url.href);
  const existing=[...document.querySelectorAll('link[rel="stylesheet"]')].find(link=>link.href===url.href);
  if(existing?.sheet)return Promise.resolve();
  const promise=new Promise((resolve,reject)=>{const link=existing||document.createElement('link');link.rel='stylesheet';link.href=url.href;const timeout=setTimeout(()=>reject(Error('Styles did not load')),8000);link.addEventListener('load',()=>{clearTimeout(timeout);resolve();},{once:true});link.addEventListener('error',()=>{clearTimeout(timeout);reject(Error('Styles did not load'));},{once:true});if(!existing)document.head.append(link);});
  stylePromises.set(url.href,promise);promise.catch(()=>stylePromises.delete(url.href));return promise;
}
await style('/player.css');
const player=createPlayer(site,location.pathname);
player.element.tabIndex=-1;
let unmount=()=>{},navigationId=0,navigationController=null,currentBroadcast=null,broadcastClock={epoch:Date.now(),monotonic:performance.now()},airBusy=false,lastBroadcastAt=0,lastAirAttempt=0,broadcastOnline=true;
let renderedEntry=history.state?.neonEntry||crypto.randomUUID(),scrollTimer=null,stopScrollRestore=()=>{};
history.replaceState({...history.state,neonEntry:renderedEntry},'',location.href);
history.scrollRestoration='manual';
const modules={home:'/home.js',collection:'/collection.js',cinema:'/cinema.js',show:'/show.js',programme:'/programme.js',archive:'/archive.js',today:'/today.js',teletext:'/teletext.js',stats:'/stats.js',control:'/control.js',about:'/editorial.js',news:'/editorial.js',editorial:'/editorial.js'};
const pageType=(pathname,doc)=>doc.body.dataset.page==='not-found'?'not-found':pathname==='/'?'home':pathname.startsWith('/shows/')?'show':doc.body.dataset.page||'not-found';
const now=()=>broadcastClock.epoch+performance.now()-broadcastClock.monotonic;
const clock=(t,seconds=false)=>new Intl.DateTimeFormat('ru-RU',{timeZone:currentBroadcast?.timeZone||'Europe/Rome',hour:'2-digit',minute:'2-digit',...(seconds?{second:'2-digit'}:{})}).format(t);
function acceptBroadcast(data,online=true){broadcastOnline=online;if(!data?.current||!Number.isFinite(data.now))return;currentBroadcast=data;broadcastClock={epoch:data.now,monotonic:performance.now()};lastBroadcastAt=Date.now();renderBroadcast();}
function renderBroadcast(){
  const time=now();
  document.querySelector('#app-clock').textContent=clock(time,true);if(!currentBroadcast)return;
  const {current:ep}=currentBroadcast,next=currentBroadcast.next??currentBroadcast.upcoming?.[0];
  const shown=ep.end>time?ep:next?.end>time?next:null;
  const live=shown&&shown.start<=time;
  const show=document.querySelector('#app-current-show');
  const film=shown?.kind==='film';
  const title=shown?displayAiringTitle(shown):'';
  show.textContent=shown?(live?'':'Далее — ')+title:'Уточняем, что в эфире…';
  show.href=shown?(film?'/cinema':'/shows/'+encodeURIComponent(shown.showId)):'/#air';
  document.querySelector('#app-current-episode').textContent=shown?`${live?'до '+clock(shown.end):'в '+clock(shown.start)}`:'';
  const percent=shown?(time-shown.start)/(shown.end-shown.start)*100:0;
  document.querySelector('#app-current-progress').style.width=Math.max(0,Math.min(100,percent))+'%';
  document.querySelector('#app-on-air').dataset.state=broadcastOnline&&shown?'online':'offline';
  document.querySelector('#app-signal').textContent=!broadcastOnline?'НЕТ СВЯЗИ':!shown?'ОЖИДАНИЕ':film&&live?'КИНО В ЭФИРЕ':live?'В ЭФИРЕ':'ЗАСТАВКА';
}
async function refreshBroadcast(){
  if(airBusy)return;airBusy=true;lastAirAttempt=Date.now();
  try{const response=await fetch('/api/on-air',{cache:'no-store',signal:AbortSignal.timeout(7000)});if(!response.ok)throw Error('station');acceptBroadcast(await response.json());}
  catch{broadcastOnline=false;document.querySelector('#app-on-air').dataset.state='offline';document.querySelector('#app-signal').textContent='НЕТ СВЯЗИ';if(!currentBroadcast)document.querySelector('#app-current-show').textContent='Канал пока не отвечает';}
  finally{airBusy=false;}
}
window.addEventListener('neon:player-state',event=>{if(event.detail?.broadcast)acceptBroadcast(event.detail.broadcast,event.detail.online!==false);});
function favourites(){
  const count=readFavourites().size;
  document.querySelectorAll('[data-favourite-count]').forEach(n=>n.textContent=count?'('+count+')':'');
}
window.addEventListener('storage',event=>{if(event.key===FAVOURITE_KEY||event.key===null)favourites();});
window.addEventListener('neon:favourites-changed',favourites);favourites();
function updateNavigation(){const section=location.pathname.startsWith('/shows/')?'/collection':location.pathname;headerHost.querySelectorAll('.portal-navigation a').forEach(a=>{const selected=a.getAttribute('href')===section;a.classList.toggle('selected',selected);if(selected)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});}
function rememberScroll(){if(history.state?.neonEntry===renderedEntry)history.replaceState({...history.state,neon:true,x:scrollX,y:scrollY},'',location.href);}
window.addEventListener('scroll',()=>{clearTimeout(scrollTimer);scrollTimer=setTimeout(()=>{if(!document.body.classList.contains('page-is-leaving'))rememberScroll();},100);},{passive:true});
function scrollToDestination(url,saved){
  if(url.hash==='#settings'){player.showSettings();player.element.scrollIntoView({block:'start'});return;}
  if(url.pathname==='/'&&url.hash==='#air'){
    player.element.focus({preventScroll:true});
    player.element.scrollIntoView({block:'start',behavior:'instant'});
    return;
  }
  if(url.hash){let fragment=url.hash.slice(1);try{fragment=decodeURIComponent(fragment);}catch{}const target=document.getElementById(fragment);if(target){target.scrollIntoView({block:'start'});return;}}
  window.scrollTo({left:saved?.x||0,top:saved?.y||0,behavior:'instant'});
}
function restoreScrollAfterContent(saved,id){
  const x=Math.max(0,Number(saved?.x)||0),y=Math.max(0,Number(saved?.y)||0);
  if(!y||Math.abs(scrollY-y)<2)return;
  // Data-backed pages are shorter while their skeletons are visible. Keep the
  // intended position until their content arrives, unless the viewer moves.
  let timeout,observer;
  const cancel=()=>{clearTimeout(timeout);observer?.disconnect();for(const type of ['wheel','touchstart','pointerdown','keydown'])window.removeEventListener(type,cancel);};
  const restore=()=>{if(id!==navigationId){cancel();return;}window.scrollTo({left:x,top:y,behavior:'instant'});if(Math.abs(scrollY-y)<2)cancel();};
  stopScrollRestore=cancel;
  for(const type of ['wheel','touchstart','pointerdown','keydown'])window.addEventListener(type,cancel,{passive:true});
  observer=new ResizeObserver(restore);observer.observe(outlet);timeout=setTimeout(cancel,5000);restore();
}
async function viewModule(pathname,doc){const type=pageType(pathname,doc);return modules[type]?import(modules[type]):null;}
function applyBody(doc){for(const cls of ['home-page','inner-page','control-page'])document.body.classList.remove(cls);for(const cls of doc.body.classList)document.body.classList.add(cls);document.body.dataset.page=doc.body.dataset.page||'not-found';}
function navigationError(url,options){
  navigationStatus.hidden=false;navigationStatus.replaceChildren(document.createTextNode('Страница не загрузилась. Текущий экран остался открыт. '));const retry=document.createElement('button');retry.type='button';retry.textContent='Повторить переход';retry.onclick=()=>void navigate(url,options);navigationStatus.append(retry);
}
async function navigate(target,{pop=false,saved=null}={}){
  const url=new URL(target,location.href);if(url.origin!==location.origin){location.assign(url.href);return;}
  stopScrollRestore();
  const id=++navigationId;navigationController?.abort();navigationController=new AbortController();const localController=navigationController;const timeout=setTimeout(()=>localController.abort(),10000);
  document.body.classList.add('page-is-leaving');navigationStatus.hidden=true;outlet.setAttribute('aria-busy','true');
  try{
    const response=await fetch(url.pathname+url.search,{headers:{Accept:'text/html'},signal:navigationController.signal,cache:'no-cache'});
    if(!response.ok&&response.status!==404)throw Error('page');
    const doc=new DOMParser().parseFromString(await response.text(),'text/html'),main=doc.querySelector('main');if(!main)throw Error('page');
    const [module]=await Promise.all([viewModule(url.pathname,doc),Promise.all([...doc.querySelectorAll('link[rel="stylesheet"]')].map(link=>style(new URL(link.getAttribute('href'),url).href)))]);
    if(id!==navigationId)return;
    if(!pop){rememberScroll();history.pushState({neon:true,neonEntry:crypto.randomUUID(),x:0,y:0},'',url.href);}
    unmount();unmount=()=>{};
    if(!main.id)main.id='app-main';document.querySelector('.skip-link')?.setAttribute('href','#'+main.id);
    main.setAttribute('tabindex','-1');outlet.replaceChildren(main);renderedEntry=history.state?.neonEntry||crypto.randomUUID();history.replaceState({...history.state,neonEntry:renderedEntry},'',location.href);applyBody(doc);document.title=doc.title;
    updateNavigation();player.setRoute(url.pathname);unmount=module?.mountView(main)||(()=>{});favourites();
    await new Promise(requestAnimationFrame);
    if(id!==navigationId)return;
    scrollToDestination(url,saved);
    if(pop&&!url.hash)restoreScrollAfterContent(saved,id);
    if(!pop&&!url.hash){const heading=main.querySelector('h1');if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}}
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)main.animate?.([{opacity:.25,transform:'translateY(3px)'},{opacity:1,transform:'translateY(0)'}],{duration:160,easing:'ease-out'});
    announcer.textContent=document.title;
  }catch(error){if(id===navigationId){console.error('NEON navigation failed:',error);navigationError(url,{pop,saved});}}
  finally{clearTimeout(timeout);if(id===navigationId){document.body.classList.remove('page-is-leaving');outlet.setAttribute('aria-busy','false');}}
}
document.addEventListener('click',event=>{
  const a=event.target.closest?.('a[href]');if(!a||event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey||a.hasAttribute('download')||a.target&&a.target!=='_self')return;
  const url=new URL(a.href,location.href);
  if(url.origin!==location.origin||!['http:','https:'].includes(url.protocol)||/^\/(?:api|media|art)\//.test(url.pathname)||/\.(?:png|jpg|json|js|css|mp4)$/i.test(url.pathname))return;
  if(url.pathname==='/'&&url.hash==='#air'&&a.hasAttribute('data-watch-live'))player.resume();
  if(url.pathname===location.pathname&&url.search===location.search){
    if(url.hash==='#settings'||url.pathname==='/'&&url.hash==='#air'){
      event.preventDefault();
      if(url.hash==='#air'&&location.hash!=='#air'){
        rememberScroll();
        renderedEntry=crypto.randomUUID();
        history.pushState({neon:true,neonEntry:renderedEntry,x:0,y:0},'',url.href);
      }
      scrollToDestination(url);
    }
    return;
  }
  event.preventDefault();void navigate(url);
});
window.addEventListener('popstate',event=>{void navigate(location.href,{pop:true,saved:event.state});});
window.addEventListener('hashchange',()=>{if(!document.body.classList.contains('page-is-leaving')){renderedEntry=history.state?.neonEntry||crypto.randomUUID();history.replaceState({...history.state,neonEntry:renderedEntry},'',location.href);}if(location.hash==='#settings')player.showSettings();});
document.addEventListener('focusin',event=>{const target=event.target;if(!target.matches?.(':focus-visible')||!player.element.classList.contains('is-docked')||player.element.contains(target))return;const box=target.getBoundingClientRect(),dock=player.element.getBoundingClientRect();if(box.bottom>dock.top&&box.right>dock.left&&box.top<dock.bottom)target.scrollIntoView({block:'center',behavior:'smooth'});});
window.addEventListener('pageshow',()=>{document.body.classList.remove('page-is-leaving');void refreshBroadcast();});
setInterval(()=>{renderBroadcast();if(Date.now()-lastAirAttempt>15000&&(!player.getState().active||Date.now()-lastBroadcastAt>18000)&&!document.hidden)void refreshBroadcast();},1000);
rememberScroll();updateNavigation();if(!originalMain.id)originalMain.id='app-main';document.querySelector('.skip-link')?.setAttribute('href','#'+originalMain.id);originalMain.tabIndex=-1;
try{const module=await viewModule(location.pathname,document);unmount=module?.mountView(originalMain)||(()=>{});}catch{navigationError(location.href);}
scrollToDestination(new URL(location.href),history.state);
void refreshBroadcast();
