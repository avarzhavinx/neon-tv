import {createViewScope} from './view-scope.js';
import {getShowDetails,listShowDetails} from './show-data.js';
import {displayShowTitle,displayEpisodeLabel,displayEpisodeName} from './titles.js';
import {readFavourites,FAVOURITE_KEY} from './favourites.js';
import {guideAiringUrl} from './airing-link.js';
import {artwork,loadEditorial} from './editorial-catalogue.js';
import {channelDateKey} from './airing-link.js';

const PERSONAL_PROGRAMME_MAX_AGE=15000;

export function selectFavouriteAirings(episodes,favourites,now,until,limit=3){
  const favouriteIds=favourites instanceof Set?favourites:new Set(favourites);
  return episodes
    .filter(ep=>favouriteIds.has(ep?.showId)&&Number.isFinite(ep.start)&&Number.isFinite(ep.end)&&ep.end>now&&ep.start<until)
    .sort((a,b)=>a.start-b.start||String(a.id).localeCompare(String(b.id)))
    .slice(0,limit);
}

export function selectFeaturedAiring(episodes,now){
  const candidates=episodes.filter(ep=>ep?.showId==='happy-together'&&Number.isFinite(ep.start)&&Number.isFinite(ep.end)&&ep.end>now);
  return candidates.find(ep=>ep.blockId?.includes('evening'))??candidates[0];
}

export function retainedPersonalCards(children){
  return children.filter(child=>child?.className==='home-tonight-card');
}

export function clearPersonalPlaceholders(host){
  for(const child of [...host.children]){
    if(child.className!=='home-tonight-card')child.remove();
  }
}

export function hasPersonalRender(host){
  return host.dataset.rendered==='true';
}

export function isPersonalProgrammeFresh(fetchedAt,now=Date.now()){
  return Number.isFinite(fetchedAt)&&now>=fetchedAt&&now-fetchedAt<=PERSONAL_PROGRAMME_MAX_AGE;
}

