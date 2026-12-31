#!/usr/bin/env node
/**
 * Motor Autónomo 24/7 en la Nube para @tinta.enpausa
 * - Prioridad 1: Publica la siguiente pieza pendiente de `cola_nube.json` según la ventana (morning/midday/night).
 * - Prioridad 2 (Modo Infinito): Si `cola_nube.json` se vacía, genera y renderiza automáticamente un
 *   carrusel filosófico profundo de 6 slides (4:5) o un Reel nocturno atmosférico con piano (9:16)
 *   usando Chrome + FFmpeg preinstalados en GitHub Actions, lo sube al Release y lo publica vía Meta Graph API v22.0.
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import ffmpegStatic from 'ffmpeg-static';

const execFileAsync = promisify(execFile);

const ROOT = process.cwd();
const QUEUE_FILE = path.join(ROOT, 'cola_nube.json');
const HISTORY_FILE = path.join(ROOT, 'historial_publicados.json');
const QUOTES_FILE = path.join(ROOT, 'data/codex-corpus.json');

const META_TOKEN = (process.env.META_ACCESS_TOKEN || '').trim();
const IG_ID = (process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim();
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GITHUB_REPO = (process.env.GITHUB_REPOSITORY || 'jyfc101272-beep/tinta-en-pausa-nube').trim();
const RELEASE_TAG = (process.env.RELEASE_TAG || 'tinta-en-pausa-media').trim();
const DRY_RUN = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';
const FORCE_GENERATE = String(process.env.FORCE_GENERATE || 'false').toLowerCase() === 'true';
const SLOT_OVERRIDE = (process.env.SLOT_OVERRIDE || 'auto').trim().toLowerCase();
const GRAPH_BASE = `https://graph.facebook.com/v22.0`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath + '.tmp', JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(filePath + '.tmp', filePath);
}

const PUBLISH_TIME_ZONE = 'America/Mexico_City';
const SCHEDULE_SLOTS = {
  '45 13 * * *': 'morning',
  '30 20 * * *': 'midday',
  '30 3 * * *': 'night',
  '45 13 * * 0-6': 'morning',
  '30 20 * * 0-6': 'midday',
  '30 3 * * 0-6': 'night',
};
const SLOT_MINUTE = { morning: 465, midday: 870, night: 1290 };

function mexicoClock(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PUBLISH_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return [`${fields.year}-${fields.month}-${fields.day}`, Number(fields.hour) * 60 + Number(fields.minute)];
}

function automaticSlotDate(date, slot, cron) {
  const [day, minutes] = mexicoClock(date);
  // A delayed cron can start after midnight. Use the date of its intended local slot.
  if (!cron || minutes >= SLOT_MINUTE[slot]) return day;
  return mexicoClock(new Date(date.getTime() - 86400000))[0];
}

function alreadyPublishedSlot(history, slot, slotDate) {
  return history.some((entry) => entry.externalMediaId && entry.slot === slot &&
    (entry.slotDate || (entry.publishedAt && mexicoClock(new Date(entry.publishedAt))[0])) === slotDate);
}

function detectMexicoSlot() {
  if (['morning', 'midday', 'night'].includes(SLOT_OVERRIDE)) return SLOT_OVERRIDE;
  const cdmxHour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Mexico_City',
      hour: '2-digit',
      hour12: false,
    }).format(new Date()),
  );
  if (cdmxHour >= 5 && cdmxHour < 12) return 'morning';
  if (cdmxHour >= 12 && cdmxHour < 18) return 'midday';
  return 'night';
}

function escapeHtml(input = '') {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatEditorialItalics(text = '') {
  return escapeHtml(text).replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No se encontró ejecutable de Google Chrome/Chromium en el runner.');
}

// A standby run represents exactly one late, already scheduled, queued item.
// The original cron and the standby share the workflow's concurrency group.
const STANDBY_PREFIX = 'turno-v1:';
function slotStart(date, slot) {
  return Date.parse(date + 'T00:00:00-06:00') + SLOT_MINUTE[slot] * 60000;
}
function standbyRequest(id, event, slot, now) {
  if (!id.startsWith(STANDBY_PREFIX)) return null;
  const match = /^turno-v1:(\d{4}-\d{2}-\d{2}):(morning|midday|night):([\w-]{1,160}):([a-f0-9]{64})$/.exec(id);
  if (!match || event !== 'workflow_dispatch' || match[2] !== slot || FORCE_GENERATE) throw Error('Respaldo inválido.');
  const [, date, , expected, digest] = match;
  const age = now - slotStart(date, slot);
  if (date !== mexicoClock(new Date(now))[0] || !Number.isFinite(age) || age < 15 * 60000 || age > 110 * 60000) {
    throw Error('El respaldo está fuera de la ventana del turno.');
  }
  return { date, expected, digest };
}
function selectPending(queue, history, slot, standby) {
  const published = new Set(history.filter(h => h.externalMediaId).map(h => h.id));
  const pool = queue.filter(p => p.status === 'pending' && !p.externalMediaId && !p.immediateOnly && !published.has(p.id));
  const item = pool.find(p => p.preferredSlot === slot) || pool[0] || null;
  if (standby && (!item || item.id !== standby.expected || item.preferredSlot !== slot ||
      createHash('sha256').update(JSON.stringify(item)).digest('hex') !== standby.digest)) {
    throw Error('La pieza del turno cambió. Se cancela el respaldo.');
  }
  return item;
}
const comparable = value => String(value || '').normalize('NFC').replace(/\s+/g,' ').trim();
async function verifyRecentFeed(item, standby) {
  if (!comparable(item.caption)) throw Error('La pieza no tiene texto para identificarla.');
  const feed = await graphGet(IG_ID + '/media', { fields:'id,caption,permalink,timestamp',limit:'24' });
  if (!Array.isArray(feed.data)) throw Error('No se pudo comprobar el historial de Instagram.');
  if (feed.data.some(m => comparable(m.caption) === comparable(item.caption) &&
    (!Number.isFinite(Date.parse(m.timestamp)) || Date.now()-Date.parse(m.timestamp) < 48*3600000))) {
    throw Error('Instagram ya muestra esta pieza. Revisa los comprobantes antes de otro envío.');
  }
  if (standby && feed.data.some(m => !Number.isFinite(Date.parse(m.timestamp)) || Date.now()-Date.parse(m.timestamp)<45*60000)) {
    throw Error('Hay otra publicación reciente. Se omite el respaldo.');
  }
}
function validateItem(item) {
  if (!Array.isArray(item.mediaUrls) || !item.mediaUrls.length || !['single','carousel','reel'].includes(item.kind))
    throw Error('La pieza no tiene un formato válido.');
  if (item.kind==='carousel' ? item.mediaUrls.length<2 || item.mediaUrls.length>10 : item.mediaUrls.length!==1)
    throw Error('Cantidad de imágenes inesperada.');
  if (new Set(item.mediaUrls).size!==item.mediaUrls.length) throw Error('Hay imágenes repetidas en el carrusel.');
  if ([...String(item.caption||'')].length>2200) throw Error('El texto de publicación supera el límite.');
  for (const url of [...item.mediaUrls, ...(item.storyUrl?[item.storyUrl]:[])]) {
    if (DRY_RUN && item.generatedInCloud && url.startsWith('file://')) continue;
    if (!url.startsWith('https://github.com/'+GITHUB_REPO+'/releases/download/'+RELEASE_TAG+'/')) throw Error('Archivo ajeno a la biblioteca.');
  }
}
async function readWithBackoff(url, options={}) {
  for(let n=0;n<3;n++){
    try{
      const result=await fetch(url,{...options,signal:AbortSignal.timeout(12000)});
      if(n===2||![408,429,500,502,503,504].includes(result.status))return result;
      await result.body?.cancel();
    }catch{if(n===2)throw Error('Lectura remota sin respuesta.');}
    await sleep(750*2**n);
  }
}


async function graphPost(endpoint, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') body.set(k, String(v));
  }
  body.set('access_token', META_TOKEN);
  const res = await fetch(`${GRAPH_BASE}/${endpoint}`, { method: 'POST', body, signal:AbortSignal.timeout(45000) });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(`Meta Graph POST /${endpoint} error (${res.status}): ${JSON.stringify(data.error || data)}`);
  }
  return data;
}

async function graphGet(endpoint, query = {}) {
  const qs = new URLSearchParams(query);
  const res = await readWithBackoff(GRAPH_BASE + '/' + endpoint + '?' + qs.toString(), {headers:{Authorization:'Bearer '+META_TOKEN},redirect:'error'});
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(`Meta Graph GET /${endpoint} error (${res.status}): ${JSON.stringify(data.error || data)}`);
  }
  return data;
}

async function waitForContainerReady(containerId, maxWaitMs = 150000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const st = await graphGet(containerId, { fields: 'status_code,status' });
    const code = st.status_code;
    if (code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Contenedor ${containerId} falló con estado ${code}: ${st.status || ''}`);
    }
    await sleep(3000);
  }
  throw new Error(`Timeout esperando contenedor ${containerId}`);
}

async function uploadToRelease(localPath, assetName, mimeType) {
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'TintaEnPausaCloud/1.0',
  };
  let relRes = await fetch(
    `https://api.github.com/repos/${GITHUB_REPO}/releases/tags/${encodeURIComponent(RELEASE_TAG)}`,
    { headers },
  );
  if (relRes.status === 404) {
    relRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: RELEASE_TAG,
        name: 'Tinta en Pausa — Media CDN 24/7',
        body: 'Assets HTTPS para publicación automática en @tinta.enpausa.',
      }),
    });
  }
  if (!relRes.ok) throw new Error(`Error accediendo a release ${RELEASE_TAG} (${relRes.status})`);
  const rel = await relRes.json();
  const uploadBase = rel.upload_url.replace(/\{.*$/, '');
  const upRes = await fetch(`${uploadBase}?name=${encodeURIComponent(assetName)}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': mimeType },
    body: fs.readFileSync(localPath),
  });
  if (!upRes.ok) {
    throw new Error(`Error subiendo asset ${assetName} (${upRes.status}): ${await upRes.text()}`);
  }
  const asset = await upRes.json();
  return asset.browser_download_url;
}

function buildEditorialSlideHtml({
  width,
  height,
  theme,
  eyebrow,
  heading,
  body,
  author,
  work,
  slideIndex,
  totalSlides,
  isStory,
}) {
  const isDark = ['nocturna','bosque','azul'].includes(theme);
  const bg = ({papel:'#F4EFE6',bosque:'#153B30',azul:'#192f48',arcilla:'#f5e4d4',nocturna:'#211d20'})[theme];
  const fg = isDark ? '#F5F2EB' : '#161514';
  const muted = isDark ? '#C8BFA8' : '#4A4640';
  const border = isDark ? 'rgba(200,191,168,0.22)' : 'rgba(22,21,20,0.14)';
  const fontSize = isStory ? 68 : heading ? 53 : 63;

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;1,400;1,500&family=EB+Garamond:ital,wght@0,400;0,500;1,400&family=Instrument+Serif:ital@0;1&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px; height: ${height}px; overflow: hidden;
    background: ${bg}; color: ${fg};
    font-family: 'Cormorant Garamond', Georgia, serif;
    position: relative;
  }
  .grain {
    position: absolute; inset: 0; pointer-events: none; opacity: ${isDark ? 0.16 : 0.12};
    background-image: radial-gradient(${isDark ? 'rgba(245,242,235,0.25)' : 'rgba(22,21,20,0.16)'} 0.7px, transparent 0.7px);
    background-size: 6px 6px;
  }
  .frame {
    position: absolute; inset: 48px;
    border: 1px solid ${border};
    padding: 72px 76px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .top {
    display: flex; justify-content: space-between; align-items: center;
    font-family: 'Inter', sans-serif; font-size: 20px;
    letter-spacing: 0.14em; text-transform: uppercase; color: ${muted};
  }
  .center {
    display: flex; flex-direction: column; gap: 30px;
    justify-content: center; flex: 1; padding: 28px 0;
  }
  .heading {
    font-family: 'Instrument Serif', 'Cormorant Garamond', serif;
    font-size: ${Math.round(fontSize * (body ? 1.26 : 1.82))}px; line-height: 1.15; font-weight: 400;
  }
  .body {
    font-family: 'EB Garamond', 'Cormorant Garamond', serif;
    font-size: ${fontSize}px; line-height: 1.22; text-wrap: balance; font-weight: 400;
    white-space: pre-line;
  }
  .body em, .heading em { font-style: italic; color: ${isDark ? '#C8BFA8' : '#3E3830'}; }
  .meta {
    margin-top: 12px; padding-top: 22px; border-top: 1px solid ${border};
    font-family: 'Inter', sans-serif; font-size: 26px;
    letter-spacing: 0.16em; text-transform: uppercase; color: ${muted};
  }
  .meta .work {
    display: block; margin-top: 8px; font-family: 'EB Garamond', serif;
    font-size: 26px; letter-spacing: 0.02em; text-transform: none; font-style: italic;
    opacity: 0.85;
  }
  .bottom {
    display: flex; justify-content: space-between; align-items: center;
    font-family: 'Inter', sans-serif; font-size: 20px;
    letter-spacing: 0.14em; text-transform: uppercase; color: ${muted}; opacity: 0.78;
  }
</style>
</head>
<body>
  <div class="grain"></div>
  <div class="frame">
    <div class="top">
      <span>${escapeHtml(eyebrow || 'TINTA EN PAUSA')}</span>
      <span>${totalSlides > 1 ? `${String(slideIndex).padStart(2, '0')} / ${String(totalSlides).padStart(2, '0')}` : 'ARCHIVO'}</span>
    </div>
    <div class="center">
      ${heading ? `<div class="heading">${formatEditorialItalics(heading)}</div>` : ''}
      ${body ? `<div class="body">${formatEditorialItalics(body)}</div>` : ''}
      ${author ? `<div class="meta">— ${escapeHtml(author)}${work ? `<span class="work">${escapeHtml(work)}</span>` : ''}</div>` : ''}
    </div>
    <div class="bottom">
      <span>@TINTA.ENPAUSA</span>
      <span>${isStory ? 'NUEVO ARCHIVO EN EL FEED' : totalSlides > 1 && slideIndex < totalSlides ? 'DESLIZA →' : 'GUARDA PARA PENSAR DESPACIO'}</span>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Generates an autonomous 6-slide philosophical carousel (4:5) OR 9:16 atmospheric piano Reel
 * right inside GitHub Actions so the account never runs out of content!
 */
