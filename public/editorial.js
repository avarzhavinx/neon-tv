import { artwork, loadEditorial } from './editorial-catalogue.js';
import { guideAiringUrl } from './airing-link.js';

const aside = `
  <aside class="editorial-aside">
    <section class="box">
      <h2 class="box-title">На одной волне</h2>
      <div class="box-body">
        <div class="editorial-stats">
          <div><strong data-editorial-shows>—</strong><span>шоу</span></div>
          <div><strong data-editorial-episodes>—</strong><span>видео в коллекции</span></div>
        </div>
        <a href="/collection">Вся коллекция &gt;&gt;</a>
        <a href="/programme">Что будет дальше &gt;&gt;</a>
        <a href="/collection?filter=favourites">♥ Мои любимые шоу</a>
      </div>
    </section>
    <section class="box">
      <h2 class="box-title">Памятка зрителя</h2>
      <div class="box-body">
        Между передачами — короткие заставки, а в особые дни в программу заглядывают праздничные выпуски.
        <a href="/#settings">Звук и эффект ТВ &gt;&gt;</a>
      </div>
    </section>
  </aside>`;

const about = `
  <article class="editorial-article">
    <h2>Телевизор, в который хочется вернуться</h2>
    <p>В коллекции NEON TV 19 шоу. Утром Усаги спасает город и Пикачу отправляется в путь, вечером у Букиных найдётся повод для семейной перепалки. После одиннадцати можно налить кофе и свернуть в Твин Пикс.</p>
    <div class="portal-actions">
      <a class="portal-primary" href="/#air" data-watch-live>▶ К эфиру</a>
      <a class="portal-secondary" href="/collection">Выбрать любимые шоу</a>
    </div>
  </article>
  <article class="editorial-article">
    <h2>Как устроена программа</h2>
    <p>В Киное есть пятничные сеансы, семейное кино и фильмы к любимым сериалам. По субботам в 23:00 по Риму открывается «Арт-кино». В ночном эфире идут истории для тех, кто всё ещё с пультом в руках.</p>
    <p>Между фильмами и сериями — заставка NEON TV, анонс следующей передачи или музыкальная пауза. Точное время сеансов, в том числе праздничных, смотри в телегиде.</p>
    <a href="/programme">Открыть программу &gt;&gt;</a>
  </article>
  <article class="editorial-article editorial-faq" id="questions">
    <h2>Если ты только подключился</h2>
    <details>
      <summary>Почему серия уже началась?</summary>
      <p>Передачи идут по общей программе. Кнопка «К эфиру» возвращает к текущему моменту.</p>
    </details>
    <details>
      <summary>Как включить звук и поменять дорожку?</summary>
      <p>Нажми кнопку звука под экраном. Доступные дорожки находятся в настройках плеера. M включает и выключает звук, пробел или K ставит эфир на паузу, F или двойной клик по трансляции открывает полный экран. В полном экране ↑ и ↓ меняют громкость, а Esc или двойной клик возвращает к сайту. Клавиши F, K и M работают и при русской раскладке.</p>
      <a href="/#settings">К настройкам плеера &gt;&gt;</a>
    </details>
    <details>
      <summary>Можно сохранить любимые шоу?</summary>
      <p>Нажми звёздочку в коллекции или на странице шоу. Избранное хранится в этом браузере, а ближайшие показы любимых шоу появляются на главной.</p>
    </details>
    <details>
      <summary>Что будет, если закрыть сайт?</summary>
      <p>Программа продолжит идти, пока включён компьютер. Вернувшись, ты попадёшь в текущий момент. Во время сна или выключения компьютера локальный канал недоступен.</p>
    </details>
  </article>`;