export function mountView(root){
  const scope=createViewScope(root),$=selector=>root.querySelector(selector);
  const heading=$('#home-title'),eyebrow=$('.home-eyebrow'),lede=$('.home-hero__lede'),action=$('.home-hero__actions .portal-primary');
  const neutralHeading=[...heading.childNodes],neutralEyebrow=[...eyebrow.childNodes],neutralLede=lede.textContent,neutralAction=action.textContent;
  const feature=$('.home-feature'),featureImage=feature.querySelector('img'),featureTitle=feature.querySelector('strong');
  const slidesHost=$('#home-feature-switch');
  let busy=false,refreshAgain=false,catalogueBusy=false,lastCurrent='',timeZone='Europe/Rome';
  let latestProgramme=null,programmeFetchedAt=0,programmeStale=false,boundaryTimer;
  let slideIndex=0,carouselManual=false,weekFilms=[];
  const newShows=['skins','twin-peaks','euphoria','lain','paranoia-agent'];
  scope.addCleanup(()=>clearTimeout(boundaryTimer));
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
  const clock=t=>new Intl.DateTimeFormat('ru-RU',{timeZone,hour:'2-digit',minute:'2-digit'}).format(t);
  const date=t=>new Intl.DateTimeFormat('ru-RU',{timeZone,day:'numeric',month:'short'}).format(t);
  const episode=ep=>`S${String(ep.season||1).padStart(2,'0')}E${String(ep.episode??ep.number).padStart(2,'0')}`;
  const etags=new Map();
  async function get(url){
    const known=etags.get(url);
    const r=await scope.fetch(url,{cache:'no-store',signal:AbortSignal.timeout(7000),headers:known?{'If-None-Match':known.etag}:{}});
    if(r.status===304&&known)return {...known.data,now:Date.now()};
    if(!r.ok)throw Error('station');
    const data=await r.json(),etag=r.headers.get('ETag');
    if(etag)etags.set(url,{etag,data});
    return data;
  }
  function update(host,key,nodes){
    if(host.dataset.signature===key)return;
    const focused=host.contains(document.activeElement),href=focused?document.activeElement.closest('a')?.getAttribute('href'):null;
    host.replaceChildren(...nodes);host.dataset.signature=key;host.setAttribute('aria-busy','false');
    if(focused)([...host.querySelectorAll('a')].find(a=>a.getAttribute('href')===href)||host.querySelector('a'))?.focus({preventScroll:true});
  }
  function showCard(show,ready){
    const a=el('a','home-show-card');a.href='/shows/'+show.id;
    a.style.setProperty('--home-show-accent',show.colors.accent);
    const image=el('img');image.src=artwork(show.id);image.alt='';image.width=640;image.height=360;image.loading='lazy';
    image.addEventListener('error',()=>image.remove(),{once:true});
    const copy=el('div','home-show-card__copy');copy.append(el('small','',show.typeLabel+' · '+show.mood),el('strong','',show.label),el('p','',show.teaser),el('span','',ready+' видео · о шоу ↗'));a.append(image,copy);return a;
  }
  function airing(ep){
    const a=el('a','home-next-card');a.href=guideAiringUrl(ep,timeZone);
    const time=el('time','home-next-card__time');time.dateTime=new Date(ep.start).toISOString();time.append(el('strong','',clock(ep.start)),el('small','',date(ep.start)));
    const film=ep.kind==='film',copy=el('div','home-next-card__copy');copy.append(el('strong','',displayShowTitle(ep)),el('p','',film?'Фильм':displayEpisodeName(ep)),el('span','',(film?'КИНО':episode(ep))+' · '+Math.round(ep.duration/60)+' мин'));a.append(time,copy);return a;
  }
  function favoriteCard(ep,now){
    const a=el('a','home-tonight-card');a.dataset.cardKey=ep.id+'@'+ep.start;
    const img=el('img');img.src=artwork(ep.showId);img.width=640;img.height=360;img.alt='';img.loading='lazy';
    img.addEventListener('error',()=>img.remove(),{once:true});
    const body=el('div');body.append(el('time'),el('strong'),el('small'));a.append(img,body);updateFavoriteCard(a,ep,now);return a;
  }
  function updateFavoriteCard(card,ep,now){
    const live=ep.start<=now&&ep.end>now;card.href=live?'/#air':guideAiringUrl(ep,timeZone);card.dataset.cardKey=ep.id+'@'+ep.start;
    card.toggleAttribute('data-watch-live',live);
    const time=card.querySelector('time');time.dateTime=new Date(ep.start).toISOString();time.textContent=live?'В эфире с '+clock(ep.start):clock(ep.start);
    card.querySelector('strong').textContent=getShowDetails(ep.showId)?.label||ep.showTitle;
    card.querySelector('small').textContent=(date(ep.start)===date(now)?'Сегодня':date(ep.start))+' · '+displayEpisodeLabel(ep);
  }
  function personalShows(host,episodes,now,favouriteCount){
    delete host.dataset.signature;
    if(!favouriteCount){
      if(host.dataset.emptyState!=='no-favourites'){
        host.replaceChildren();
        const message=el('p','home-personal-empty','В избранном пока пусто. ');
        const link=el('a','','Выбери любимые шоу в коллекции.');
        link.href='/collection';
        message.append(link);
        host.append(message);
        host.dataset.emptyState='no-favourites';
        host.dataset.rendered='true';
      }
      host.setAttribute('aria-busy','false');
      return;
    }
    if(!episodes.length){
      if(host.dataset.emptyState!=='no-airings'){
        host.replaceChildren();
        const message=el('p','home-personal-empty','В ближайшие 24 часа для избранного эфира нет. ');
        const link=el('a','','Посмотреть программу любимых шоу.');
        link.href='/programme?filter=favourites';
        message.append(link);
        host.append(message);
        host.dataset.emptyState='no-airings';
        host.dataset.rendered='true';
      }
      host.setAttribute('aria-busy','false');
      return;
    }
    host.dataset.emptyState='';
    const existing=new Map(retainedPersonalCards([...host.children]).map(card=>[card.dataset.cardKey,card]));
    const ordered=[];
    for(const ep of episodes){
      const key=ep.id+'@'+ep.start;
      let card=existing.get(key);
      if(card)existing.delete(key);
      else card=favoriteCard(ep,now);
      updateFavoriteCard(card,ep,now);
      ordered.push(card);
    }
    clearPersonalPlaceholders(host);
    for(const card of existing.values())card.remove();
    ordered.forEach((card,index)=>{
      if(host.children[index]!==card)host.insertBefore(card,host.children[index]||null);
    });
    host.dataset.rendered='true';
    host.setAttribute('aria-busy','false');
  }
  function personalUnavailable(host){
    host.dataset.emptyState='';
    update(host,'unavailable',[el('p','home-loading','Показы избранных шоу пока недоступны.')]);
  }
  function status(host,message,retry){
    if(host.dataset.message===message)return;
    host.dataset.message=message;
    host.hidden=!message;
    host.replaceChildren(message);
    if(retry){
      const button=el('button','home-retry','Обновить');button.type='button';button.onclick=()=>void retry();
      host.append(' ',button);
    }
  }
  function renderHero(bukins,now){
    const localDay=channelDateKey(now,timeZone).slice(5);
    const holiday=localDay>='12-15'||localDay<='01-07';
    const film=weekFilms.find(item=>item.start>=now);
    const holidayFilm=weekFilms.find(item=>item.start>=now&&item.blockId?.startsWith('holiday'));
    const nextNew=newShows.map(id=>getShowDetails(id));
    const slides=[
      { id:'bukins', label:'Букины' },
      { id:'new', label:'Новинки', title:'Новые истории на NEON TV', caption:nextNew.map(show=>show.label).join(' · '),
        copy:'От бристольских вечеринок до ночных тайн Твин Пикс. Загляни в новую часть коллекции.', path:'/collection', art:artwork(nextNew[0].id,artwork('nana')) },
      { id:'cinema', label:'Кино', title:'Кино на этой неделе', caption:film?`${date(film.start)} в ${clock(film.start)} · ${film.title}`:'Сеансы недели',
        copy:weekFilms.slice(0,3).map(item=>`${date(item.start)} в ${clock(item.start)} — ${item.title}`).join(' · ')||'Сеансы появятся в программе после проверки медиатеки.', path:'/cinema', art:film?artwork(film.filmId,artwork('happy-together')):artwork('happy-together') },
    ];
    if(holiday)slides.push({id:'holiday',label:'Новогоднее кино',title:'Новогоднее кино',caption:holidayFilm?.title||'Кино под гирляндой',
      copy:'С 15 декабря по 7 января в Киное идут зимние истории. Доставай мандарины, ближайший сеанс уже в телегиде.',path:'/cinema',
      art:artwork(holidayFilm?.filmId||'film-home-alone',artwork('happy-together'))});
    if(slideIndex>=slides.length)slideIndex=0;
    const slide=slides[slideIndex];
    if(slidesHost.dataset.count!==String(slides.length)){
      slidesHost.dataset.count=String(slides.length);
      slidesHost.replaceChildren(...slides.map((item,index)=>{
        const button=el('button','',item.label);button.type='button';
        button.addEventListener('click',()=>{slideIndex=index;carouselManual=true;renderProgramme();});
        return button;
      }));
    }
    [...slidesHost.children].forEach((button,index)=>button.setAttribute('aria-pressed',String(index===slideIndex)));
    const isBukins=slide.id==='bukins';
    const image=isBukins?artwork('happy-together'):slide.art;
    if(featureImage.getAttribute('src')!==image)featureImage.src=image;
    featureImage.alt=isBukins?'Кадр из сериала «Счастливы вместе»':'';
    featureTitle.textContent=isBukins?'Счастливы вместе':slide.caption;
    feature.querySelector('.home-feature__caption small').textContent=isBukins?'ДОМАШНЯЯ КОМЕДИЯ':slide.label.toUpperCase();
    feature.href=isBukins?'/shows/happy-together':slide.path;
    feature.setAttribute('aria-label',isBukins?'Открыть страницу сериала Счастливы вместе':slide.title);
    if(!isBukins){
      heading.dataset.signature=slide.id;
      heading.textContent=slide.title;
      eyebrow.textContent='АНОНС · NEON TV';
      lede.textContent=slide.copy;
      action.href=slide.path;action.removeAttribute('data-watch-live');action.textContent='Подробнее ↗';
      return;
    }
    if(!bukins){
      if(!heading.dataset.signature)return;
      delete heading.dataset.signature;
      heading.replaceChildren(...neutralHeading);
      eyebrow.replaceChildren(...neutralEyebrow);
      lede.textContent=neutralLede;
      action.href='/#air';action.setAttribute('data-watch-live','');action.textContent=neutralAction;
      return;
    }
    const live=bukins.start<=now;
    const when=date(bukins.start)===date(now)?'Сегодня':date(bukins.start);
    const stamp=live?'Уже в эфире':when+' в '+clock(bukins.start);
    const signature=JSON.stringify([bukins.id,bukins.start,stamp]);
    if(heading.dataset.signature===signature)return;
    heading.dataset.signature=signature;
    heading.replaceChildren(document.createTextNode('Домой к Букиным.'),el('br'),el('span','',stamp));
    eyebrow.textContent='ЛЮБИМЫЙ СИТКОМ · NEON TV';
    lede.textContent='Знакомая квартира, семейные перепалки и Гена с Дашей. Заглядывай к Букиным на NEON TV.';
    action.href=live?'/#air':guideAiringUrl(bukins,timeZone);
    action.toggleAttribute('data-watch-live',live);
    action.textContent=live?'▶ Смотреть Букиных':'Этот показ в телегиде ↗';
  }
  function renderProgramme(){
    clearTimeout(boundaryTimer);
    const nextHost=$('#home-next-list'),personalHost=$('#home-tonight-grid');
    const favourites=readFavourites();
    if(!latestProgramme){
      if(!programmeStale)return;
      update(nextHost,'unavailable',[el('p','home-loading','Ближайшие показы пока недоступны.')]);
      if(favourites.size)personalUnavailable(personalHost);
      else personalShows(personalHost,[],0,0);
      return;
    }
    const {current,upcoming,until}=latestProgramme;
    const now=latestProgramme.now+Math.max(0,Date.now()-programmeFetchedAt);
    const episodes=[current,...upcoming].filter(Boolean);
    const featured=programmeStale?null:selectFeaturedAiring(episodes,now);
    const next=upcoming.filter(ep=>ep.start>now&&ep.end>now).slice(0,3);
    const personal=selectFavouriteAirings(episodes,favourites,now,until);
    renderHero(featured,now);
    const banners=latestProgramme.specials?.banners??[];
    const specials=$('#home-specials');
    specials.hidden=!banners.length;
    update(specials,JSON.stringify(banners),banners.map(banner=>{
      const line=el('p');line.append(el('strong','',`${banner.tomorrow?'Завтра':'Сегодня'} · Спецэфир «${banner.title}»`),' — '+banner.description);return line;
    }));
    update(nextHost,JSON.stringify([next,programmeStale]),next.length?next.map(airing):[
      el('p','home-loading',programmeStale?'Ближайшие показы пока недоступны.':'Ближайших показов пока нет в программе.'),
    ]);
    if(programmeStale&&favourites.size&&!personal.length)personalUnavailable(personalHost);
    else personalShows(personalHost,personal,now,favourites.size);
    const transitions=[featured?.start,featured?.end,next[0]?.start,...personal.flatMap(ep=>[ep.start,ep.end])];
    const boundary=Math.min(...transitions.filter(t=>t>now));
    if(Number.isFinite(boundary))boundaryTimer=setTimeout(renderProgramme,boundary-now);
  }
  async function refreshProgramme(){
    if(scope.disposed)return;if(busy){refreshAgain=true;return;}busy=true;
    try{
      const programme=await get('/api/programme?hours=24');if(scope.disposed)return;
      if(!Number.isFinite(programme.now)||!Array.isArray(programme.upcoming))throw Error('programme');
      latestProgramme=programme;programmeFetchedAt=Date.now();programmeStale=false;
      timeZone=programme.timeZone||timeZone;
      lastCurrent=programme.current?programme.current.id+'@'+programme.current.start:'';
      renderProgramme();
      const resume=!programme.current?Date.parse(programme.nextStartsAt)||Number(programme.nextStartsAt)||programme.upcoming[0]?.start:0;
      status($('#home-station-note'),resume?'Эфир продолжится в '+new Date(resume).toLocaleTimeString('ru-RU',{timeZone,hour:'2-digit',minute:'2-digit'})+' ('+timeZone+').':'Время показов в программе — '+timeZone+'.');
    }catch{
      if(scope.disposed)return;
      programmeStale=true;
      renderProgramme();
      status($('#home-station-note'),latestProgramme?'Расписание может быть устаревшим.':'Программа пока недоступна.',refreshProgramme);
    }finally{busy=false;if(refreshAgain){refreshAgain=false;void refreshProgramme();}}
  }
  async function refreshCatalogue(){
    if(scope.disposed||catalogueBusy)return;
    catalogueBusy=true;
    const host=$('#home-shows'),note=$('#home-collection-note');
    try{
      const catalogue=await get('/api/catalogue');if(scope.disposed)return;
      const shows=listShowDetails(),counts=new Map(catalogue.shows.map(s=>[s.id,s.readyCount]));
      update(host,JSON.stringify([...counts]),shows.map(s=>showCard(s,counts.get(s.id)||0)));
      status(note,'');
    }catch{
      if(scope.disposed)return;
      const hasCatalogue=host.dataset.signature&&host.dataset.signature!=='unavailable';
      if(!hasCatalogue)update(host,'unavailable',[]);
      status(note,hasCatalogue?'Данные коллекции могут быть устаревшими.':'Коллекция пока недоступна.',refreshCatalogue);
    }finally{catalogueBusy=false;}
  }
  scope.listen(window,'neon:player-state',event=>{const ep=event.detail?.broadcast?.current;if(ep&&lastCurrent&&ep.id+'@'+ep.start!==lastCurrent)void refreshProgramme();});
  const favouritesChanged=()=>{
    renderProgramme();
    if(!isPersonalProgrammeFresh(programmeFetchedAt))void refreshProgramme();
  };
  scope.listen(window,'neon:favourites-changed',favouritesChanged);
  scope.listen(window,'storage',event=>{if(event.key===FAVOURITE_KEY||event.key===null)favouritesChanged();});
  scope.listen(document,'visibilitychange',()=>{if(!document.hidden)renderProgramme();});
  scope.interval(()=>{if(!document.hidden){void refreshProgramme();void refreshCatalogue();}},30000);
  scope.interval(()=>{
    if(!latestProgramme||carouselManual||document.hidden||matchMedia('(prefers-reduced-motion: reduce)').matches||
      $('.home-hero').matches(':hover, :focus-within'))return;
    slideIndex=(slideIndex+1)%Number(slidesHost.dataset.count||1);
    renderProgramme();
  },12000);
  void loadEditorial().then(()=>{if(!scope.disposed){delete $('#home-shows').dataset.signature;void refreshCatalogue();renderProgramme();}});
  void get('/api/films').then(data=>{if(!scope.disposed){weekFilms=data.upcoming??[];renderProgramme();}}).catch(()=>{});
  void refreshProgramme();void refreshCatalogue();return()=>scope.dispose();
}
