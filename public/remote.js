const $ = selector => document.querySelector(selector);
const pairPanel = $('#pair-panel');
const controls = $('#controls');
const message = $('#message');
let paired = false;
let state = null;
let timer = null;

function showMessage(text, kind = '') {
  message.textContent = text;
  message.dataset.kind = kind;
}

function titleOf(item) {
  if (!item) return '—';
  const episodeNo = Number.isInteger(item.episode) ? `S${String(item.season || 1).padStart(2, '0')}·E${String(item.episode).padStart(2, '0')}` : '';
  return [item.showTitle || item.title || item.show, episodeNo, item.showTitle ? item.title : '']
    .filter(Boolean).join(' · ') || 'Передача в эфире';
}

function render(data) {
  state = data;
  const cast = data.cast || {};
  $('#signal').textContent = cast.active ? 'ЭФИР ИДЁТ' : cast.enabled ? 'ОЖИДАНИЕ' : 'LAN ВЫКЛ';
  $('#signal').style.color = cast.active ? '#8ef0c5' : '#ffce71';
  $('#current').textContent = data.current ? titleOf(data.current) : 'Эфир NEON TV';
  $('#episode').textContent = cast.error || (cast.active ? `${cast.device || 'Chromecast'} · ${cast.playerState || 'в эфире'}` : 'Эфир сейчас выключен');
  $('#next').textContent = titleOf(data.next);
  $('#device').textContent = cast.device ? `${cast.device}${Number.isFinite(cast.volumeLevel) ? ` · ${Math.round(cast.volumeLevel * 100)}%` : ''}` : 'Chromecast не выбран';
  $('#cast').textContent = cast.active ? 'Выключить эфир' : 'Включить эфир';
  $('#cast').setAttribute('aria-pressed', String(Boolean(cast.active)));
  const mute = $('[data-volume="mute"]');
  mute.textContent = cast.muted ? '🔇' : '🔊';
  for (const button of controls.querySelectorAll('button')) button.disabled = Boolean(cast.busy || !cast.enabled);
  for (const button of controls.querySelectorAll('.volume-row button')) button.disabled = Boolean(cast.busy || !cast.enabled || !cast.active);
}

async function request(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let result;
  try { result = await response.json(); } catch { result = {}; }
  if (!response.ok) {
    const error = new Error(result.error || `Ошибка ${response.status}`);
    error.status = response.status;
    error.code = result.code;
    throw error;
  }
  return result;
}

async function refresh() {
  try {
    const next = await request('/api/remote/status');
    paired = true;
    pairPanel.hidden = true;
    controls.hidden = false;
    render(next);
  } catch (error) {
    if (error.status === 401) {
      paired = false;
      pairPanel.hidden = false;
      controls.hidden = true;
      $('#signal').textContent = 'НЕТ СВЯЗИ';
      showMessage(error.message);
      return;
    }
    if (paired) showMessage(error.message, 'error');
  }
}

$('#pair').addEventListener('click', async () => {
  const button = $('#pair');
  const pin = $('#pin').value.trim();
  if (!/^\d{6}$/.test(pin)) return showMessage('Введи шесть цифр с экрана компьютера.', 'error');
  button.disabled = true;
  try {
    await request('/api/remote/pair', { pin });
    $('#pin').value = '';
    showMessage('Пульт подключён.', 'success');
    await refresh();
  } catch (error) { showMessage(error.message, 'error'); }
  finally { button.disabled = false; }
});

$('#pin').addEventListener('keydown', event => { if (event.key === 'Enter') $('#pair').click(); });
$('#pin').addEventListener('input', () => { $('#pin').value = $('#pin').value.replace(/\D/g, '').slice(0, 6); });

$('#cast').addEventListener('click', async () => {
  const button = $('#cast');
  button.disabled = true;
  try {
    const result = await request('/api/remote/cast', { action: state?.cast?.active ? 'stop' : 'start' });
    render({ ...state, cast: result });
    showMessage(result.active ? 'Эфир включён.' : 'Эфир выключен.', 'success');
    await refresh();
  } catch (error) { showMessage(error.message, 'error'); }
  finally { button.disabled = false; }
});

controls.addEventListener('click', async event => {
  const button = event.target.closest('button[data-volume]');
  if (!button) return;
  for (const item of controls.querySelectorAll('button')) item.disabled = true;
  try { render({ ...state, cast: await request('/api/remote/volume', { action: button.dataset.volume }) }); }
  catch (error) { showMessage(error.message, 'error'); }
  finally { for (const item of controls.querySelectorAll('button')) item.disabled = false; }
});

void refresh();
timer = setInterval(() => { if (!document.hidden) void refresh(); }, 4000);
window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