// Prompts for the verified corpus. Interpretation is always separate from the quotation.
const editorialFingerprints = [
  "e2982067e4f9e9ea483373d2b12640a503f1a96aa806297cf143ccd0429876e3",
  "67485b0cc695d605eab04abe68be40d538d8e95e35615d5b4d83d1456a366ff2",
  "3f0cba1cfabe768452a94c45dd6c0ccb867491cd401d5a02ec5c276c7d79f7da",
  "c7be23a8ef433383fc2822fde4dc1167f06954aec2f8eee66bab1fa324aa53d4",
  "e08ad98b55a71181d52c4637894ef07b3115d3f5bada829ea0300ab60e15e304",
  "7ef0f930f8b164939f5657f8b318a127b843d6e5febbb8274c929c57ed6a03ae",
  "df41106ea06cd01d5ad8c17c10a6d3c7966983afe331dc42c356a5ba37d8f7f6",
  "3aa7240f43c6ab0cc3364381c73d4384c8e0783d38623926f197b6b53744e7d3",
  "5d8b9db732c2e8e49639642e06174daab61151f6b3149213a34d20ddedd25c37",
  "02f74baa777dd83c1248dce8d4fe3035b5172b8ee447147389713a2c9ec07d18",
  "969c0e69a998c6c6947d3dcabde5d09b8b7597ce0a55c3d607dd087c06d2de85",
  "a519de54e9eb414d3848980214daf727e6da7a45db3c82015385d73065e33573",
  "dec2a5a99bc65d068660c9646f290289ec2c0d70b32f0622bef81da348ce815c",
  "8241384ffa8fac0f4a20ba290ad973efd6ea88383ecf77bde2ca94eb04e033c4",
  "c6dfbfa6b075e69a9bb6edbb830348dedbab3e50e9bcb828407777cc6ed6ee97",
  "4d04ca56f683e3816da228f2d409d66403f6b10b1a327ad68a3345e234d08b57",
  "04fa252627d8f47fb1a006f3e1f15c0052f318d1529b9b7db52fedbcb7f96eb0",
  "30581b26fd7b3b12245a9b0922422b5751fc48ec2c0f0b7edee8dd40532e32b7",
  "77e93cd3f5faa641d9ff2479c1ca812c18bebafbbe6340a4b15d77cd54412e7d",
  "2d3de0959d57d888b579a3a8f791df362481d5f043de55e4daee511294d2d24d",
  "7cd68bd3c987115c9faf4746bc6428e8e4f818e9bca9f82083c9d50f6337b1b8",
  "5a3dcb2fe844eb9fb99a56d20a074e0db4a94f3ebfe30bb7d9997ce2331173a6",
  "e705cc37a033c6ebf5f87e9e6b073ac28c945daf53437b8d65a5911ffbdf4add",
  "13cd9b42d9a622b201ab781a11da3903e66540894ab3f11e0f3db1b0583c5cb3",
  "7c25382c96915bd021a4c4607cd440e7b613827dd821c8db4e46181a26fd3a49",
  "c7fd3306a68ecab540f60e531f42a774691c61cad4e543baf840d241f007b915",
  "1ac81f3e7c71aa43faa25ae1492e7467689a8d9bfbaa305fd208f570b4d383cc",
  "05996b4429491d19b9b406e130c870d514e48be5b1c1ba264a13740fe77f77b4",
  "011aeca1293ea08f6cb2d51a942ece64bc33becca5653e0244b90cfe4292617d",
  "9e9c4295c22964dcacc654a37a743b766366eacdbb76ccfc731063fb4a72acbc",
  "1fb9f0ccd0195f361e4cfe533292ac5e5be4461c788ca51d50320080bc00e4cb",
  "d0f75ebf7bb38693fdbb2bfd669e31ccef61d270c08a8abf3b6e7c5fa679d515",
  "239b6188b2252565dad0e433af7b4e68a2048523ca4841269d9d0303334954b8",
  "befc6254541786b4d7881c9d2194fa3a7cb8244b6116fdafdd7372589471a33b",
  "6d101a3d291cce80eff0ca90d9cf6c0572c39a105ee604ed0ea00c20bbad3ecd",
  "e42035808e4cfc32ce1d03ee672ed89834be516a82217b1b3f6f1794d26fd0cc",
  "d9c387ebc87b2b50571842716504feb9bcd57227456699e9c3783099b4d71ce4",
  "e40360002315b9c463772a8cbbad892a108e7800a1f469bf76e75e3b37964572",
  "c1cb6a515ba09ff839697da148a2d8b9e832ffa278a88f5a8815a97e3a700738",
  "e85b54b52069de5ca7606b56a3b04fe8b83e335a96ce53567b3d2d917a69dc74",
  "9463214db590b360376e37ecf88041b6c78d5a404034a91e2674a55ed6ac6608",
  "23ea16382a13762586c1e80cb13ea1b6321ac6a0464975824faa344e0a754fe8",
  "4969e93cfce38f3d573254fd47b1526820f4efa3b02eeeb6f0dea18e281ddcce",
  "7f1f380964f647f6d05f5b8801c56dfac1a18eabdbccd36622dcd33d8f58f573",
  "383e9093fd5655ac5aaf2c9fc4b4a398056222d8863cb96eace7be299c5a7623"
];
const editorialReadings = [
  ["Un refugio sin distancia", "El verbo «retirarse» suele pedir un lugar. Aquí el lugar cabe dentro de quien lee.", "Entre el ruido de fuera y la primera respuesta puede abrirse un instante de quietud.", "El teléfono vuelve a vibrar. Antes de mirar la pantalla, deja que termine la frase que estabas leyendo.", "¿Dónde encuentras un minuto para ti?"],
  ["¿Dónde empieza el bien?", "«Dentro» aparece dos veces. Al repetir la dirección, la frase nos hace detener el paso.", "Una fuente vuelve a dar agua. La imagen invita a pensar en el bien como una práctica que se renueva.", "Hoy puedes devolver algo prestado o cumplir una promesa pequeña que nadie te ha recordado.", "¿Qué gesto depende hoy de ti?"],
  ["La trampa de los diez mil años", "La cifra exagerada vuelve visible una costumbre discreta. Aplazamos como si el tiempo fuera inagotable.", "Una vida entera puede esconderse en las palabras «la semana que viene».", "Piensa en esa llamada que llevas meses dejando para un día tranquilo. Imagina cómo empezaría.", "¿Qué merece dejar de esperar?"],
  ["¿Se puede guardar un río?", "Aquí el agua son los acontecimientos. Lo que sucede va dando forma al tiempo mientras se aleja.", "La corriente sugiere una paradoja. Apenas nombramos el presente, ya estamos hablando de algo que pasó.", "Recuerda un viaje por el sonido de una estación, la luz en el cristal o el olor del café.", "¿Qué instante sigue corriendo dentro de ti?"],
  ["El plazo de la bondad", "La palabra «mientras» se repite. Cada repetición acerca el consejo a este preciso momento.", "La bondad queda ligada a lo que todavía podemos hacer. Su oportunidad también caduca.", "Hay un lugar libre en la mesa. Puedes acercar la silla antes de que alguien tenga que pedirla.", "¿Qué cabe hacer mientras aún es posible?"],
  ["¿Cuánto dura la felicidad?", "«Instante» y «vida» quedan a los extremos de una misma pregunta. El narrador intenta pesarlos en la misma balanza.", "El recuerdo alarga lo que el reloj apenas pudo contar. También hace más visible la ausencia.", "Una canción de tres minutos puede devolverte una tarde completa, incluso la luz que había en el cuarto.", "¿Qué instante te ha durado años?"],
  ["¿Envejece también la noche?", "La noche empieza siendo maravillosa y acaba fechada por la edad de quien la mira.", "Tal vez lo que cambia con los años sea la facilidad para imaginar que cualquier cosa está a punto de ocurrir.", "Vuelve mentalmente a una calle que recorrías de joven. Pon en ella a la persona que eres ahora.", "¿Qué verías hoy en aquella calle?"],
  ["Ocho años entre desconocidos", "El narrador cuenta los años con precisión. Al contar sus vínculos, apenas encuentra a quién nombrar.", "Se puede conocer cada esquina de una ciudad y seguir esperando a alguien que nos reconozca en ella.", "La misma persona abre la tienda cada mañana. Llevas años saludándola sin saber su nombre.", "¿Cuándo empezó tu ciudad a sentirse como casa?"],
  ["El silencio después del mensaje", "Entre lo que ocurre y lo que sentimos, Epicteto sitúa una opinión. A veces aparece tan rápido que pasa inadvertida.", "Separar el hecho de nuestra lectura deja espacio para más de una explicación. La inquietud sigue mereciendo atención.", "Escribe «todavía no responde». Debajo anota lo que imaginaste al mirar el teléfono. Observa la distancia entre ambas frases.", "¿Qué parte de tu historia sigue abierta?"],
  ["Cuando el día cambia de planes", "La palabra más exigente es «exijas». ¿En qué momento un deseo empieza a parecernos un derecho sobre el futuro?", "Aceptar que un plan cambió puede devolvernos el margen para elegir el paso siguiente.", "El tren se acaba de ir. En el andén quedan una llamada pendiente y veinte minutos que nadie había previsto.", "¿Qué harías con ese tiempo inesperado?"],
  ["El límite de la voluntad", "Epicteto distingue el cuerpo de la voluntad. La distinción plantea una pregunta difícil sobre el margen de elección.", "La enfermedad también puede agotar las fuerzas para decidir. Leer con cuidado implica reconocer esos límites sin culpar a quien sufre.", "A veces la decisión más propia de un día difícil consiste en pedir compañía o aceptar descanso.", "¿Qué ayuda te daría más libertad para elegir?"],
  ["El turno de callar", "Entre guardar silencio y decir lo necesario hay una tarea que la frase deja implícita. Escuchar.", "En una conversación, el espacio que dejamos libre puede cambiar lo que la otra persona se atreve a decir.", "La próxima vez que alguien haga una pausa, espera un momento antes de completar su frase.", "¿Qué oíste cuando dejaste de preparar tu respuesta?"],
  ["¿Quién eres sin testigos?", "«A solas» y «en compañía» forman una pequeña prueba para el carácter que elegimos.", "Conservar una conducta cuesta más cuando desaparece la mirada que solía premiarla.", "Encuentras una cartera en un pasillo vacío. Por un instante, tú eres la única persona que sabe que está ahí.", "¿Qué haces igual aunque nadie lo vea?"],
  ["Cuando el abismo te mira", "La frase empieza contigo mirando. A mitad de camino, el abismo toma tu lugar y tú pasas a ser observado.", "La inversión vuelve inquietante una posibilidad. Aquello a lo que prestamos atención también educa nuestra mirada.", "Después de una hora leyendo discusiones, fíjate en el tono con que contestas el primer mensaje amable.", "¿Qué te está enseñando a mirar lo que miras?"],
  ["¿El amor lo justifica todo?", "La expresión «más allá» incomoda porque aparta por un instante las etiquetas con que solemos juzgar los actos.", "Hay una distancia entre entender el impulso de una persona y aceptar lo que hizo. La frase nos deja dentro de esa tensión.", "Piensa en una decisión tomada por cariño que otra persona vivió como una imposición.", "¿Quién pudo elegir en esa escena?"],
  ["El parecido que da miedo", "La advertencia recae sobre quien combate. El peligro también puede crecer del lado que creemos defender.", "Un método repetido acaba dejando costumbre. La pregunta incómoda es qué aprendemos a hacer mientras luchamos.", "Al responder a una burla, descubres que ya tienes preparada otra más cruel. Todavía puedes borrar la frase.", "¿Qué límite conservarías incluso al ganar?"],
  ["El talento pide permiso", "De pronto aparece «vuestro». La frase gira hacia quienes se sienten con derecho a reconocer el talento ajeno.", "La ironía apunta al poder de un público que puede tardar años en conceder permiso para algo que ya existe.", "Un dibujo espera en un cajón. Su autora lleva tiempo diciendo que enseñará su obra cuando se sienta preparada.", "¿A quién sigues pidiendo permiso?"],
  ["¿De quién es lo que escribes?", "El último verbo, «explotan», cambia la luz del pasaje. Una experiencia se vuelve materia de trabajo.", "Escribir transforma lo vivido. El problema se complica cuando en ese recuerdo también vive alguien más.", "Un cuento nace de una conversación privada. Cambias el nombre y descubres que la voz todavía es reconocible.", "¿Qué guardarías fuera del relato?"],
  ["El bosque era una pregunta", "«Deliberadamente» es la palabra más larga de la frase. También es la que explica el viaje entero.", "El bosque ofrece una distancia desde la cual examinar una rutina que, vista de cerca, parece inevitable.", "Mira la primera hora de tu día como si perteneciera a otra persona. ¿Qué decisiones reconoces en ella?", "¿Qué elegirías hacer mañana al despertar?"],
  ["La compañía de estar a solas", "Thoreau convierte la soledad en alguien con quien pasar la tarde. La frase tiene el tono de una presentación.", "Estar a solas por elección puede hacer audibles pensamientos que en compañía apenas alcanzan a empezar.", "Una mesa junto a la ventana. Un café. El teléfono dentro de la bolsa. Mira qué aparece antes de buscar distracción.", "¿En qué momento disfrutas tu propia compañía?"],
  ["La soledad en una mesa llena", "La frase termina quitando importancia al lugar. Pensar puede abrir un cuarto privado en mitad del gentío.", "Hay un momento del trabajo que cada persona atraviesa por su cuenta, aun cuando muchas manos colaboren.", "En una biblioteca compartida, cada lector se encuentra a solas con una página distinta.", "¿En qué tarea desaparece el ruido del mundo?"],
  ["La soledad de una fiesta", "El cuarto y la multitud intercambian papeles. El lugar más lleno puede ser el que más nos aísle.", "La palabra «más» invita a medir la distancia por la posibilidad de hablar con franqueza.", "En una mesa para doce, alguien pregunta cómo estás. Apenas empiezas a responder cuando cambia el tema.", "¿Con quién puedes terminar la respuesta?"],
  ["¿Cuántas horas cuesta eso?", "Thoreau elige una moneda incómoda para calcular el precio de las cosas. La llama vida.", "Además del tiempo que cuesta conseguir algo, está el que dedicaremos a cuidarlo, guardarlo y repararlo.", "Piensa en tu última compra importante. Al lado del precio escribe las tardes que te pidió después.", "¿Qué volverías a comprar con tus horas?"],
  ["La salida que Kafka cierra", "Cuatro palabras bastan para cerrar la salida más cómoda del relato. Gregorio ya está despierto.", "Una vez descartado el sueño, toca averiguar cómo transcurre una mañana ordinaria dentro de lo imposible.", "Imagina la escena desde el pasillo. Alguien llama a la puerta porque, como todos los días, se hace tarde.", "¿Qué da más miedo, la transformación o la rutina que continúa?"],
  ["La música detrás de la puerta", "Una pregunta interrumpe la certeza de que sabemos qué es Gregorio. Basta con que suene el violín.", "Quienes pueden verlo se apartan de él. Quien parece irreconocible todavía puede conmoverse al escuchar.", "Imagina la misma habitación con los ojos cerrados. Intenta reconocer a cada personaje por lo que escucha.", "¿Qué parte de alguien se nos escapa al mirarlo?"],
  ["Un hambre sin nombre", "«Alimento» nos lleva al cuerpo. «Desconocido» impide que resolvamos el hambre pensando solo en comida.", "La música abre para Gregorio un camino hacia algo que desea antes de poder nombrarlo.", "Hay canciones que dejan una sensación extraña al terminar. Durante unos segundos cuesta volver a la habitación.", "¿Qué te dio una canción que nunca supiste pedir?"],
  ["Borrar la firma del cuadro", "Dos verbos empujan en direcciones opuestas. Revelar la obra y ocultar a quien la hizo.", "La paradoja se vuelve más clara al imaginar cuánto cambia nuestra mirada cuando reconocemos una firma.", "Abre un libro por una página al azar. Lee un párrafo antes de mirar el nombre en la cubierta.", "¿Qué viste antes de saber de quién era?"],
  ["Tu reseña también te retrata", "Wilde reúne la crítica más alta y la más baja en un mismo género inesperado. La autobiografía.", "Al elegir qué señalamos de una obra, dejamos pistas de aquello a lo que somos especialmente sensibles.", "Dos personas salen de la misma película. Una recuerda el final. La otra, una silla vacía junto a la puerta.", "¿Qué detalle de tu libro favorito habla de ti?"],
  ["Dos palabras para juzgar un libro", "«Eso es todo» intenta cerrar una discusión que acaba de abrirse. Falta decidir qué significa escribir bien.", "La provocación desplaza la atención hacia la hechura de una frase, su ritmo y la precisión de cada palabra.", "Toma una página que te guste y cambia un solo verbo. Lee las dos versiones en voz alta.", "¿En qué palabra se sostenía la página?"],
  ["¿Qué cabe en una obra?", "La última palabra abre el horizonte de la primera. Al artista se le atribuye un territorio tan grande como «todo».", "Representar una emoción difícil exige encontrarle una forma. A veces esa forma ocupa apenas un gesto.", "Intenta contar una despedida sin nombrar la tristeza. Empieza por lo que hacen las manos.", "¿Qué gesto contarías primero?"],
  ["Una novela sin veredicto", "«Demostrar» pertenece al vocabulario de la prueba. Su aparición en un prefacio sobre arte resulta deliberadamente extraña.", "Una novela puede dejar que dos voces incompatibles sigan hablando mucho después de la última página.", "Recuerda un personaje con quien estabas en desacuerdo y al que acabaste escuchando con atención.", "¿Qué pregunta te dejó abierta ese personaje?"],
  ["Después de conseguirlo, ¿qué?", "Dolor y aburrimiento parecen enemigos muy distintos. Al ponerlos juntos, la frase dibuja dos extremos.", "Desear algo puede doler. Cuando el deseo se cumple, a veces queda libre el lugar que ocupaba la espera.", "Llega el primer domingo después de terminar un proyecto de meses. Ya nadie te pide nada. Son las diez.", "¿Con qué llenarías esa mañana libre?"],
  ["El vaivén del deseo", "«Ambos» recoge los extremos del pasaje, el dolor y el aburrimiento. Entre ellos, la vida oscila.", "Una oscilación vuelve sobre sus pasos. La imagen invita a reconocer un movimiento que quizá ya hemos vivido.", "Antes de recibir una noticia, miras la pantalla cada minuto. Después de recibirla, vuelves a mirar por costumbre.", "¿En qué momento vuelve a empezar la espera?"],
  ["¿Era un camino o fue azar?", "Un surco es una marca visible. Llamarlo camino añade la idea de que llevaba a alguna parte.", "Al mirar atrás, podemos encontrar un rumbo incluso donde hubo encuentros fortuitos y decisiones tomadas a tientas.", "Piensa en una amistad que empezó porque un día elegiste otra mesa, otra fila o una calle distinta.", "¿Qué casualidad terminó pareciendo un destino?"],
  ["El día que tu sospecha acierta", "La paradoja duele. Quien confirma nuestra desconfianza también se lleva una esperanza que aún conservábamos.", "Una parte de nosotros quería equivocarse. Por eso tener razón puede sentirse como una pérdida.", "Recuerda la última vez que alguien te decepcionó. Intenta nombrar lo que todavía esperabas de esa persona.", "¿Qué habrías preferido descubrir?"],
  ["Todo lo que miramos sin ver", "Los ojos se abren a la luz y acaban cansados. Entre ambos momentos, el verso separa mirar de ver.", "La repetición de una imagen puede volverla casi invisible. A veces conocemos de memoria el camino y olvidamos observarlo.", "Mañana busca un detalle de la puerta por la que pasas cada día. Quizá una grieta, una inicial o una capa vieja de pintura.", "¿Qué había estado ahí todo este tiempo?"],
  ["La copa que nadie reemplaza", "El poema empieza con una idea enorme sobre la pérdida. Para discutirla le basta una copa de cristal.", "Otra copa serviría para beber. La expresión «en ella» retiene algo singular que ninguna sustitución alcanza.", "Piensa en una taza desportillada que sigues usando aunque haya otras seis en la alacena.", "¿De quién te acuerdas al sostenerla?"],
  ["Un camino sobre el agua", "La repetición de «pasar» nos hace avanzar por el verso hasta un lugar donde las huellas se borran.", "Sobre el mar, un camino dura lo que dura el movimiento que lo traza. También ese camino fue real.", "Mira la estela de un barco. Durante unos segundos se ve con claridad por dónde pasó. Luego el agua vuelve a cerrarse.", "¿Qué huella valió la pena aunque se borrara?"],
  ["Entre tantas voces, una", "El poema se detiene para distinguir. Antes de escuchar una voz, hace falta reconocer cuántas veces vuelve su eco.", "La última palabra, «una», ocupa muy poco espacio y concentra toda la atención del verso.", "Piensa en una opinión que has repetido muchas veces. Intenta recordar de quién la escuchaste primero.", "¿Qué dirías con tus propias palabras?"],
  ["La lluvia al otro lado del aula", "El verso deja la acción suspendida. Basta el sonido repetido de la lluvia para devolvernos a una habitación.", "La monotonía tiene ritmo. Al leer despacio, las sílabas parecen marcar la espera detrás de los cristales.", "Cierra los ojos un momento y recuerda el sonido más persistente de tu escuela.", "¿A qué lugar te devuelve ese ruido?"],
  ["La libertad dicha entre amigos", "En mitad de una idea solemne aparece un nombre, Sancho. La frase tiene delante a alguien que escucha.", "La palabra «don» presenta la libertad como algo recibido. También deja abierta la cuestión de cómo cuidarla.", "Imagina que tienes que explicar la libertad a un amigo usando una sola escena de tu vida.", "¿Qué día elegirías contarle?"],
  ["El lugar que prefiero callar", "El narrador podría empezar dando un nombre. En cambio nos confía su decisión de guardárselo.", "«No quiero» vuelve visible a quien cuenta la historia. Desde la primera línea sabemos que elegirá qué decir y qué omitir.", "Empieza una historia tuya con el nombre de una calle. Después vuelve a escribirla ocultándolo.", "¿Qué despierta en ti el nombre que falta?"],
  ["La página que salva un libro", "La expresión «alguna cosa» deja el listón muy bajo y, al mismo tiempo, exige atención al lector.", "Encontrar un acierto en una obra que nos disgusta requiere suspender por un instante el juicio sobre el conjunto.", "Vuelve a un libro que abandonaste. Busca una imagen, una pregunta o una frase que merezca quedarse.", "¿Qué rescatarías de un libro que no recomendarías?"],
  ["Cuando cambia la idea que tienes de ti", "«Hasta este momento» dibuja una frontera. Elizabeth vuelve a mirar su propio juicio al releer una carta.", "Descubrir que interpretamos mal a alguien también puede desordenar la imagen que teníamos de nuestra lucidez.", "Piensa en una primera impresión que tuviste que corregir. Recuerda el detalle que al principio dejaste de lado.", "¿Qué aprendiste de ti al cambiar de opinión?"],
  ["¿Cuánto azar cabe en un matrimonio?", "La palabra «enteramente» lleva la idea al extremo. Es Charlotte quien habla en la novela. Conviene escuchar la voz del personaje.", "La frase obliga a pensar cuánto puede saberse de una vida compartida antes de empezar a vivirla.", "Dos personas hacen planes para los siguientes diez años. Ninguna sabe todavía cómo será un martes cualquiera en la misma casa.", "¿Qué solo se conoce con el tiempo?"]
];
function chooseReading(quotes,history,queue){
  const rows=history.filter(x=>x.externalMediaId).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  const used=q=>rows.filter(p=>p.quoteId==='codex:'+q.id||p.author===q.author&&p.caption?.includes(q.text));
  const available=quotes.filter(q=>!queue.some(p=>p.status==='pending'&&(p.quoteId==='codex:'+q.id||p.author===q.author&&p.caption?.includes(q.text))));
  if(!available.length)throw Error('Todas las citas están reservadas.');
  const score=q=>[used(q).length,Number(q.author===rows[0]?.author),rows.slice(0,7).filter(r=>r.author===q.author).length,Date.parse(used(q)[0]?.publishedAt)||0,q.id];
  return available.sort((a,b)=>{
    const left=score(a),right=score(b);
    for(let i=0;i<left.length;i++)if(left[i]!==right[i])return left[i]-right[i];
    return 0;
  })[0];
}
function readingPlan(quote){
  const row=editorialReadings[quote.id-1];
  const signature=createHash('sha256').update(JSON.stringify([quote.text,quote.author,quote.work,quote.ref])).digest('hex');
  if(editorialFingerprints[quote.id-1]!==signature)throw Error('La lectura corresponde a otra edición de la cita.');
  if(!row||row.length!==5||row.some(text=>!text.trim())||new Set(row).size!==row.length) {
    throw Error('La cita necesita una lectura editorial completa.');
  }
  const [title, detail, interpretation, scene, question]=row;
  return {title,detail,interpretation,scene,question};
}