const articles = `
  <div id="editorial-dispatch"></div>
  <article class="editorial-article" id="satoshi-kon">
    <h2>Неделя Сатоси Кона</h2>
    <p>В «Агенте паранойи» по городу ходят странные слухи, а «Токийские крёстные отцы» ищут семью найденного младенца. Два Токио одного режиссёра помещаются на одной телевизионной волне. Даты показов появятся в программе, когда эфирная копия будет готова.</p>
    <a href="/shows/paranoia-agent">Об «Агенте паранойи» &gt;&gt;</a>
  </article>
  <article class="editorial-article" id="full-programme">
    <h2>Когда снова к Букиным?</h2>
    <img class="editorial-image" src="/art/happy-together.jpg" data-art="happy-together" alt="Кадр из «Счастливы вместе»" width="640" height="360">
    <p>У Гены и Даши всегда есть о чём поспорить. Если хочется заглянуть к ним в гости, в телегиде можно выбрать «Счастливы вместе» и увидеть ближайшие показы на неделе.</p>
    <a href="/programme?show=happy-together">Найти «Счастливы вместе» в программе &gt;&gt;</a>
  </article>
  <article class="editorial-article" id="after-nine">
    <h2>Три истории о жизни в большом городе</h2>
    <img class="editorial-image" src="/art/nana.jpg" data-art="nana" alt="Две Наны в поезде" width="640" height="360" loading="lazy">
    <p>В NANA две попутчицы знакомятся в поезде до Токио. В Paradise Kiss Юкари открывает для себя мир моды, а в «Сплетнице» слухи меняют жизнь друзей на Манхэттене. На страницах шоу есть даты ближайших показов.</p>
    <div class="portal-actions">
      <a class="portal-secondary" href="/shows/nana">NANA</a>
      <a class="portal-secondary" href="/shows/paradise-kiss">Paradise Kiss</a>
      <a class="portal-secondary" href="/shows/gossip-girl">Сплетница</a>
    </div>
  </article>
  <article class="editorial-article" id="first-episodes">
    <h2>Мультсериалы в коллекции</h2>
    <p>Школьные будни и шпионские задания в «Тотали Спайс!», приключения Арнольда в большом городе и лесная сказка «По ту сторону изгороди». Добавь любимый мультсериал в избранное, чтобы видеть его ближайшие показы на главной.</p>
    <a href="/collection">Заглянуть в коллекцию &gt;&gt;</a>
  </article>`;

export function mountView(viewRoot) {
  const root = viewRoot.querySelector('#editorial-content');
  if (!root) return;

  const controller = new AbortController();
  const news = location.pathname === '/news';
  const page = news ? 'Журнал канала' : 'О канале';
  document.title = page + ' :: NEON TV';
  document.body.dataset.page = news ? 'news' : 'about';
  root.innerHTML = `
    <nav class="portal-breadcrumbs" aria-label="Хлебные крошки">
      <a href="/">Главная</a><span>›</span><span>${page}</span>
    </nav>
    <section class="editorial-hero">
      <h1>${page}</h1>
      <p>${news ? 'Что посмотреть на NEON TV и где найти ближайшие показы.' : 'Домашний телеканал с прямым эфиром, телегидом и коллекцией любимых шоу.'}</p>
    </section>
    <div class="editorial-layout"><div>${news ? articles : about}</div>${aside}</div>`;

  // Static legacy images stay as a fallback until the v2 manifest loads.
  void loadEditorial().then(() => {
    if (controller.signal.aborted) return;
    for (const image of root.querySelectorAll('.editorial-image[data-art]')) {
      image.src = artwork(image.dataset.art, image.getAttribute('src'));
    }
  }).catch(() => {});

  void fetch('/api/catalogue', { cache: 'no-store', signal: controller.signal })
    .then(response => {
      if (!response.ok) throw Error('station');
      return response.json();
    })
    .then(data => {
      root.querySelector('[data-editorial-shows]').textContent = data.shows.length;
      root.querySelector('[data-editorial-episodes]').textContent = data.totals.readyCount;
    })
    .catch(() => {});

  if (news) {
    const host = root.querySelector('#editorial-dispatch');
    const add = (title, copy, href, caption) => {
      const article = document.createElement('article');
      article.className = 'editorial-article';
      const heading = document.createElement('h2');
      const paragraph = document.createElement('p');
      const link = document.createElement('a');
      heading.textContent = title; paragraph.textContent = copy; link.href = href; link.textContent = caption;
      article.append(heading, paragraph, link); host.append(article);
    };
    void loadEditorial().then(data => {
      if (controller.signal.aborted) return;
      const titles = ['skins', 'twin-peaks', 'euphoria', 'lain'].map(id => data.shows?.[id]?.title).filter(Boolean);
      if (titles.length) add('Новое на канале', titles.join(' · '), '/collection', 'Открыть коллекцию »');
    });
    void fetch('/api/films', { signal: controller.signal }).then(response => response.json()).then(data => {
      if (controller.signal.aborted) return;
      const film = data.upcoming?.find(item => item.filmId === 'film-mulholland-drive') ?? data.upcoming?.[0];
      if (!film) return;
      const when = new Intl.DateTimeFormat('ru-RU', {
        timeZone: data.timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
      }).format(film.start);
      add(`${film.premiere ? 'Премьера' : 'Ближайший сеанс'} · «${film.title}»`,
        `Ставь напоминание. В программе — ${when} по Риму.`, guideAiringUrl(film, data.timeZone), 'Сеанс в телегиде »');
    }).catch(() => {});
  }

  return () => controller.abort();
}
