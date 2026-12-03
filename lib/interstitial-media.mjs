import { spawn } from 'node:child_process';
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants, setPriority } from 'node:os';
import { AUDIO_PROCESS_TIMEOUT } from './audio-normalization.mjs';

const IDENT_VARIANTS = new Set(['day', 'evening', 'night', 'newyear', 'special', 'countdown']);
const THEMES = {
  day: { bg: '0d294c', glow: '5585b8', accent: 'f2d08b', title: 'NEON TV', sub: 'ТВОЙ РИТМ' },
  evening: { bg: '0e2343', glow: '3b679d', accent: 'ffd889', title: 'NEON TV', sub: 'ВЕЧЕР НАЧИНАЕТСЯ' },
  night: { bg: '091626', glow: '325d91', accent: 'ebc67c', title: 'NEON TV', sub: 'НОЧНОЙ ЭФИР' },
  newyear: { bg: '122c4e', glow: '547daf', accent: 'ffdc75', title: 'NEON TV', sub: 'С НОВЫМ ГОДОМ!' },
  special: { bg: '11264d', glow: '557ca8', accent: 'ffdc75', title: 'NEON TV', sub: 'СПЕЦЭФИР' },
  countdown: { bg: '11264d', glow: '557ca8', accent: 'ffdc75', title: 'NEON TV', sub: 'НОВОГОДНЯЯ НОЧЬ' },
};
const DURATIONS = { ident: 7, next: 6, promo: 12, 'station-card': 10 };
const probeArgs = ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,duration,sample_rate,channels,avg_frame_rate,has_b_frames', '-of', 'json'];
const encodeArgs = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2',
  '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart',
];

/** Generate cacheable NEON TV interstitials using only the configured Jellyfin FFmpeg tools. */
export class InterstitialMedia {
  constructor({ ffmpeg, ffprobe, cacheDir, logo, audioNormalization } = {}) {
    if (!ffmpeg || !ffprobe || !cacheDir) throw new TypeError('ffmpeg, ffprobe and cacheDir are required');
    this.ffmpeg = ffmpeg; this.ffprobe = ffprobe; this.cacheDir = path.resolve(cacheDir); this.logo = logo ? path.resolve(logo) : null;
    this.audioNormalization = audioNormalization;
    this.rendering = new Map(); this.children = new Set(); this.closed = false; this.runTail = Promise.resolve();
  }

  renderIdent({ variant = 'day', id } = {}) {
    if (!IDENT_VARIANTS.has(variant)) throw new RangeError(`Unknown ident variant: ${variant}`);
    const theme = THEMES[variant];
    return this.#render({ id: id ?? `ident-${variant}`, duration: DURATIONS.ident, category: 'ident', tags: [variant], theme, title: theme.title, sub: theme.sub, logo: this.logo });
  }

  async renderCountdown({ id = 'newyear-countdown', start, duration = 301 } = {}) {
    if (!Number.isFinite(start) || duration !== 301) throw new TypeError('New Year countdown requires an absolute start and a five-minute countdown plus a one-second midnight hold');
    if (this.closed) throw new Error('InterstitialMedia is closed');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new TypeError('Invalid interstitial id');
    await mkdir(this.cacheDir, { recursive: true });
    const logoStat = this.logo ? await stat(this.logo) : null;
    const signature = hash(JSON.stringify({ renderer: 'newyear-countdown-v2', start, duration, logo: this.logo, logoSize: logoStat?.size, logoMtime: logoStat?.mtimeMs, audio: this.audioNormalization?.profile || undefined }));
    const file = path.join(this.cacheDir, `interstitial-${id}-${signature}.mp4`);
    try { if ((await stat(file)).size > 0) return descriptor(file, id, duration, 'ident', ['countdown', 'newyear']); } catch {}
    const running = this.rendering.get(file);
    if (running) return running;
    const task = this.#renderCountdownFile({ file, id, duration });
    this.rendering.set(file, task);
    try { return await task; } finally { this.rendering.delete(file); }
  }