async function settleEditorialPage(page) {
  const fits=await page.evaluate(async () => {
    await document.fonts.ready;
    const box=document.querySelector('.frame');
    const head=document.querySelector('.top');
    const center=document.querySelector('.center');
    const foot=document.querySelector('.bottom');
    if(!box||!head||!center||!foot)return false;
    for(const size of [1,.95,.90,.85,.80,.75]) {
      center.querySelectorAll('.heading,.body').forEach(node=>{
        node.dataset.baseSize ||= getComputedStyle(node).fontSize;
        node.style.fontSize=parseFloat(node.dataset.baseSize)*size+'px';
      });
      const frame=box.getBoundingClientRect();
      const top=head.getBoundingClientRect().bottom;
      const bottom=foot.getBoundingClientRect().top;
      const parts=[...center.children];
      if(parts.every(part=>{
        const r=part.getBoundingClientRect();
        return r.top>=top+12&&r.bottom<=bottom-12&&r.left>=frame.left&&r.right<=frame.right
          &&part.scrollWidth<=part.clientWidth+2;
      }))return true;
    }
    return false;
  });
  if(!fits)throw Error('El contenido rebasa el espacio de lectura. Se descartó esta exportación.');
}

async function generateAutonomousCloudPost(slot, history, queue) {
  const quotes = readJsonSafe(QUOTES_FILE, []);

  if (!Array.isArray(quotes) || !quotes.length || quotes.some((entry) =>
    !Number.isSafeInteger(entry?.id) ||
    !['text', 'author', 'work', 'original', 'ref', 'translation', 'source'].every(
      (field) => typeof entry[field] === 'string' && entry[field].trim(),
    ) ||
    !entry.source.startsWith('https://www.gutenberg.org/'))) {
    throw new Error('Falta un corpus cotejado válido en data/codex-corpus.json.');
  }

  const quote = chooseReading(quotes,history,queue);
  const rotation = history.filter(h=>h.generatedInCloud&&h.externalMediaId).length;
  const reading = readingPlan(quote);
  const quoteWork = `${quote.work} · ${quote.ref}`;
  const sourceLine = `Fuente · ${quote.author}, ${quoteWork} · ${quote.translation} · ${quote.source}`;

  const tmpDir = path.join(ROOT, '.tmp_cloud_gen');
  fs.mkdirSync(tmpDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const stamp = Date.now().toString(36);
  const makeReel = slot === 'night';
  const theme = ['papel','bosque','arcilla','azul'][rotation%4];
  const localMediaFiles = [];
  let localStoryFile = null;

  try {
    if (makeReel) {
      // 9:16 Atmospheric Reel with FFmpeg Ken Burns + soft harmonic piano pad
      const framePng = path.join(tmpDir, `reel_frame_${stamp}.png`);
      const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
      await page.setContent(
        buildEditorialSlideHtml({
          width: 1080,
          height: 1920,
          theme: 'nocturna',
          eyebrow: 'PAUSA NOCTURNA · '+quote.author,
          heading: '',
          body: `«${quote.text}»`,
          author: quote.author,
          work: quoteWork,
          slideIndex: 1,
          totalSlides: 1,
          isStory: false,
        }),
        { waitUntil: 'networkidle' },
      );
      await settleEditorialPage(page);
      await page.screenshot({ path: framePng, type: 'png' });
      await page.close();

      // Synthesize 9s gentle felt-piano ambient pad + slow Ken Burns zoom with FFmpeg
      const mp4Path = path.join(tmpDir, `reel_${stamp}.mp4`);
      const ffmpegBin = ffmpegStatic || 'ffmpeg';
      await execFileAsync(ffmpegBin, [
        '-y',
        '-i', framePng,
        '-f', 'lavfi',
        '-t', '9',
        '-i', "aevalsrc='0.12*sin(2*PI*220*t)*exp(-0.18*mod(t,3))+0.09*sin(2*PI*261.63*t)*exp(-0.22*mod(t,3))+0.07*sin(2*PI*329.63*t)*exp(-0.15*mod(t,4.5))':s=44100:c=stereo",
        '-filter_complex',
        "[0:v]scale=1166:2074,zoompan=z='min(zoom+0.0007,1.07)':d=270:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30,format=yuv420p[v];[1:a]lowpass=f=1100,afade=t=in:st=0:d=1.5,afade=t=out:st=7.2:d=1.8[a]",
        '-map', '[v]',
        '-map', '[a]',
        '-t', '9',
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '20',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        mp4Path,
      ]);
      localMediaFiles.push({ path: mp4Path, mime: 'video/mp4', name: `auto_reel_${stamp}.mp4` });
    } else {
      // 6-Slide Deep Philosophical Carousel (4:5 — 1080x1350 JPEG)
      const slides = [
        {eyebrow:'A PIE DE PÁGINA',heading:reading.title,body:'',author:quote.author,work:quoteWork},
        {eyebrow:'EL PASAJE',body:'«'+quote.text+'»',author:quote.author,work:quoteWork},
        {eyebrow:'DENTRO DEL PASAJE',body:reading.detail},
        {eyebrow:'UNA LECTURA POSIBLE',body:reading.interpretation},
        {eyebrow:'UNA ESCENA PARA PENSARLO',body:reading.scene},
        {eyebrow:'AL MARGEN',body:reading.question,author:quote.author,work:quoteWork},
      ];

      const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
      for (let i = 0; i < slides.length; i++) {
        const s = slides[i];
        await page.setContent(
          buildEditorialSlideHtml({
            width: 1080,
            height: 1350,
            theme: i===1||i===4 ? (['bosque','azul'].includes(theme)?'papel':'nocturna') : theme,
            eyebrow: s.eyebrow,
            heading: s.heading,
            body: s.body,
            author: s.author,
            work: s.work,
            slideIndex: i + 1,
            totalSlides: slides.length,
            isStory: false,
          }),
          { waitUntil: 'networkidle' },
        );
        await settleEditorialPage(page);
        const outJpg = path.join(tmpDir, `auto_s${i + 1}_${stamp}.jpg`);
        await page.screenshot({ path: outJpg, type: 'jpeg', quality: 92 });
        localMediaFiles.push({ path: outJpg, mime: 'image/jpeg', name: `auto_${stamp}_s${i + 1}.jpg` });
      }
      await page.close();
    }

    // Automatic Companion Story 9:16
    const storyPage = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
    await storyPage.setContent(
      buildEditorialSlideHtml({
        width: 1080,
        height: 1920,
        theme: 'nocturna',
        eyebrow: 'NUEVO ARCHIVO EN EL FEED',
        heading: quote.author,
        body: '«'+quote.text+'»',
        author: quote.work,
        work: 'Toca para leer el archivo completo',
        slideIndex: 1,
        totalSlides: 1,
        isStory: true,
      }),
      { waitUntil: 'networkidle' },
    );
    await settleEditorialPage(storyPage);
    localStoryFile = path.join(tmpDir, `auto_story_${stamp}.jpg`);
    await storyPage.screenshot({ path: localStoryFile, type: 'jpeg', quality: 90 });
    await storyPage.close();
  } finally {
    await browser.close();
  }

  const mediaUrls = [];
  let storyUrl = null;

  if (!DRY_RUN) {
    for (const f of localMediaFiles) {
      mediaUrls.push(await uploadToRelease(f.path, f.name, f.mime));
    }
    if (localStoryFile) {
      storyUrl = await uploadToRelease(localStoryFile, `auto_${stamp}_story.jpg`, 'image/jpeg');
    }
  } else {
    for (const f of localMediaFiles) {
      const sz = fs.statSync(f.path).size;
      console.log(`[DRY_RUN][GEN] Archivo válido generado: ${f.name} (${Math.round(sz / 1024)} KB)`);
      mediaUrls.push(`file://${f.path}`);
    }
    if (localStoryFile) {
      console.log(`[DRY_RUN][GEN] Historia 9:16 generada: ${Math.round(fs.statSync(localStoryFile).size / 1024)} KB`);
      storyUrl = `file://${localStoryFile}`;
    }
  }

  const caption = [reading.title,'«'+quote.text+'»',quote.author+' · '+quoteWork,reading.interpretation,reading.question,sourceLine,'#literatura #lecturas #tintaenpausa'].join('\n\n');
  return {
    id: `auto-${stamp}`,
    quoteId: `codex:${quote.id}`,
    title: quote.author+' · '+reading.title,
    author: quote.author,
    pillar: makeReel ? 'pausa_nocturna' : 'a_pie_de_pagina',
    kind: makeReel ? 'reel' : 'carousel',
    preferredSlot: slot,
    caption,
    mediaUrls,
    storyUrl,
    status: 'pending',
    addedAt: new Date().toISOString(),
    generatedInCloud: true,
  };
}

async function publishLiveToInstagram(item, checkpoint) {
  let publishedMediaId = '';

  if (item.kind === 'reel') {
    const c = await graphPost(`${IG_ID}/media`, {
      media_type: 'REELS',
      video_url: item.mediaUrls[0],
      caption: item.caption,
      share_to_feed: 'true',
    });
    await waitForContainerReady(c.id, 180000);
    const pub = await graphPost(`${IG_ID}/media_publish`, { creation_id: c.id });
    publishedMediaId = pub.id;
  } else if (item.kind === 'carousel' && item.mediaUrls.length >= 2) {
    const childIds = [];
    for (const url of item.mediaUrls) {
      const child = await graphPost(`${IG_ID}/media`, {
        image_url: url,
        is_carousel_item: 'true',
      });
      await waitForContainerReady(child.id, 90000);
      childIds.push(child.id);
    }
    const parent = await graphPost(`${IG_ID}/media`, {
      media_type: 'CAROUSEL',
      children: childIds.join(','),
      caption: item.caption,
    });
    await waitForContainerReady(parent.id, 90000);
    const pub = await graphPost(`${IG_ID}/media_publish`, { creation_id: parent.id });
    publishedMediaId = pub.id;
  } else {
    const c = await graphPost(`${IG_ID}/media`, {
      image_url: item.mediaUrls[0],
      caption: item.caption,
    });
    await waitForContainerReady(c.id, 90000);
    const pub = await graphPost(`${IG_ID}/media_publish`, { creation_id: c.id });
    publishedMediaId = pub.id;
  }

  checkpoint(publishedMediaId);
  let permalink = null;
  try {
    const info = await graphGet(publishedMediaId, { fields: 'permalink' });
    permalink = info.permalink || null;
  } catch {
    // Non-fatal
  }

  if(permalink)checkpoint(publishedMediaId,permalink);
  let storyMediaId = null;
  if (item.storyUrl) {
    try {
      const sc = await graphPost(`${IG_ID}/media`, {
        media_type: 'STORIES',
        image_url: item.storyUrl,
      });
      await waitForContainerReady(sc.id, 90000);
      const sp = await graphPost(`${IG_ID}/media_publish`, { creation_id: sc.id });
      storyMediaId = sp.id;
    } catch (err) {
      console.warn('[WARN] Historia compañera no publicada (feed sí se publicó):', err.message);
    }
  }

  return { publishedMediaId, permalink, storyMediaId };
}

async function main() {
  const automaticCron = process.env.GITHUB_EVENT_NAME === 'schedule';
  const recoveryDate = process.env.TINTA_RECOVERY_DATE || '';
  const rawId = process.env.REQUESTED_POST_ID?.trim() || '';
  const standby = standbyRequest(rawId, process.env.GITHUB_EVENT_NAME, SLOT_OVERRIDE, Date.now());
  const automatic = automaticCron || Boolean(recoveryDate) || !!standby;
  const trigger = automaticCron ? readJsonSafe(process.env.GITHUB_EVENT_PATH || '', {}) : {};
  if (automaticCron && !Object.hasOwn(SCHEDULE_SLOTS,trigger.schedule)) throw Error('Horario de origen desconocido.');
  const slot = SCHEDULE_SLOTS[trigger.schedule] || detectMexicoSlot();
  const slotDate = automaticSlotDate(new Date(), slot, automaticCron);
  if (recoveryDate && recoveryDate !== slotDate) {
    console.log('[RECUPERACION] Fecha fuera de la recuperación nocturna autorizada.');
    return;
  }
  console.log(`[Tinta en Pausa 24/7] Inicio | slot=${slot} | dry_run=${DRY_RUN} | force_generate=${FORCE_GENERATE}`);

  if (!META_TOKEN || !IG_ID) {
    throw new Error('Faltan secrets META_ACCESS_TOKEN o INSTAGRAM_BUSINESS_ACCOUNT_ID en GitHub Actions.');
  }

  // Always verify Meta token health first
  const acct = await graphGet(IG_ID, { fields: 'id,username,media_count' });
  if (acct.username !== 'tinta.enpausa' || String(acct.id)!==IG_ID) throw Error('Cuenta de destino inesperada.');
  console.log(`[Meta API OK] Cuenta conectada: @${acct.username} (posts actuales: ${acct.media_count})`);

  const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
  const history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const requestedId = standby ? '' : rawId;
  if (requestedId && (automatic || FORCE_GENERATE)) {
    throw new Error('La publicación inmediata requiere un ID y una ejecución manual específica.');
  }
  if (!requestedId && automatic && alreadyPublishedSlot(history, slot, slotDate)) {
    console.log(`[TURNO YA ATENDIDO] ${slotDate} · ${slot}`);
    return;
  }

  const publishedIds = new Set(history.filter((x) => x.externalMediaId).map((x) => x.id));
  let selectedItem = null;
  if (requestedId) {
    selectedItem = queue.find((x) => x.id === requestedId);
    if (publishedIds.has(requestedId) || selectedItem?.externalMediaId || selectedItem?.status === 'published') {
      console.log(`[YA PUBLICADO] ${requestedId}`);
      return;
    }
    if (!selectedItem || selectedItem.status !== 'pending') {
      throw new Error(`La pieza solicitada no está disponible: ${requestedId}`);
    }
  } else if (!FORCE_GENERATE) {
    selectedItem = selectPending(queue, history, slot, standby);
  }

  const fromQueue = Boolean(selectedItem);
  if (!selectedItem) {
    console.log('[Modo Infinito 24/7] Generando pieza nueva automáticamente en el runner...');
    selectedItem = await generateAutonomousCloudPost(slot, history, queue);
  } else {
    console.log(`[Cola 24/7] Seleccionada pieza pendiente: ${selectedItem.id} | ${selectedItem.title} (${selectedItem.kind})`);
  }

  validateItem(selectedItem);
  if (fromQueue && !DRY_RUN) {
    await verifyRecentFeed(selectedItem, standby);
    const urls=[...selectedItem.mediaUrls, ...(selectedItem.storyUrl?[selectedItem.storyUrl]:[])];
    const files=await Promise.all(urls.map(url=>readWithBackoff(url,{method:'HEAD',redirect:'follow'})));
    if(files.some(result=>!result.ok || result.headers.get('Content-Length')==='0')) {
      throw Error('Falta un archivo de la pieza. Se conserva en la cola.');
    }
  }
  if (DRY_RUN) {
    // Verify all remote HTTPS Release URLs return 200 OK
    for (const u of selectedItem.mediaUrls) {
      if (u.startsWith('https://')) {
        const head = await readWithBackoff(u, { method: 'HEAD', redirect: 'follow' });
        console.log(`[DRY_RUN] Verificación URL (${head.status}): ${u.split('/').pop()}`);
        if (!head.ok) throw new Error(`Asset inaccesible (${head.status}): ${u}`);
      }
    }
    if (selectedItem.storyUrl && selectedItem.storyUrl.startsWith('https://')) {
      const headS = await readWithBackoff(selectedItem.storyUrl, { method: 'HEAD', redirect: 'follow' });
      console.log(`[DRY_RUN] Verificación Story 9:16 (${headS.status}): ${selectedItem.storyUrl.split('/').pop()}`);
      if (!headS.ok) throw new Error(`Story inaccesible (${headS.status}): ${selectedItem.storyUrl}`);
    }
    console.log(`[DRY_RUN EXITOSO] Listo para publicar automáticamente en @${acct.username}: "${selectedItem.title}"`);
    return;
  }

  const entry = {
    id: selectedItem.id, quoteId: selectedItem.quoteId || null,
    title: selectedItem.title, author: selectedItem.author, kind: selectedItem.kind,
    slot: requestedId ? 'immediate' : slot, slotDate,
    generatedInCloud: Boolean(selectedItem.generatedInCloud),
    trigger: standby ? 'standby' : automaticCron ? 'schedule' : 'manual',
    runId: process.env.GITHUB_RUN_ID || null,
    externalMediaId: null, storyMediaId:null, permalink:null, publishedAt:null,
  };
  // Commit the receipt locally immediately after Meta accepts the feed, before
  // resolving the link or publishing the companion story. The workflow persists
  // these files in its always() step. A post request is never retried blindly.
  const checkpoint = (mediaId, link=null, storyId=null) => {
    if (!mediaId) throw Error('La plataforma no devolvió un comprobante.');
    if (!entry.externalMediaId) {
      entry.publishedAt = new Date().toISOString();
      history.push(entry);
    }
    entry.externalMediaId = String(mediaId);
    entry.permalink = link || entry.permalink;
    entry.storyMediaId = storyId || entry.storyMediaId;
    writeJson(HISTORY_FILE, history);
    if (fromQueue) {
      Object.assign(selectedItem, {
        status:'published',publishedAt:entry.publishedAt,externalMediaId:entry.externalMediaId,
        permalink:entry.permalink,storyMediaId:entry.storyMediaId,
      });
      writeJson(QUEUE_FILE, queue);
    }
  };
  if (standby) standbyRequest(rawId, process.env.GITHUB_EVENT_NAME, slot, Date.now());
  const res = await publishLiveToInstagram(selectedItem, checkpoint);
  checkpoint(res.publishedMediaId,res.permalink,res.storyMediaId);
  console.log('[PUBLICADO LIVE]',entry.trigger,entry.slotDate,entry.slot,entry.externalMediaId,entry.permalink || 'sin enlace');
}


main().catch((err) => {
  console.error('[ERROR AUTOPILOTO 24/7]', err);
  process.exit(1);
});