  async #renderCountdownFile({ file, id, duration }) {
    const temp = `${file}.${process.pid}.${Date.now()}.partial.mp4`;
    const logoIndex = 1;
    const hasLogo = Boolean(this.logo);
    const audioIndex = logoIndex + Number(hasLogo);
    const filters = [
      'drawbox=x=112:y=108:w=1056:h=504:color=#07192e@0.72:t=fill',
      'drawbox=x=112:y=108:w=1056:h=504:color=#ffdc75@0.9:t=3',
      'drawbox=x=112:y=108:w=1056:h=94:color=white@0.1:t=fill',
      "drawtext=font='Arial':text='НОВОГОДНИЙ ОТСЧЁТ':fontcolor=#ffdc75:fontsize=36:x=(w-text_w)/2:y=145:shadowcolor=black@0.8:shadowx=2:shadowy=2",
      "drawtext=font='Arial':text='ДО НОВОГО ГОДА':fontcolor=white:fontsize=30:x=(w-text_w)/2:y=265:shadowcolor=black@0.8:shadowx=2:shadowy=2",
      "drawtext=font='Arial':text='%{eif\\:if(lt(t\\,300)\\,300-floor(t)\\,0)/60\\:d\\:2}\\:%{eif\\:mod(if(lt(t\\,300)\\,300-floor(t)\\,0)\\,60)\\:d\\:2}':fontcolor=#ffdc75:fontsize=112:x=(w-text_w)/2:y=345:box=1:boxcolor=#07192e@0.8:boxborderw=24",
      "drawtext=font='Arial':text='ROME %{eif\\:floor(mod(86100+min(floor(t)\\,300)\\,86400)/3600)\\:d\\:2}\\:%{eif\\:floor(mod(86100+min(floor(t)\\,300)\\,3600)/60)\\:d\\:2}\\:%{eif\\:mod(86100+min(floor(t)\\,300)\\,60)\\:d\\:2}':fontcolor=white@0.9:fontsize=30:x=(w-text_w)/2:y=540",
      'format=yuv420p',
    ].join(',');
    const filter = `[0:v]${filters}[base];${hasLogo ? `[${logoIndex}:v]scale=88:88:force_original_aspect_ratio=decrease,format=rgba[logo];[base][logo]overlay=x=596:y=185[branded];` : ''}`;
    const inputLabel = hasLogo ? 'branded' : 'base';
    const audio = `aevalsrc=0.08*sin(2*PI*440*t)*exp(-8*mod(t\\,1))+if(gte(t\\,300)\\,0.12*sin(2*PI*660*(t-300))*exp(-4*max(0\\,t-300))\\,0)|0.08*sin(2*PI*446*t)*exp(-8*mod(t\\,1))+if(gte(t\\,300)\\,0.12*sin(2*PI*666*(t-300))*exp(-4*max(0\\,t-300))\\,0):s=48000:d=${duration}`;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_complex_threads', '1', '-y',
      '-f', 'lavfi', '-i', `gradients=s=1280x720:r=24:c0=#122c4e:c1=#547daf:x0=0:y0=720:x1=1280:y1=0:d=${duration}:speed=0.08`];
    if (hasLogo) args.push('-threads', '1', '-loop', '1', '-framerate', '24', '-i', this.logo);
    const input = ['-f', 'lavfi', '-i', audio];
    const audioFilter = await this.#audioFilter({ input, duration });
    args.push(...input, '-t', String(duration), '-filter_complex',
      `${filter}[${inputLabel}]drawgrid=width=iw:height=72:thickness=2:color=#ffdc75@0.22:enable='lt(mod(t,2.4),0.18)'[vout]`,
      '-map', '[vout]', '-map', `${audioIndex}:a`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-r', '24', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-bf', '0', '-threads', '2',
      ...(audioFilter ? ['-af', audioFilter] : []),
      '-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', temp);
    try {
      await this.#run(this.ffmpeg, args, { rejectRenderErrors: true });
      if (audioFilter) await this.audioNormalization.verifyOutput(temp, this.#runAudio);
      const probe = JSON.parse(await this.#run(this.ffprobe, [...probeArgs, temp]));
      verifyProbe(probe, duration);
      const video = probe.streams?.find(stream => stream.codec_type === 'video');
      if (video?.avg_frame_rate !== '24/1' || video?.has_b_frames === 1) throw new Error('Countdown must use 24fps video with no B-frames');
      await rename(temp, file);
    } catch (error) { await unlink(temp).catch(() => {}); throw error; }
    return descriptor(file, id, duration, 'ident', ['countdown', 'newyear']);
  }

  renderNext({ id, title, startsAt, source, sourceAt, timeZone = 'Europe/Rome' } = {}) {
    return this.#render({ id: id ?? `next-${hash(`${title}|${startsAt}`)}`, duration: DURATIONS.next, category: 'next', tags: ['upcoming'], theme: THEMES.evening, title: title || 'Скоро в эфире', sub: startsAt ? `В ${formatTime(startsAt, timeZone)} · РИМ` : 'СЛЕДУЮЩИЙ ЭПИЗОД', source, sourceAt });
  }

  renderPromo({ id, title, startsAt, source, sourceAt, label, timeZone = 'Europe/Rome' } = {}) {
    const time = startsAt ? formatTime(startsAt, timeZone) : '';
    const headline = label || (time ? `Сегодня в ${time}` : 'Скоро в эфире');
    return this.#render({ id: id ?? `promo-${hash(`${headline}|${title}`)}`, duration: DURATIONS.promo, category: 'promo', tags: ['upcoming'], theme: THEMES.day, title: headline, sub: title || 'NEON TV', source, sourceAt });
  }

  renderStationCard({ id, time, label, timeZone = 'Europe/Rome' } = {}) {
    return this.#render({ id: id ?? `station-${hash(`${time}|${label}`)}`, duration: DURATIONS['station-card'], category: 'station-card', tags: ['night'], theme: THEMES.night, title: time || new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone }), sub: label || 'NEON TV · НОЧНОЙ ЭФИР' });
  }

  async renderClip({ id, source, sourceOffset = 0, duration, audioNormalized = false } = {}) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id ?? '') || !source || !Number.isFinite(sourceOffset) || sourceOffset < 0 || !Number.isFinite(duration) || duration <= 0 || duration > 300) throw new TypeError('id must be a safe identifier, with source, nonnegative sourceOffset and duration (up to 300s)');
    source = path.resolve(source);
    const info = await stat(source);
    const profile = this.audioNormalization?.profile;
    const version = audioNormalized ? 'segment-v4-source-normalized' : 'segment-v3';
    const key = hash(`${version}|${source}|${info.size}|${info.mtimeMs}|${sourceOffset}|${duration}${profile ? `|${profile}` : ''}`);
    const clipId = `clip-${id}-${key}`;
    return this.#renderSource({ id: clipId, source, sourceOffset, duration, sourceStat: info, audioNormalized });
  }

  async #renderSource({ id, source, sourceOffset, duration, sourceStat, audioNormalized }) {
    if (this.closed) throw new Error('InterstitialMedia is closed');
    await mkdir(this.cacheDir, { recursive: true });
    const file = path.join(this.cacheDir, `interstitial-${id}.mp4`);
    try { if ((await stat(file)).size > 0) return descriptor(file, id, duration, 'ident', ['segment']); } catch {}
    const running = this.rendering.get(file);
    if (running) return running;
    const task = (async () => {
      const temp = `${file}.${process.pid}.${Date.now()}.partial.mp4`;
      try {
        const audioFilter = audioNormalized ? null : await this.#audioFilter({
          file: source, size: sourceStat.size, mtime: sourceStat.mtimeMs, start: sourceOffset, duration,
        });
        // TS indexes can seek past the requested frame. Decode a short lead-in
        // and trim it after opening the input so audio and video start together.
        const inputOffset = /\.(?:ts|m2ts)$/i.test(source) ? Math.max(0, sourceOffset - 2) : sourceOffset;
        const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-filter_threads', '1', '-y',
          '-ss', String(inputOffset), '-i', source,
          ...(inputOffset < sourceOffset ? ['-ss', String(sourceOffset - inputOffset)] : []),
          '-t', String(duration), '-map', '0:V:0', '-map', '0:a:0',
          '-vf', "scale=w='max(2,trunc(min(1280,720*dar)/2)*2)':h='max(2,trunc(min(720,1280/dar)/2)*2)',setsar=1,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
          ...(audioFilter ? ['-af', audioFilter] : []),
          ...encodeArgs, temp];
        await this.#run(this.ffmpeg, args);
        if ((audioFilter || audioNormalized) && this.audioNormalization?.profile) await this.audioNormalization.verifyOutput(temp, this.#runAudio);
        const after = await stat(source);
        if (after.size !== sourceStat.size || after.mtimeMs !== sourceStat.mtimeMs) throw new Error('Source changed during segment render');
        const probe = JSON.parse(await this.#run(this.ffprobe, [...probeArgs, temp]));
        verifyProbe(probe, duration);
        await rename(temp, file);
        return descriptor(file, id, duration, 'ident', ['segment']);
      } catch (error) { await unlink(temp).catch(() => {}); throw error; }
    })();
    this.rendering.set(file, task);
    try { return await task; } finally { this.rendering.delete(file); }
  }

  async #render({ id, duration, category, tags, theme, title, sub, source, sourceAt = 2, logo = this.logo }) {
    if (this.closed) throw new Error('InterstitialMedia is closed');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new TypeError('Invalid interstitial id');
    await mkdir(this.cacheDir, { recursive: true });
    if (source) source = path.resolve(source);
    const sourceStat = source ? await stat(source) : null;
    const logoStat = logo ? await stat(logo) : null;
    const signature = hash(JSON.stringify({ renderer: source ? 'v6' : 'v5', id, duration, title, sub, source, sourceAt, sourceSize: sourceStat?.size, sourceMtime: sourceStat?.mtimeMs, theme, logo, logoSize: logoStat?.size, logoMtime: logoStat?.mtimeMs, audio: this.audioNormalization?.profile || undefined }));
    const file = path.join(this.cacheDir, `interstitial-${id}-${signature}.mp4`);
    try { if ((await stat(file)).size > 0) return descriptor(file, id, duration, category, tags); } catch {}
    const running = this.rendering.get(file);
    if (running) return running;
    const task = this.#renderFile({ file, id, duration, category, tags, theme, title, sub, source, sourceAt, sourceStat, logo });
    this.rendering.set(file, task);
    try { return await task; } finally { this.rendering.delete(file); }
  }

  async #renderFile({ file, id, duration, category, tags, theme, title, sub, source, sourceAt, sourceStat, logo }) {
    if (this.closed) throw new Error('InterstitialMedia is closed');
    const temp = `${file}.${process.pid}.${Date.now()}.partial.mp4`;
    const titleFile = `${file}.${process.pid}.title.txt`, subFile = `${file}.${process.pid}.sub.txt`;
    const titleText = String(title ?? '').replace(/[\r\n]+/g, ' ').trim();
    const titleLines = source ? [] : [titleText];
    if (source) {
      for (const word of titleText.split(/\s+/)) {
        const lastLine = titleLines.at(-1);
        if (lastLine && lastLine.length + word.length < 40) titleLines[titleLines.length - 1] += ` ${word}`;
        else titleLines.push(word);
      }
    }
    const longestLine = Math.max(1, ...titleLines.map(line => line.length));
    const maxFontSize = source ? Math.min(58, Math.floor(116 / titleLines.length) - 8) : 92;
    const fontSize = Math.max(12, Math.min(maxFontSize, Math.floor((source ? 850 : 1400) / longestLine)));
    const x = source ? 100 : logo ? 555 : 200;
    const header = category === 'next' ? 'ДАЛЕЕ' : category === 'promo' ? 'АНОНС' : 'НА СВОЕЙ ВОЛНЕ';
    const filters = [
      'drawbox=x=46:y=82:w=1188:h=556:color=#07192e@0.72:t=fill',
      `drawbox=x=46:y=82:w=1188:h=556:color=#${theme.accent}@0.85:t=2`,
      'drawbox=x=48:y=84:w=1184:h=85:color=white@0.13:t=fill',
      'drawbox=x=48:y=84:w=1184:h=41:color=white@0.08:t=fill',
      `drawbox=x=48:y=606:w=1184:h=30:color=#${theme.accent}@0.88:t=fill`,
      'drawbox=x=48:y=606:w=1184:h=9:color=white@0.38:t=fill',
      'drawgrid=width=iw:height=5:thickness=1:color=white@0.045',
      `drawtext=font='Arial':text='${header}':fontcolor=#${theme.accent}:fontsize=27:x=95:y=115:shadowx=2:shadowy=2`,
      `drawtext=font='Arial':textfile='${path.basename(titleFile)}':expansion=none:fontcolor=white:fontsize=${fontSize}:line_spacing=8:x='${x}-34*max(0,1-t*1.5)':y=310:shadowcolor=black@0.8:shadowx=2:shadowy=3`,
      `drawtext=font='Arial':textfile='${path.basename(subFile)}':expansion=none:fontcolor=#${theme.accent}:fontsize=26:x=${x}:y=428:shadowcolor=black@0.8:shadowx=2:shadowy=2`,
      'format=yuv420p',
    ].join(',');
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_complex_threads', '1', '-y',
      '-f', 'lavfi', '-i', `gradients=s=1280x720:r=24:c0=#${theme.bg}:c1=#${theme.glow}:x0=0:y0=720:x1=1280:y1=0:d=${duration}:speed=0.08`];
    if (source) args.push('-threads', '1', '-ss', String(sourceAt), '-i', source);
    const logoIndex = source ? 2 : 1;
    if (logo) args.push('-threads', '1', '-loop', '1', '-framerate', '24', '-i', logo);
    const audioIndex = logoIndex + Number(Boolean(logo));
    const still = source ? "[1:v]trim=end_frame=1,scale=502:342:force_original_aspect_ratio=increase,crop=502:342,setsar=1,pad=510:350:4:4:color=0xf2d08b,loop=loop=-1:size=1:start=0,setpts=N/(24*TB)[still];[base][still]overlay=x='674+36*max(0,1-t*1.5)':y=208[card];" : '';
    const logoSize = source ? 85 : 315;
    const background = source ? 'card' : 'base';
    const badge = logo ? `[${logoIndex}:v]scale=${logoSize}:${logoSize}:force_original_aspect_ratio=decrease,format=rgba[logo];[${background}][logo]overlay=x='${source ? 98 : 133}-26*max(0,1-t*1.5)':y=${source ? 196 : 212}[branded];` : '';
    const shimmer = `[${logo ? 'branded' : background}]drawgrid=width=iw:height=64:thickness=2:color=white@0.08:enable='lt(mod(t,2.8),0.19)'[vout]`;
    const input = generatedAudio(duration, Boolean(this.audioNormalization?.profile));
    const audioFilter = await this.#audioFilter({ input, duration });
    args.push(...input,
      '-t', String(duration),
      '-filter_complex', `[0:v]${filters}[base];${still}${badge}${shimmer}`,
      '-map', '[vout]', '-map', `${audioIndex}:a:0`,
      ...(audioFilter ? ['-af', audioFilter] : []),
      ...encodeArgs, temp);
    try {
      await writeFile(titleFile, titleLines.join('\n'), 'utf8');
      await writeFile(subFile, String(sub ?? '').replace(/[\r\n]+/g, ' '), 'utf8');
      await this.#run(this.ffmpeg, args);
      if (audioFilter) await this.audioNormalization.verifyOutput(temp, this.#runAudio);
      if (source) { const after = await stat(source); if (after.size !== sourceStat.size || after.mtimeMs !== sourceStat.mtimeMs) throw new Error('Source changed during render'); }
      const probeText = await this.#run(this.ffprobe, [...probeArgs, temp]);
      const probe = JSON.parse(probeText);
      verifyProbe(probe, duration);
      await rename(temp, file);
    } catch (error) { await unlink(temp).catch(() => {}); throw error; }
    finally { await Promise.all([unlink(titleFile).catch(() => {}), unlink(subFile).catch(() => {})]); }
    return descriptor(file, id, duration, category, tags);
  }

  async #audioFilter(source) {
    if (!this.audioNormalization?.profile) return null;
    const measured = await this.audioNormalization.measure(source, this.#runAudio);
    return this.audioNormalization.filter(measured);
  }

  #runAudio = (kind, args) =>
    this.#run(kind === 'probe' ? this.ffprobe : this.ffmpeg, args, { captureStderr: true });

  async #run(command, args, { captureStderr = false, rejectRenderErrors = false } = {}) {
    if (this.closed) throw new Error('InterstitialMedia is closed');
    let release;
    const prior = this.runTail;
    this.runTail = new Promise(resolve => { release = resolve; });
    await prior;
    if (this.closed) { release(); throw new Error('InterstitialMedia is closed'); }
    let child, timeout;
    try {
      child = spawn(command, args, { cwd: this.cacheDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.children.add(child);
      if (child.pid && command === this.ffmpeg) {
        try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
      }
      timeout = setTimeout(() => child.kill(), command === this.ffprobe ? 30_000 : AUDIO_PROCESS_TIMEOUT);
      timeout.unref();
      return await new Promise((resolve, reject) => {
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-65536); });
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-5000); });
        child.once('error', reject);
        child.once('close', code => {
          if (code !== 0) return reject(new Error(`${path.basename(command)} exited ${code}: ${stderr}`));
          const ffmpegErrors = rejectRenderErrors ? stderr.split(/\r?\n/).filter(line => line.trim() && !/fontconfig (?:warning|error):/i.test(line)) : [];
          if (ffmpegErrors.length) return reject(new Error(`${path.basename(command)} reported an error: ${ffmpegErrors.join('\n')}`));
          resolve(captureStderr ? { stdout, stderr } : stdout);
        });
      });
    } finally { clearTimeout(timeout); this.children.delete(child); release(); }
  }

  async close() {
    this.closed = true;
    for (const child of this.children) child.kill();
    await Promise.allSettled(this.rendering.values());
  }
}

function generatedAudio(duration, normalized) {
  const fade = level => `volume='if(lt(t,${duration * 0.72}),${level},${level}*(${duration}-t)/(${duration}*0.28))':eval=frame`;
  const chirp = `aevalsrc=0.19*sin(2*PI*(220*t+55*t*t))*exp(-2.7*t/${duration})|0.19*sin(2*PI*(225*t+58*t*t))*exp(-2.7*t/${duration}):s=48000:d=${duration}`;
  const noise = `anoisesrc=color=pink:amplitude=0.18:sample_rate=48000:duration=${duration}${normalized ? ':seed=17442' : ''}`;
  const stereo = 'aformat=sample_rates=48000:channel_layouts=stereo';
  const mix = `[chirp][noise]amix=inputs=2:duration=first:normalize=0${normalized ? '' : ',alimiter=limit=0.82'}`;
  return ['-f', 'lavfi', '-i', `${chirp},${stereo},${fade(0.62)}[chirp];${noise},${stereo},highpass=f=350,lowpass=f=2400,${fade(0.34)}[noise];${mix}`];
}

function descriptor(file, id, duration, category, tags) { return { id, path: file, duration, type: 'interstitial', category, tags }; }
function hash(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 12); }
function verifyProbe(probe, duration) {
  const video = probe.streams?.find(s => s.codec_type === 'video');
  const audio = probe.streams?.find(s => s.codec_type === 'audio');
  const total = Number(probe.format?.duration);
  if (video?.codec_name !== 'h264' || video.width !== 1280 || video.height !== 720 || audio?.codec_name !== 'aac' || audio.sample_rate !== '48000' || audio.channels !== 2 || !Number.isFinite(total) || Math.abs(total - duration) > 0.25) throw new Error('Rendered media failed H.264 720p stereo AAC duration validation');
  for (const stream of [video, audio]) if (stream.duration && Math.abs(Number(stream.duration) - duration) > 0.25) throw new Error('Rendered audio/video durations differ from target');
}
function formatTime(value, timeZone = 'Europe/Rome') { const date = new Date(value); return Number.isNaN(date.valueOf()) ? String(value) : new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone }).format(date); }
