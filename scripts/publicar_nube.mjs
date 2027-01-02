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
  return history.some((entry) => (entry.externalMediaId || entry.status==='confirming') && entry.slot === slot &&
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

// A standby ticket represents one scheduled slot. V3/V4 can wake the runner early.
// The original cron and the standby share the workflow's concurrency group.
const itemDigest = item => createHash('sha256').update(JSON.stringify(item)).digest('hex');
function manualRequest(rawId) {
  if(!rawId || /^[\w-]{1,160}$/.test(rawId))return {id:rawId};
  const m=/^ahora-v1:([\w-]{1,160}):([a-f0-9]{64})$/.exec(rawId);
  if(!m)throw Error('Solicitud manual incorrecta.');
  return {id:m[1],digest:m[2]};
}
function slotStart(date, slot) {
  return Date.parse(date + 'T00:00:00-06:00') + SLOT_MINUTE[slot] * 60000;
}
function standbyRequest(id, event, slot, now) {
  if (!id.startsWith('turno-v')) return null;
  const match = /^turno-v[1-4]:(\d{4}-\d{2}-\d{2}):(morning|midday|night):([\w-]{1,160}):([a-f0-9]{64})$/.exec(id);
  if (!match || event !== 'workflow_dispatch' || match[2] !== slot || FORCE_GENERATE) throw Error('Respaldo inválido.');
  const [, date, , expected, digest] = match;
  const early=/^turno-v[34]:/.test(id);
  const age = now - slotStart(date, slot);
  if (date !== mexicoClock(new Date(now))[0] || !Number.isFinite(age) || age < (early?-7:15)*60000 || age > 110 * 60000) {
    throw Error('El respaldo está fuera de la ventana del turno.');
  }
  const generate=/^turno-v[24]:/.test(id);
  if(generate&&(expected!=='atlas'||digest!==itemDigest(['atlas',date,slot])))throw Error('Reserva automática inválida.');
  return { date, expected, digest, generate, early, due:slotStart(date,slot) };
}
function selectPending(queue, history, slot, standby) {
  const published = new Set(history.filter(h => h.externalMediaId || h.status==='confirming').map(h => h.id));
  const pool = queue.filter(p => p.status === 'pending' && !p.externalMediaId && !p.immediateOnly && !published.has(p.id));
  const item = pool.find(p => p.preferredSlot === slot) || pool[0] || null;
  if (standby && (standby.generate ? !!item :
      !item || item.id !== standby.expected || itemDigest(item)!==standby.digest)) {
    throw Error('La pieza del turno cambió. Se cancela el respaldo.');
  }
  if(item&&queue.filter(q=>q.id===item.id).length!==1)throw Error('Identificador repetido en la cola.');
  return item;
}
const comparable = value => String(value || '').normalize('NFC').replace(/\s+/g,' ').trim();
async function verifyRecentFeed(item, standby) {
  if (!comparable(item.caption)) throw Error('La pieza no tiene texto para identificarla.');
  const feed = await readFeed();
  if (feed.some(m => comparable(m.caption) === comparable(item.caption) &&
    (!Number.isFinite(Date.parse(m.timestamp)) || Date.now()-Date.parse(m.timestamp) < 48*3600000))) {
    throw Error('Instagram ya muestra esta pieza. Revisa los comprobantes antes de otro envío.');
  }
  if (standby && feed.some(m => !Number.isFinite(Date.parse(m.timestamp)) || Date.parse(m.timestamp)>=standby.due || Date.now()-Date.parse(m.timestamp)<45*60000)) {
    throw Error('Hay otra publicación reciente. Se omite el respaldo.');
  }
  return feed;
}
function validateItem(item) {
  if (!Array.isArray(item.mediaUrls) || !item.mediaUrls.length || !['single','carousel','reel'].includes(item.kind))
    throw Error('La pieza no tiene un formato válido.');
  if (item.kind==='carousel' ? item.mediaUrls.length<2 || item.mediaUrls.length>10 : item.mediaUrls.length!==1)
    throw Error('Cantidad de imágenes inesperada.');
  if (new Set(item.mediaUrls).size!==item.mediaUrls.length) throw Error('Hay imágenes repetidas en el carrusel.');
  if (!comparable(item.caption)||typeof item.caption!=='string')throw Error('Falta el texto de la publicación.');
  if (item.storyUrl&&item.mediaUrls.includes(item.storyUrl))throw Error('Se usó una página como historia.');
  if ([...String(item.caption||'')].length>2200) throw Error('El texto de publicación supera el límite.');
  for (const url of [...item.mediaUrls, ...(item.storyUrl?[item.storyUrl]:[])]) {
    if (DRY_RUN && item.generatedInCloud && url.startsWith('file://')) continue;
    const prefix='https://github.com/'+GITHUB_REPO+'/releases/download/'+RELEASE_TAG+'/';
    const expected=url!==item.storyUrl&&item.kind==='reel'?/^[\w.-]{1,180}\.mp4$/i:/^[\w.-]{1,180}\.(?:jpe?g|png)$/i;
    if (!url.startsWith(prefix)||!expected.test(url.slice(prefix.length))) throw Error('Archivo ajeno a la biblioteca.');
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
  const res = await fetch(`${GRAPH_BASE}/${endpoint}`, { method: 'POST', body, redirect:'error', signal:AbortSignal.timeout(45000) });
  const data = await res.json();
  if (!res.ok || data.error) {
    const failure=Error('Instagram rechazó la solicitud (HTTP '+res.status+').');
    failure.rejected=!!data.error&&[400,401,403,404,422].includes(res.status)&&!data.error.is_transient;
    throw failure;
  }
  if(endpoint.endsWith('/media')&&!data.id)throw Error('Instagram no devolvió un contenedor válido.');
  return data;
}

async function graphGet(endpoint, query = {}) {
  const qs = new URLSearchParams(query);
  const res = await readWithBackoff(GRAPH_BASE + '/' + endpoint + '?' + qs.toString(), {headers:{Authorization:'Bearer '+META_TOKEN},redirect:'error'});
  const data = await res.json();
  if (!res.ok || data.error) {
    throw Error('No se pudo consultar Instagram (HTTP '+res.status+').');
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
      throw Error('Instagram no pudo preparar el archivo ('+code+').');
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
  let relRes = await readWithBackoff(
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
  if(!uploadBase.startsWith('https://uploads.github.com/repos/'+GITHUB_REPO+'/releases/'))throw Error('Destino de subida desconocido.');
  const upRes = await fetch(`${uploadBase}?name=${encodeURIComponent(assetName)}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': mimeType },
    body: fs.readFileSync(localPath),
    signal:AbortSignal.timeout(45000),redirect:'error',
  });
  if (!upRes.ok) {
    throw Error('No se pudo guardar una imagen (HTTP '+upRes.status+').');
  }
  const asset = await upRes.json();
  return asset.browser_download_url;
}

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
// BEGIN shared editorial policy
// Segunda lectura escrita para cada pasaje. La cita y la referencia provienen siempre del corpus.
const contrapuntos={
1:['Atención','El regreso del refugio','Retirarse es un verbo de ida. El pasaje guarda silencio sobre la vuelta.','La prueba del descanso interior quizá llegue al volver a escuchar a quien nos había irritado.','Cierras la puerta unos minutos durante una discusión. Al abrirla, decides hacer una pregunta antes de defenderte.','¿Qué cambia en tu voz cuando regresas?'],
2:['Carácter','¿De dónde sale la generosidad?','La fuente está dentro de alguien. El agua puede llegar mucho más lejos.','Buscar el bien en uno mismo plantea una dificultad. Quien recibe nuestros actos quizá sea quien mejor conoce su valor.','Preparas una sorpresa para un amigo agotado. Al llamarlo descubres que lo que más desea es una tarde libre.','¿Cómo puedes saber qué necesita el otro?'],
3:['Tiempo','Diez mil años en una agenda','El consejo empieza por cómo obramos. Basta mirar una agenda para saber cuánto tiempo creemos tener.','Cada compromiso promete unas horas de nuestra vida futura. A veces las prometemos dos veces.','Dos personas esperan verte el viernes. Al decir que sí a la segunda, olvidaste la primera promesa.','¿A qué le estás dando tiempo de verdad?'],
4:['Tiempo','El río cambia de nombre','La frase construye el río con sucesos. Si faltara uno, la corriente ya sería otra.','Cuando contamos una vida por fechas elegimos las orillas. Al contarla por encuentros se mueve el cauce.','Puedes fechar una mudanza por el contrato o por la primera noche en que dormiste en paz.','¿Con qué suceso empieza para ti este año?'],
5:['Carácter','Lo bueno que sí cabe hoy','«En tu poder» introduce un límite en mitad del consejo. Cada día cambia lo que está a nuestro alcance.','Exigir el mismo gesto a todo el mundo borraría las diferencias que el propio pasaje admite.','Una vecina lleva la cena. Otra persona deja una nota junto al plato. Las dos conocían el peso de esa tarde.','¿Qué gesto diminuto supiste recibir?'],
6:['Memoria','El tamaño de la gratitud','La exclamación celebra el instante. La pregunta que sigue parece pedir permiso para celebrarlo.','Agradecer algo breve puede resultar difícil cuando habíamos imaginado para ello una vida entera.','La última foto de un viaje salió movida. Alguien la guarda por la risa que todavía recuerda al verla.','¿Qué agradeces aunque haya terminado?'],
7:['Mirada','La edad de la luz','El narrador escribe «somos». Durante unas palabras hace al lector tan joven como él.','Esa invitación tiene un precio. Para entrar en su noche aceptamos una idea de la juventud que quizá nunca fue nuestra.','En la sobremesa alguien asegura que aquellos fueron los mejores años. Dos caras se iluminan y una baja la mirada.','¿Qué edad te gustaría describir a tu manera?'],
8:['Vínculos','¿Quién conoce al paseante?','La ciudad tiene nombre propio. Las personas que la habitan se pierden en la palabra «nadie».','Reconocer a un desconocido y ser reconocido por él son dos experiencias muy distintas.','Un día cambias de autobús. Cuando vuelves a tu línea, el conductor te pregunta si has estado de viaje.','¿Quién se daría cuenta de tu ausencia?'],
9:['Juicio','Una palabra en el margen','El giro «se forman» sugiere que una opinión tiene una historia, aunque llegue a parecer instantánea.','Podemos heredar la forma de juzgar una escena mucho antes de vivirla.','Al leer una corrección en tinta roja, recuerdas por un segundo el pupitre donde aprendiste a temerla.','¿De quién aprendiste a leer ese gesto?'],
10:['Azar','El gusto de los demás','«A tu gusto» coloca una sola preferencia frente a todo lo que puede ocurrir. ¿Cuántas otras faltan?','Un plan compartido puede salir mal para quien lo propuso y muy bien para alguien que calló.','La lluvia cancela el paseo familiar. Al quedarse en casa, tu abuelo saca por fin el álbum que quería mostrarte.','¿Qué se abrió para otra persona?'],
11:['Libertad','Decidir en compañía','«Estorba» se repite en las dos mitades. El cuerpo y la voluntad comparten al menos ese verbo.','La capacidad de elegir también depende del espacio que dejan los demás. Acompañar requiere saber preguntar.','Junto a una cama, alguien aparta la silla y espera a que su amiga diga si quiere hablar o dormir.','¿Cómo dejas sitio a la decisión ajena?'],
12:['Vínculos','El precio de una palabra breve','El consejo permite hablar cuando algo es necesario. Queda pendiente saber quién decide esa necesidad.','El silencio tiene efectos distintos según quién tenga la palabra. A veces una frase breve protege a quien quedó solo.','En una reunión se atribuye una idea a la persona equivocada. Bastan dos segundos para nombrar a su autora.','¿Cuándo hizo falta que hablaras?'],
13:['Carácter','La conducta de mañana','«Empieza» sitúa la decisión antes de la escena que la pondrá a prueba.','Elegir una conducta cuando estamos tranquilos puede ofrecernos una salida en mitad de la presión del grupo.','Antes de la cena decides qué dirás si alguien vuelve a contar aquel secreto como si fuera un chiste.','¿Qué respuesta te gustaría tener preparada?'],
14:['Mirada','Un minuto más ante el abismo','El peligro tiene una medida de tiempo. Nietzsche escribe «largo tiempo» y deja el reloj en nuestras manos.','La curiosidad suele avisar que empieza. Cuesta más reconocer el momento en que ha dejado de servirnos.','Buscabas entender una noticia. Media hora después, sigues leyendo comentarios idénticos.','¿Qué señal te invita a apartar la vista?'],
15:['Vínculos','La deuda de un regalo','«Por amor» intenta decir de dónde sale una acción. Queda por escuchar a quien la recibe.','Un regalo puede expresar cariño y al mismo tiempo llevar escondida una expectativa de obediencia.','Te ofrecen pagar un viaje con una condición que nadie menciona hasta que llegan los boletos.','¿Qué libertad deja tu forma de dar?'],
16:['Carácter','El enemigo en el diccionario','La palabra «monstruos» ya ha convertido al adversario en algo distinto de una persona.','El contagio puede empezar en el lenguaje. Hay nombres que vuelven demasiado fácil justificar un daño.','En el chat de amigos, un apodo ocupa el lugar de un nombre. Con cada repetición se vuelve más fácil insultar.','¿Qué nombre devolverías a la conversación?'],
17:['Libertad','¿Quién firma el permiso?','La frase repite «poseerlo». El talento sigue en las mismas manos antes y después del permiso.','La aprobación puede abrir una puerta real. Confundir esa llave con la capacidad de crear le entrega demasiado poder al jurado.','Un concurso rechaza tu cuento. Esa noche una lectora te pregunta qué le pasó después al personaje.','¿Qué prueba de tu talento quedó fuera del acta?'],
18:['Escritura','Cuando la vida toma apuntes','El poeta aparece a la vez como quien vive y quien saca provecho de lo vivido.','Convertir una tarde en material para un poema puede cambiar la manera de estar presente en ella.','Una amiga te cuenta una pena. Encuentras una frase preciosa y por un instante pierdes el hilo de lo que dice.','¿Cuándo conviene cerrar la libreta?'],
19:['Libertad','La decisión antes del bosque','«Porque quería» cuenta algo que existía antes de que Thoreau llegara a los árboles.','Podemos imitar el viaje entero y dejar intactas las costumbres que nos impedían elegir.','En la cabaña hay cobertura. Antes de abrir la maleta ya respondiste cuatro correos de trabajo.','¿Qué hábito se iría contigo al bosque?'],
20:['Soledad','Una cita sin anfitrión','«Encontré» describe un descubrimiento. La soledad aparece en el camino como una persona inesperada.','El primer rato a solas puede ser incómodo. Quizá a esta compañía también haya que conocerla poco a poco.','Vas al cine sin acordar la película con nadie. A la salida tardas un poco en saber qué te pareció.','¿Qué elegiste al quedarte a solas?'],
21:['Soledad','El umbral de una idea','«Esté donde esté» lleva la soledad a sitios donde sería difícil encontrar silencio.','Una idea puede necesitar intimidad antes de soportar la mirada de otros. Contarla demasiado pronto a veces la cambia.','Tienes el comienzo de un proyecto. En la comida te piden explicarlo y decides reservarlo un día más.','¿Qué idea necesita todavía un poco de sombra?'],
22:['Vínculos','El cuarto y la calle','«Salimos» y «nos quedamos» nombran dos movimientos. Ninguno garantiza que vaya a producirse un encuentro.','Salir en busca de compañía trae consigo una expectativa. Cuando falla, la distancia se siente por partida doble.','Vuelves de una fiesta con ganas de conversar. En tu cuarto encuentras una carta que habías dejado sin abrir.','¿Qué compañía te esperaba en casa?'],
23:['Tiempo','La etiqueta que falta','«Dar a cambio» obliga a imaginar las dos manos de una compra. Una recibe un objeto. La otra entrega tiempo.','Quien paga el precio y quien dedica las horas a cuidar lo comprado pueden ser personas distintas.','La familia compra una mesa enorme. Cada domingo una sola persona la limpia, la sirve y la recoge.','¿Quién aporta las horas que faltan en la cuenta?'],
24:['Escritura','Una frase sin salida de emergencia','«Era» habla del sueño en pasado. El relato se queda con todo el tiempo que todavía falta por vivir.','Kafka hace un pacto extraño con quien lee. Podemos dudar de la explicación y seguir pendientes de lo que sucederá después.','Cuenta algo increíble con el mismo tono que usarías para pedir la sal. Observa cuándo empieza a escucharte la mesa.','¿Qué le crees a una voz tranquila?'],
25:['Vínculos','¿Quién escucha a quién?','Gregorio escucha la música. Mientras tanto, el lector intenta escuchar lo que Gregorio ya no puede decir.','La pregunta vuelve incómodo un criterio muy humano. ¿Por qué haría falta compartir nuestro gusto para merecer cuidado?','Dos personas oyen la misma pieza. Una llora y la otra espera en silencio hasta que pueda acompañarla a casa.','¿A quién cuidas sin llegar a entenderlo?'],
26:['Deseo','El camino antes del alimento','Lo que parece revelarse es un camino. El alimento permanece sin nombre y a distancia.','Tal vez reconozcamos un deseo por la dirección en que nos pone en marcha mucho antes de entenderlo.','En una ciudad desconocida sigues el eco de un ensayo. Al doblar la esquina descubres que llevas diez minutos sonriendo.','¿Qué sonido te haría cambiar de rumbo?'],
27:['Mirada','La firma que desaparece','«Ocultar» requiere la intervención de alguien. Hasta el intento de desaparecer deja una huella de autor.','La mano que elige qué retirar también da forma a lo que vemos. Un hueco puede ser una decisión estética.','En una fotografía familiar, quien tomó la imagen solo aparece como una sombra al pie de la mesa.','¿Qué presencia descubres en una ausencia?'],
28:['Juicio','La crítica escrita hace años','Llamar autobiografía a una crítica le añade algo inesperado. También ella puede envejecer con su autor.','Volver a una reseña antigua permite conocer a dos lectores de una misma obra. Ambos llevan tu nombre.','Un personaje que te impacientaba a los veinte años te resulta ahora el único que pide algo razonable.','¿A quién juzgarías de otra forma hoy?'],
29:['Juicio','El último punto de Wilde','Después de repartir los libros en dos grupos, Wilde añade una frase más para pedir que termine la conversación.','Tal vez el cierre sea una provocación. Basta poner dos traducciones juntas para que vuelva la discusión sobre la escritura.','En una versión alguien atraviesa una puerta. En otra se cuela por ella. Ahora sospechas de sus intenciones.','¿Qué verbo cambió tu juicio del personaje?'],
30:['Escritura','La diferencia entre poder y querer','«Puede» deja abierta la decisión. El artista conserva la libertad de reservarse incluso lo que sabe expresar.','Una obra también toma forma al elegir dónde detenerse. Hay finales que confían parte de su trabajo al lector.','El cuento termina justo antes de que se abra el sobre. Al cerrar el libro ya imaginaste tres cartas distintas.','¿Qué final completaste tú?'],
31:['Escritura','El deseo de quien mira','La frase habla de lo que desea el artista. Sobre el deseo del público guarda silencio.','A veces acudimos a una obra buscando pruebas de algo que ya creemos. Eso puede hacernos pasar de largo ante su rareza.','Fuiste a ver una película para darle la razón a un amigo. Sales pensando en un personaje del fondo.','¿Qué detalle te desvió de tu argumento?'],
32:['Deseo','Un domingo demasiado largo','La palabra «enemigos» pone juntos un dolor reconocible y una tarde en la que parece que nada ocurre.','El aburrimiento puede revelar lo difícil que resulta habitar un tiempo que por fin nos pertenece.','Cancelan el único compromiso del domingo. Antes de alegrarte, buscas algo urgente que hacer.','¿Qué harías si dejaras la tarde vacía?'],
33:['Deseo','La fuerza del péndulo','«Más o menos violenta» introduce una diferencia decisiva. La oscilación admite intensidades.','Quizá una vida más habitable empiece por notar qué agranda el vaivén entre la urgencia de obtener y el cansancio de tener.','Cada vez que aparece un modelo nuevo, tu teléfono parece más lento. Ayer funcionaba perfectamente.','¿Qué empuja tu péndulo?'],
34:['Azar','El surco que otro sigue','Un surco puede guiar al caminante siguiente aunque quien lo abrió caminara sin rumbo.','Lo fortuito de una vida puede convertirse en una posibilidad concreta para otra persona.','Te equivocaste de salón y encontraste un taller de dibujo. Años después llevas allí a tu hija.','¿Qué accidente tuyo se volvió camino para alguien?'],
35:['Juicio','El nombre de una pérdida','El ladrón del verso se lleva algo que solo existía en el futuro. Una esperanza también puede tener dueño.','Tras una decepción queda a veces una escena que habíamos ensayado mucho y que ahora nadie va a vivir.','Guardaste una entrada para el día en que volvieran a hablarse. Al vencer la fecha, aún cuesta tirar el papel.','¿Qué futuro imaginado te costó soltar?'],
36:['Mirada','El cansancio de los ojos','«Hartos» introduce la idea de exceso. Los ojos pudieron llenarse de imágenes y seguir hambrientos de atención.','Tal vez recordar una sola imagen exija renunciar durante unos segundos a todas las siguientes.','Al final del museo recuerdas el banco donde descansaste y apenas distingues los últimos veinte cuadros.','¿Ante qué imagen te quedarías más tiempo?'],
37:['Memoria','El futuro de una copa rota','El poema salta de un cristal que se rompe a todos los sorbos que ya nadie podrá tomar en él.','Hay pérdidas pequeñas que duelen por la interrupción de un ritual. Lo que echamos de menos iba a repetirse mañana.','En una casa nueva buscas a oscuras el interruptor de antes. La mano recuerda un cuarto que ya dejaste.','¿Qué costumbre conserva tu cuerpo?'],
38:['Tiempo','El oficio de pasar','El verso cambia «pasar» por «haciendo». Mientras algo se pierde de vista, alguien sigue trabajando.','Un gesto puede tener sentido aunque nadie conserve su rastro. Su valor ocurrió durante el trayecto.','Un vecino aparta las ramas de la banqueta antes de que salga el sol. Los niños pasan sin detenerse.','¿Qué trabajo agradeces aunque nunca lo veas?'],
39:['Atención','La pausa antes de escuchar','«Me paro» interrumpe el movimiento del verso. El oído necesita una decisión que también involucra al cuerpo.','Elegir una voz entre muchas implica abandonar por un momento la ilusión de poder atenderlas todas.','Un niño empieza a contarte algo desde la puerta. Apagas el agua del fregadero y vuelve a empezar.','¿Qué ruido apagarías para escuchar mejor?'],
40:['Memoria','Un reloj hecho de agua','La lluvia se oye contra algo. Los cristales convierten un cambio del tiempo en un sonido de interior.','Un mismo ritmo puede acompañar el tedio de quien espera salir y la calma de quien acaba de llegar.','En la parada alguien cuenta los minutos. Al otro lado del vidrio, una persona acerca una silla a la ventana.','¿Desde qué lado del cristal recuerdas la lluvia?'],
41:['Libertad','Lo que cuesta un don','«Preciosos» acerca la libertad al lenguaje del valor. «Dones» la aparta por un momento del mercado.','Una libertad recibida puede depender del esfuerzo de personas cuyos nombres apenas conocemos.','Abres un libro que tu abuela tuvo que pedir prestado a escondidas. Ahora está en la mesa de novedades.','¿Qué libertad tuya tiene una historia familiar?'],
42:['Memoria','El derecho a olvidar un nombre','«No quiero» permite imaginar que el nombre sigue perfectamente al alcance del narrador.','Guardar un detalle puede ser una manera de proteger a alguien. También puede ser una manera de adueñarse del relato.','En una historia familiar todos recuerdan la broma. Al preguntar quién la hizo, cada persona mira a otra.','¿Quién decide qué se recuerda en tu familia?'],
43:['Juicio','Una medida para el lector','«Alguna» permite que una sola página incline la balanza. El libro conserva todos sus defectos.','Ser capaz de señalar un mérito concreto en un libro irritante dice algo de la paciencia con que leemos.','En el margen escribiste veinte objeciones. Entre ellas hay una frase rodeada dos veces con lápiz.','¿Qué subrayaste a pesar de todo?'],
44:['Mirada','Conocerse en pasado','«Nunca» alcanza hacia atrás. Un descubrimiento de Elizabeth acaba de cambiar el sentido de varios recuerdos.','Al reevaluar un juicio podemos descubrir por qué nos resultaba tan agradable sostenerlo.','Relees un mensaje que en su día te pareció arrogante. Esta vez reconoces el miedo que había en tu propia respuesta.','¿Qué te convenía creer entonces?'],
45:['Azar','Una certeza sobre el azar','Charlotte habla con una seguridad llamativa para defender que la felicidad depende de lo imprevisible.','Afirmar que todo depende de la suerte puede aliviar el peso de una elección. También puede ocultar las opciones que faltaban.','Dos amigas discuten dónde vivir. Solo una de ellas tiene dinero para mudarse si se equivoca.','¿Qué cambia cuando puedes volver a elegir?']
}

// Original fiction for Tinta en Pausa. Each entry is bound to one verified passage.
// The quoted text is drawn exclusively from the corpus and printed on page two.
const relatos={
1:['Una casa en el andén','Alba llegó a la terminal con una maleta y tres horas de adelanto. En casa habían vuelto a discutir.','En la fila, un niño le pidió un dibujo. Ella empezó por una ventana, luego añadió un patio con limoneros.','A mitad del tercer árbol se dio cuenta de que llevaba un buen rato allí.','¿Qué lugar puedes visitar sin moverte?'],
2:['La llave del taller','A Samuel le dijeron que su padre había dejado algo de valor en el taller. Revisó cada cajón.','Encontró una libreta de deudas. Al lado de veinte nombres, la misma palabra escrita a lápiz. Pagado.','Reconoció el suyo. Abrió el taller esa tarde y enseñó gratis a dos chicos a reparar bicicletas.','¿Dónde aprendiste a dar lo que sabes?'],
3:['La fecha del estreno','A los sesenta y tres, Clara compró dos boletos para el recital que llevaba décadas prometiéndole a su hermana.','Su hermana miró el programa. Buscó el nombre de Clara entre los pianistas y luego entre los profesores.','Clara le señaló la última fila de la lista de principiantes. Había pedido tocar primero.','¿En qué te gustaría volver a ser principiante?'],
4:['Bajo el mismo puente','La abuela fechaba las fotos por el nivel del agua. En la primera, al río apenas le cabía un reflejo.','En la siguiente, el agua ya rozaba el puente. Un muchacho en la orilla llevaba los zapatos de ella en la mano.','La última foto era mía. Supe quién la había tomado al reconocer dos sombras en el agua.','¿Quién aparece en tus recuerdos sin salir en la foto?'],
5:['Antes de entregar el turno','El portero se jubilaba esa noche. Le quedaba una hora y una caja de objetos perdidos.','Había una bufanda roja sin reclamar desde hacía años. En la etiqueta quedaban dos iniciales bordadas.','Llamó al último departamento que le faltaba. Una mujer contestó que aún guardaba los guantes.','¿Qué encargo pequeño te importa terminar bien?'],
6:['Once segundos en la cocina','En el teléfono de Inés quedaba una grabación de once segundos. Durante nueve solo se oía hervir el agua.','En los otros dos, su madre intentaba silbar y se echaba a reír. Inés la escuchaba siempre desde el principio.','Un día su hija puso la tetera. Las dos esperaron en silencio a que llegara la risa.','¿Qué momento breve contarías con todos sus detalles?'],
7:['Cuando apagaron el estadio','Se fue la luz en pleno partido. Desde las gradas empezaron a gritar que les devolvieran el dinero.','Arriba, en la última fila, dos muchachos se dieron la mano por primera vez. Nadie alcanzaba a verlos.','Cincuenta años después, él seguía diciendo que aquella noche su equipo había ganado.','¿Qué noche recuerdas por algo que nadie más vio?'],
8:['Los nombres del edificio','Durante siete años, en el buzón de Julia solo se leyó el número cuatro. Conocía a los vecinos por sus pasos.','El lunes apareció un papel bajo la puerta. Alguien preguntaba si podía regarle una planta. Firmaba el seis.','Julia devolvió el papel con una pregunta. ¿Cómo se llaman, tú y la planta?','¿Con quién te falta cruzar una primera frase?'],
9:['El lugar del jurado','Elena vio a su profesor cerrar los ojos en mitad del concierto. Al bajar del escenario evitó cruzarse con él.','Días después encontró un sobre en su casillero. Dentro había un dibujo de la casa donde él había crecido.','Al pie del dibujo, una línea. Hacía treinta años que no lograba recordar el color de esa puerta.','¿A qué gesto le pusiste palabras demasiado pronto?'],
10:['La ruta del domingo','El padre trazó en el mapa la ruta más corta al mar. Su hija, de siete años, dibujó un desvío en verde.','A cada curva insistía en que ya casi llegaban. Él paró el coche cuando la línea terminó frente a una cerca.','Del otro lado acababa de nacer un caballo. Esa fue la única foto del viaje que enmarcaron.','¿Qué desvío dejarías en manos de otra persona?'],
11:['La voz de la directora','La directora del coro tuvo que pasar el invierno en casa. El grupo le enviaba los ensayos por correo.','Una tarde llegó una hoja de papel pautado. Todos los compases estaban vacíos, salvo una pausa escrita en rojo.','En el ensayo siguiente sostuvieron el silencio un poco más. Por fin se oyó respirar al coro entero.','¿Qué forma distinta puede tomar tu manera de participar?'],
12:['Cuatro palabras en la pared','El rotulista pintó en el muro la historia completa de la panadería. Necesitó dos tardes y tres botes de pintura.','Al abrir el lunes vio a un niño contar monedas en la acera. El niño leyó la primera línea y siguió caminando.','Esa noche borró una esquina del mural y escribió más grande. Hay pan para ti.','¿Qué necesita saber quien está del otro lado?'],
13:['La firma del domingo','Los domingos, el juez arbitraba partidos infantiles. En el barrio todos lo conocían por cobrar hasta la falta más pequeña.','En la final, el balón entró después de tocar una mano. El niño que había marcado era su hijo.','Cuando el juez llegó al área, el niño ya había puesto el balón en el lugar de la falta.','¿Qué ejemplo tuyo ha aprendido alguien en silencio?'],
14:['El catálogo de las grietas','Le pagaban por fotografiar grietas antes de que una casa se viniera abajo. A fin de año llevaba tres mil.','El día de su boda pidió al fotógrafo que apartara a la familia de la pared del jardín.','En la foto todos miran a la cámara. Él sigue mirando la pared.','¿Qué has entrenado tanto la vista para encontrar?'],
15:['El error de la cajera','La cajera oyó a su padre pedirle el precio de las peras. Desde que perdió la tienda, él evitaba aceptar regalos.','Ella pesó un kilo, puso dos en la bolsa y guardó en la caja la diferencia de su propio bolsillo.','Al llegar a casa encontró media bolsa de peras en la puerta. Su padre también había hecho cuentas.','¿Qué se juega en un regalo que alguien quiere devolver?'],
16:['El nuevo capitán','Cada martes, el capitán del equipo le escondía los zapatos al último en llegar. A Tomás le tocó casi todo el año.','Al terminar la temporada le entregaron el brazalete a Tomás. El martes siguiente llegó tarde el portero.','Tomás tenía los zapatos en la mano cuando reconoció la risa que acababa de salirle de la boca.','¿Qué gesto de alguien que te hirió has reconocido en ti?'],
17:['El permiso para cantar','Los vecinos conocían la voz de Teresa por el patio de luces. Los viernes le pedían otra canción desde la cocina.','Cuando anunció que cobraría entrada para su primer concierto, la mesa del domingo se quedó en silencio.','Su sobrina rompió el silencio con dos monedas. Quería el asiento que quedaba más cerca.','¿A quién todavía le pides permiso para tomarte en serio?'],
18:['De quién era la lluvia','La poeta leyó en público un poema sobre la tarde en que su hermana se fue de casa. Le aplaudieron de pie.','En la puerta, su hermana le pidió que cambiara el color del vestido y el nombre del pueblo. La poeta aceptó.','Y la lluvia también, añadió ella. Quiero quedarme con algo de aquella tarde.','¿Qué parte de una historia compartida te pertenece contar?'],
19:['Una hora sin cliente','El sastre apartó del calendario la primera hora de los jueves. Cuando alguien preguntaba, decía que ya tenía cliente.','Pasó un mes cortando una tela azul. Durante el segundo aprendió a abrir los ojales con la mano izquierda.','El primer jueves de abril salió del taller con un saco que le quedaba perfecto.','¿Para qué te reservarías una hora cada semana?'],
20:['Una mesa junto al vidrio','Durante años, Rosa pidió la mesa más discreta cuando iba sola a comer. Llevaba un libro abierto desde la entrada.','Un día olvidó el libro. Por la ventana vio cómo un aprendiz acomodaba naranjas en el puesto de enfrente.','Al volver la semana siguiente pidió la mesa junto al vidrio. El libro se quedó en casa.','¿Qué disfrutas cuando ya te sientes a gusto a solas?'],
21:['Los dos lados del banco','En el taller de relojería, el maestro y la aprendiz compartían un banco tan estrecho que se rozaban los codos.','Podían pasar la mañana entera sin decirse nada. Cada uno escuchaba una falla distinta bajo la lupa.','Al mediodía cambiaban de reloj. Casi siempre bastaban cinco minutos para encontrar lo que el otro buscaba.','¿En qué momento de tu trabajo agradeces una segunda mirada?'],
22:['El abrigo de la fiesta','En la fiesta, Javier contó tres veces la historia que siempre hacía reír. Al acabar, nadie le preguntó cómo estaba.','Fue al cuarto de los abrigos. Allí, sentada en el suelo, una prima intentaba deshacer un nudo en un collar.','Se sentó a ayudarla. Cuando acabaron, ella dejó el collar en el suelo y le preguntó, muy despacio, cómo estaba.','¿Con quién puedes dejar de ser quien anima la mesa?'],
23:['La factura del sillón','Para pagar el sillón nuevo, el padre aceptó trabajar todos los sábados de agosto. Le prometió a su hijo que sería comodísimo.','En septiembre encontró una ciudad de cartón en la sala. Había calles, un túnel y una estación con su nombre.','El hijo le dio un boleto. Los dos pasaron la tarde en el suelo, dentro de la caja del sillón.','¿Qué parte del precio nunca aparece en el recibo?'],
24:['Una puerta en el pasillo','Al despertar, Lucía encontró una puerta más en el pasillo. Contó las habitaciones dos veces antes de llamar al casero.','Él consultó el contrato y le pidió la medida exacta de la habitación nueva. Lucía seguía sin atreverse a entrar.','A las nueve recibió el primer aumento de renta. La puerta aún estaba cerrada.','¿Qué absurdo has terminado aceptando por venir en un formulario?'],
25:['La última fila del teatro','El acomodador llevaba veinte años de espaldas al escenario. Al apagarse la luz miraba las caras de la última fila.','A mitad del concierto vio a un hombre levantar la mano y mover los dedos en el aire, a la altura de un piano invisible.','Esa noche, por primera vez, el acomodador se sentó a su lado. Tocaron juntos el final.','¿En quién has descubierto un mundo gracias a la música?'],
26:['Lo que faltaba en la sopa','El cocinero probó la sopa cinco veces. Añadió sal, limón y una hoja de laurel. Seguía faltando algo.','En el comedor vacío, un repartidor esperó a que dejara de llover. El cocinero sacó dos platos y acercó una silla.','La sopa se enfrió mientras hablaban. Al terminar, los dos inclinaron el plato para recoger la última gota.','¿Cómo reconoces aquello que te faltaba cuando por fin llega?'],
27:['El cuadro sin ficha','Al caer la ficha de un cuadro, el vigilante la guardó en el bolsillo hasta que llegara la restauradora.','Durante una hora oyó a los visitantes hablar del azul, de una barca, de una ventana que parecía abierta.','Volvieron a poner la ficha. El resto de la tarde solo oyó discutir cuánto costaría el cuadro.','¿Qué viste antes de saber quién lo había hecho?'],
28:['Dos reseñas de una casa','Dos críticos visitaron la misma casa vacía. Uno escribió que las habitaciones eran demasiado grandes para un niño.','El otro celebró la distancia exacta entre la cocina y la puerta de salida. A ambos les pidieron una fotografía para la revista.','Los dos enviaron, por equivocación, una foto de la casa donde habían crecido.','¿Qué recuerdo tuyo se asoma cuando opinas sobre una obra?'],
29:['La página del acusado','En el club de lectura todos querían absolver al protagonista menos la mujer que había propuesto el libro.','Ella pidió leer una sola página en voz alta. Al terminar, volvió al principio y cambió de lugar una coma.','Esta vez la mitad de la mesa creyó que el protagonista mentía. La discusión duró hasta que cerraron el café.','¿Qué frase te hizo cambiar de opinión por cómo estaba escrita?'],
30:['El retrato de una ausencia','Le encargaron pintar a un hombre del que nadie conservaba fotografías. La familia le llevó una camisa y un par de zapatos.','La pintora les pidió que la dejaran pasar una tarde en la cocina. Salió de allí con un único boceto.','En el lienzo había una silla apartada de la mesa, justo lo suficiente para que un perro durmiera debajo.','¿Qué objeto usarías para retratar a alguien que extrañas?'],
31:['El último minuto de la película','La directora filmó dos finales. En uno, la hija entraba a la casa. En el otro, el padre salía a buscarla.','En la sala de montaje descubrió un minuto de película entre las dos tomas. Una cortina se movía con el viento.','Estrenó la película con ese minuto al final. A la salida cada espectador sabía quién había dado el primer paso.','¿Qué final te ha dejado espacio para imaginar el tuyo?'],
32:['La lista de los lunes','Mientras buscaba empleo, Daniel llenaba los lunes con entrevistas. Soñaba con una mañana en que nadie le pidiera nada.','Años después vendió su negocio. El primer lunes libre desayunó despacio. A las diez ya había lavado la taza tres veces.','En una libreta nueva escribió una lista de cosas que le gustaría aprender mal y sin prisa.','¿Qué harías por gusto aunque nunca llegaras a dominarlo?'],
33:['El columpio de la plaza','Mara empujaba el columpio de su hijo. Cada vez que él se alejaba, ella estiraba los brazos por miedo a que cayera.','En cuanto volvía a tenerlo cerca, el niño le pedía otro empujón. Al rato, Mara se sentó en el columpio de al lado.','Durante unos segundos, al cruzarse en el aire, se vieron las caras a la misma altura.','¿En qué punto de un vaivén encuentras un instante de descanso?'],
34:['El plano de las hormigas','Un niño trazó con gis la ruta de las hormigas hasta el jardín. Antes de cenar ya tenía un mapa de calles y avenidas.','Al amanecer encontró una calle nueva que atravesaba el centro de la plaza. En uno de sus extremos había una miga.','El niño se sacudió el pan de la camisa. Acababa de fundar otro barrio.','¿Qué pequeño accidente cambió el rumbo de tu historia?'],
35:['El sobre del cajón','Ana sospechaba que su hermano había abierto el sobre. Puso un hilo de seda entre la tapa del cajón y la mesa.','Al volver de la escuela encontró el hilo en el suelo. Había ensayado durante horas la frase que diría si lo descubría.','Se sentó en la cama y lloró. Toda la tarde había esperado perder la apuesta.','¿Cuándo te habría alegrado descubrir que estabas equivocado?'],
36:['El árbol de las doce','Durante años, la fotógrafa salió al balcón a las doce para retratar el mismo árbol. Preparaba un libro sobre las estaciones.','Al ordenar las fotos, su hija señaló una ventana al fondo. En cada imagen, un anciano levantaba una mano.','La fotógrafa amplió la última toma. Al día siguiente salió al balcón sin la cámara y saludó primero.','¿Qué hay en el fondo de la escena que miras a diario?'],
37:['La taza que hacía ruido','La taza rota era blanca y barata. Su nieta encontró otra idéntica en la primera tienda que visitaron.','La abuela llenó la taza nueva y removió el café. Luego probó con otra cuchara y, por último, con otra mano.','La vieja tenía una grieta diminuta. Al golpearla, la cucharita daba dos notas.','¿Qué detalle volvía irrepetible algo que parecía fácil de reemplazar?'],
38:['Las iniciales del muelle','Dos hermanos escribían sus iniciales en la arena cada verano. Competían por ver cuál de las dos resistía más olas.','Años después, al vender la casa, encontraron una caja de fotos tomadas desde el muelle por su padre.','En todas aparecía el mismo instante. Los dos hermanos de espaldas al mar, corriendo a buscarlo para que viera las letras.','¿Qué quedó de algo que sabías que iba a borrarse?'],
39:['Una voz en el ensayo','En la audición, doce aspirantes pronunciaron la misma frase con la misma pausa. Todos habían visto la película.','La última actriz se quedó callada a mitad de la frase. Desde el fondo de la sala alguien le sopló el final.','Ella miró hacia el fondo y terminó la frase como si acabara de recibir una noticia.','¿Qué cambia en tu voz cuando de verdad escuchas a alguien?'],
40:['El reloj de la lluvia','Llovía desde el desayuno. El abuelo había apagado la radio para oír mejor las gotas contra el vidrio.','A las cuatro dejó de llover. El nieto, que llevaba horas dibujando, levantó la cabeza y preguntó quién había parado el reloj.','El abuelo le cedió su silla junto a la ventana. Esperaron juntos a que volviera a dar la hora.','¿Qué sonido cotidiano solo notas cuando se detiene?'],
41:['La hora de volver','La primera noche en la pensión, Elvira bajó a preguntar a qué hora cerraban la puerta. La dueña le dio una llave.','Dio dos vueltas a la manzana bajo la lluvia. A sus treinta años era la primera vez que nadie le había fijado una hora de regreso.','Volvió temprano. Antes de subir a su cuarto, salió y entró una vez más.','¿Qué libertad pequeña recuerdas haber tenido por primera vez?'],
42:['El pueblo sin nombre','La maestra pidió a la clase que dibujara el pueblo donde empezaba el cuento. Nadie quiso preguntar cómo se llamaba.','Al recoger los dibujos encontró un puerto, una calle de tierra y una montaña con nieve. En todos había una puerta abierta.','La maestra guardó el suyo para el final. Había dibujado la casa de su infancia con una luz encendida.','¿Qué lugar tuyo aparece cuando un libro deja un espacio en blanco?'],
43:['El libro que nadie terminaba','En la biblioteca había un libro que volvía siempre al día siguiente. El bibliotecario lo abrió por curiosidad.','A mitad de la página seis, alguien había anotado a lápiz una receta de buñuelos. En la siete empezaban las correcciones.','El bibliotecario pasó la tarde leyendo los márgenes. Antes de devolverlo, apuntó la cantidad exacta de canela.','¿Qué hallazgo le debes a una lectura que casi abandonaste?'],
44:['Las cartas de la otra','Al vaciar un escritorio, Irene encontró las cartas que había enviado a su prima durante un verano difícil.','Recordaba haberle dado consejos sensatos. En cada carta descubrió una manera distinta de pedirle que se quedara.','Marcó su número. Cuando la prima contestó, Irene le hizo por fin la pregunta en primera persona.','¿Qué has descubierto de ti al releer tus propias palabras?'],
45:['El sorteo de las mesas','En la boda, la abuela contó que había conocido a su marido gracias a un sorteo de mesas en una fiesta de barrio.','Al oírla, el abuelo sacó de la cartera dos papelitos amarillos. En los dos se leía el número siete.','La abuela abrió su bolso y le enseñó los cuatro números que había descartado antes de sacar el siete.','¿A qué coincidencia le diste un pequeño empujón?']
}

// Only the passage (and the vertical Story that reproduces it) belongs to the cited author.
function relatoSlides(q,[title,a,b,c,question]){
 return [
   {eyebrow:'Relato original',heading:title,body:'A partir de '+q.author},
   {eyebrow:'El pasaje',body:'«'+q.text+'»',work:q.work+' · '+q.ref},
   ...[a,b,c].map((body,i)=>({eyebrow:'Relato · '+(i+1)+' de 3',body,work:'Tinta en Pausa'})),
   {eyebrow:'Una pregunta para ti',body:question,work:'Tinta en Pausa'}
 ]
}
function relatoCaption(q,[title,a,b,c,question]){
 return [title+' · Relato original de Tinta en Pausa','«'+q.text+'»',q.author+' · '+q.work+' · '+q.ref,
  'Relato de Tinta en Pausa',a,b,c,question,q.translation,'Edición consultada · '+q.source,'#microrrelato #lecturas #tintaenpausa'].filter(Boolean).join('\n\n')
}

// Verbatim excerpts collated against the linked editions. The 45 protected records remain unchanged.
const extendedBooks=[
 {
  "id": 46,
  "author": "Benito Pérez Galdós",
  "text": "Cada cual, en esta vida, se defiende como puede.",
  "original": "Cada cual, en esta vida, se defiende como puede.",
  "work": "Misericordia",
  "ref": "VI",
  "source": "https://www.gutenberg.org/cache/epub/21831/pg21831.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 64576,
  "sha256": "1aa47f2d7ed6f28038d2cdd3b2859c0021042579d0912abf78eb778f3936de1f",
  "signature": "a9a76b44afbfd59d3b7069a43713b098ec41729247f3ab409637eec2cafceff5"
 },
 {
  "id": 47,
  "author": "Emilia Pardo Bazán",
  "text": "En aquel tiempo frío, la cocina se convertía en tertulia, casi exclusivamente compuesta de mujeres.",
  "original": "En aquel tiempo frío, la cocina se convertía en tertulia, casi exclusivamente compuesta de mujeres.",
  "work": "Los pazos de Ulloa",
  "ref": "V",
  "source": "https://www.gutenberg.org/cache/epub/18005/pg18005.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 64406,
  "sha256": "b4a93b737ebd83559466963802698c032dae9a6da01909b6d4ca0b5a8057729a",
  "signature": "6526fa46452fd2c0f08cb04d7b44b439b75092460113fa90add28965c9e1c995"
 },
 {
  "id": 48,
  "author": "Juan Valera",
  "text": "¿Acaso, al creer que veo su alma, no es la mía la que veo?",
  "original": "¿Acaso, al creer que veo su alma, no es la mía la que veo?",
  "work": "Pepita Jiménez",
  "ref": "Carta del 8 de abril",
  "source": "https://www.gutenberg.org/cache/epub/17223/pg17223.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 56287,
  "sha256": "6ad3eb3eea6eab7d2e7fbdb9c0091089b2811837b7f247b5f83049ea214420cc",
  "signature": "197074e1b429d6338c309bab8535ad2b81fcb8572cdffdb48191d175ba4c5dc4"
 },
 {
  "id": 49,
  "author": "Leopoldo Alas",
  "text": "Decía él que abría el corazón por única vez al primero que quería oírle.",
  "original": "Decía él que abría el corazón por única vez al primero que quería oírle.",
  "work": "La Regenta",
  "ref": "II",
  "source": "https://www.gutenberg.org/cache/epub/17073/pg17073.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 111351,
  "sha256": "e860efe29a9a948f91e788523fb142c26d40448428f4699853954fbe6e9a519d",
  "signature": "f7bec0dd7f57decf9661a72508547ed9b6f553a45ddda9ab35e709d4ab9c81ea"
 },
 {
  "id": 50,
  "author": "Pedro Antonio de Alarcón",
  "text": "Porque, como entonces yo sería otro y no el que soy ahora, no puedo figurarme lo que pensaría...",
  "original": "Porque, como entonces yo sería otro y no el que soy ahora, no puedo figurarme lo que pensaría...",
  "work": "El sombrero de tres picos",
  "ref": "X",
  "source": "https://www.gutenberg.org/cache/epub/29506/pg29506.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 56557,
  "sha256": "20c179c37b075c8f629ac7ac747adb26b9ec1d149d29dd3dc6ff5efa02549a6e",
  "signature": "bbb0d5d4c97e298bbf4b1f3dcd210d9621aee87bdfddbe5520e4f227e66d954b"
 },
 {
  "id": 51,
  "author": "Benito Pérez Galdós",
  "text": "Mi relato no será tan bello como debiera, pero haré todo lo posible para que sea verdadero.",
  "original": "Mi relato no será tan bello como debiera, pero haré todo lo posible para que sea verdadero.",
  "work": "Trafalgar",
  "ref": "I",
  "source": "https://www.gutenberg.org/cache/epub/16961/pg16961.txt",
  "language": "es",
  "translation": "Texto en español de la edición citada",
  "offset": 15354,
  "sha256": "f712a1c77c287de2538717c38aad4a64bffc65edc0eff5718e71dfeb9d7fa336",
  "signature": "6b1cfe3420556e2dfd288bb03c72e554ec8d35e0cefa7bf321bb3768d66d2809"
 }
]
const extendedNotes={
46:[
 ['El precio de defenderse','Nina responde a una pregunta sobre el hambre. En su boca, la defensa empieza por conseguir la cena.','La palabra puede encierra un inventario. Hay decisiones que se toman con lo poco que queda.','Alguien sale antes de la reunión. Desde el pasillo, pregunta si todavía alcanza el último autobús.','¿Qué recurso das por hecho al juzgar las decisiones de alguien?'],
 ['Necesidad','Las tiendas llenas','Tras esa frase, Nina recuerda que las tiendas están llenas de comida. Su hambre ocurre a unos pasos de la abundancia.','Cambiar de acera basta para que el mismo escaparate sea promesa o burla.','En el mercado queda una caja de fruta al cierre. Una vendedora decide a quién se la guardará mañana.','¿Qué separa la abundancia de quien la necesita?'],
 ['Dos platos del día','A la hora del cierre, Juan pedía dos platos para llevar. Siempre preguntaba cuál de los dos tenía más carne.','La cocinera lo vio repartirlos en la esquina. Su compañero tomó el más pesado y se fue sin abrirlo.','Al día siguiente, Juan le explicó que él elegía primero porque su amigo no había comido desde el martes.','¿Qué gesto te pareció egoísta hasta que conociste la historia?']
],
47:[
 ['La cocina de invierno','En los pazos, la temperatura dibuja un mapa de la casa. La conversación se muda al cuarto más cálido.','Una tertulia también necesita condiciones materiales. Alguien arrima una silla, cuida el fuego y deja sitio.','En una oficina quitaron la mesa donde se tomaba el café. Desapareció también la hora de pedir consejo.','¿Qué espacio de tu vida hace posible la conversación?'],
 ['Comunidad','Quién se queda al fuego','La narradora se detiene en las mujeres reunidas. La cocina adquiere por un momento las funciones de un salón.','A veces quienes sostienen una casa encuentran su propio espacio justo donde trabajan.','Mientras recogen los platos, dos hermanas pactan por fin turnarse para acompañar a su padre.','¿Qué decisiones de tu familia nacieron lejos de la mesa principal?'],
 ['La silla junto al horno','La primera semana de frío, la panadera puso una silla junto al horno para la mujer que esperaba el pan.','Al llegar el viernes ya tenía seis sillas. La mujer había traído una bolsa de estambre para enseñarles a tejer.','En junio, cuando el horno resultaba insoportable, las siete sacaron las sillas a la calle.','¿Qué amistad sobrevivió a la razón que la hizo empezar?']
],
48:[
 ['El espejo en una carta','En la carta del ocho de abril, la mirada del joven vuelve sobre sí misma. La frase empieza en otra persona y termina en quien escribe.','El deseo puede parecer una prueba cuando lo que deseamos coincide con lo que creemos observar.','Lees un mensaje de dos palabras tres veces. Cada lectura tiene el tono del ánimo con que abriste la pantalla.','¿Qué parte de esa respuesta pusiste tú?'],
 ['Percepción','Una duda bien dirigida','La pregunta aparece justo después de que el narrador se pregunte con qué derecho puede censurar a Pepita.','Vacilar antes de emitir un juicio deja a la otra persona un margen para explicarse.','Una amiga cancela dos planes. En el tercer mensaje cambias el reproche por una pregunta.','¿Qué juicio cambiaría si escucharas primero la otra versión?'],
 ['El retrato de Clara','Clara pidió a sus alumnos que dibujaran su cara mientras ella corregía los exámenes del curso.','De veintidós cuadernos salieron una mujer furiosa, una distraída y veinte maneras distintas de sonreír.','Al ordenar los dibujos, Clara vio que podía adivinar quién había estudiado para el examen.','¿A quién miras a través de lo que esperas de esa persona?']
],
49:[
 ['Un secreto de todos','La ironía de Clarín cabe en dos expresiones cercanas. La ocasión es única y el oyente puede ser cualquiera.','Prometer intimidad cuesta poco cuando el interlocutor desconoce cuántas veces se ha repetido la promesa.','En el trabajo te confían una noticia reservada. Antes de comer, tres personas te piden la misma discreción.','¿Qué hace que una confidencia merezca tu confianza?'],
 ['Intimidad','La urgencia de ser oído','El personaje se dirige al primero que quiera escucharlo. Para abrirse, le basta encontrar a alguien disponible.','Debajo de esa indiscreción puede leerse una necesidad de compañía que ya perdió el gusto por elegir.','En una sala de espera, un desconocido te cuenta por qué lleva un año sin volver a su pueblo.','¿Cuándo te ha resultado más fácil hablar con un extraño?'],
 ['La primicia','El abuelo llamó a Julia al amanecer para decirle en secreto que iba a casarse en primavera.','En la comida, Julia descubrió que sus seis primos llevaban la mañana entera fingiendo sorpresa.','Al salir, el abuelo confesó que le había gustado tanto el primer grito de alegría que quiso oírlo siete veces.','¿Qué noticia te dio ganas de contarla una y otra vez?']
],
50:[
 ['El desconocido de mañana','Alarcón convierte una pregunta sencilla en un problema de identidad. El personaje tendría que ser otro para vivir esa situación.','Una predicción sobre nuestra conducta suele llevar dentro las comodidades de quien responde hoy.','Te prometes que nunca aceptarías aquel trabajo. Tres meses después, en casa cambia la cuenta de los gastos.','¿Qué certeza sobre ti dependía de tus circunstancias?'],
 ['Identidad','Hacerle sitio al cambio','La respuesta se enreda al imaginar un yo futuro. En ese tropiezo queda abierta la posibilidad de decidir distinto.','Quizá una promesa más honesta indique qué queremos cuidar aunque cambie la manera de hacerlo.','Durante años fuiste quien organizó todas las reuniones. Este diciembre pediste que alguien más pusiera la casa.','¿Qué compromiso has aprendido a cumplir de otra manera?'],
 ['El sobre del año dos mil','A los doce años, Mario escribió una lista de cosas que jamás haría de adulto y la escondió en un atlas.','La encontró una tarde mientras ayudaba a su hija con la tarea. El primer punto prohibía trabajar los domingos.','Su hija tomó un lápiz y añadió una excepción en letra pequeña. Se permite si es para enseñar geografía.','¿Qué excepción te concedería hoy tu yo de infancia?']
],
51:[
 ['El pacto del narrador','Al principio de Trafalgar, quien recuerda la batalla promete al lector hacer todo lo posible por contarla con verdad.','Hay una modestia precisa en esa promesa. Reconoce la distancia entre lo vivido y lo que la memoria puede devolver.','Al contar una discusión, haces una pausa. De una frase recuerdas el daño que causó, pero ya perdiste las palabras exactas.','¿Dónde pondrías una pausa al contar tu versión?'],
 ['Memoria','Una historia demasiado redonda','El narrador teme que el relato pierda belleza. Esa preocupación apunta a lo tentador que resulta ordenar el pasado.','Un buen final puede hacernos olvidar las dudas de quien aún ignoraba cómo iba a terminar la historia.','Cuando cuentas cómo elegiste tu oficio, dejas fuera las otras dos solicitudes que enviaste aquella mañana.','¿Qué detalle le devolvería incertidumbre a tu historia favorita?'],
 ['La foto de los novios','A la hora de escoger las fotos de la boda, los novios pidieron ver también las que el fotógrafo había descartado.','En una salían los dos borrosos, inclinados sobre la mesa. Al fondo, sus madres se daban la mano por primera vez.','Pidieron una sola ampliación. El fotógrafo tuvo que preguntar a quién debía dejar en el centro.','¿Qué parte de tu historia quedó al fondo de la foto?']
]}
for(const q of extendedBooks){
 const [,counter,story]=extendedNotes[q.id]
 contrapuntos[q.id]=counter
 relatos[q.id]=story
}

// Pure, shared editorial policy. Never include account credentials or raw observations in a post.
const pulseDay=86400000
const pulseFields=['likes','comments','reach','saved','shares','views']
const pulseNumber=value=>Number.isSafeInteger(value)&&value>=0?value:null
const pulseStyles=['paisaje','pagina_de_libro','retrato_historico','tinta_nocturna','ventana','nostalgia_fotografica','pliego','fotograma','botanica']
// Exact original import IDs whose author, format and caption match the archived project.
// Revised or unidentifiable editions stay unlabelled.
const pulseArchive={
 'q03-camus-verano-invencible-reel':'nostalgia_fotografica',
 'q04-marco-aurelio-calidad-pensamient':'nostalgia_fotografica',
 'q06-pizarnik-barco-llevandome':'tinta_nocturna',
 'q10-kafka-el-hacha-mar-helado':'retrato_historico',
 'q13-pessoa-heridas-batallas-evite':'nostalgia_fotografica',

 'q01-dostoievski-saber-para-que-se-vi':'retrato_historico',
 'q02-autor-carl-gustav-jung-q8nx':'retrato_historico',
 'q05-profundo-fiodor-dostoievski-el-d':'retrato_historico',
 'q07-seneca-sufrimos-imaginacion':'pagina_de_libro',
 'q09-profundo-marco-aurelio-tienes-po':'retrato_historico',
 'deep-1798510720772-2263-studio':'retrato_historico'
}
// These specific revised covers were reviewed in the profile. A subsequent
// replacement (even if it reuses the queue ID) has to carry its own label.
const portraitCovers={
 "q08-autor-virginia-woolf-qog1": "q08-autor-virginia-woolf-qog1-lectura-1-c8388e5d5256a8.jpg",
 "q11-autor-viktor-frankl-r39f": "q11-autor-viktor-frankl-r39f-lectura-1-d370bddb5e6555.jpg",
 "q12-profundo-albert-camus-el-esfuerz": "q12-profundo-albert-camus-el-esfuerz-lectura-1-f950941451a72f.jpg",
 "q14-profundo-jorge-luis-borges-siemp": "q14-profundo-jorge-luis-borges-siemp-lectura-1-10a1c6a0ab4445.jpg",
 "q15-profundo-seneca-no-es-que-tengam": "q15-profundo-seneca-no-es-que-tengam-lectura-1-89e3c199ac0041.jpg",
 "q16-profundo-fiodor-dostoievski-un-m": "q16-profundo-fiodor-dostoievski-un-m-lectura-1-29b891d502b55a.jpg",
 "q17-profundo-fiodor-dostoievski-sobr": "q17-profundo-fiodor-dostoievski-sobr-lectura-1-89d6012ef5171c.jpg",
 "q18-profundo-albert-camus-la-verdade": "q18-profundo-albert-camus-la-verdade-lectura-1-941846fc1a7ddd.jpg",
 "q19-profundo-albert-camus-el-otono-e": "q19-profundo-albert-camus-el-otono-e-lectura-1-4ed863dc15154a.jpg",
 "q20-profundo-friedrich-nietzsche-qui": "q20-profundo-friedrich-nietzsche-qui-lectura-1-9153378521d386.jpg",
 "q21-profundo-franz-kafka-la-juventud": "q21-profundo-franz-kafka-la-juventud-lectura-1-d46910bd1d5b0b.jpg"
}
function labelledStyle(p){
 if(!p.editorialDesign?.style&&Object.hasOwn(portraitCovers,p.id)&&p.mediaUrls?.[0]?.endsWith('/'+portraitCovers[p.id]))return 'retrato_historico'
 const key=p.editorialDesign?.style??(Object.hasOwn(pulseArchive,p.id)?pulseArchive[p.id]:null)
 return pulseStyles.includes(key)?key:null
}
function pulseRows(media,history,queue,now){
 const known=new Map(),seen=new Set(),ambiguous=new Set(),out=[]
 const imported=new Map(queue.map(r=>[r.id,r]))
 for(const p of [...queue,...history]){
   if(!p.externalMediaId||!p.id||p.source==='benchmark_demo'||['confirming','pending'].includes(p.status))continue
   const id=String(p.externalMediaId)
   if(known.has(id)&&known.get(id).id!==p.id)ambiguous.add(id)
   const old=imported.get(p.id)
   known.set(id,{...(String(old?.externalMediaId)===id?old:{}),...p})
 }
 for(const m of media){
   const id=String(m.id),p=known.get(id)
   const when=Date.parse(m.timestamp)
   const kind=m.media_product_type==='REELS'?'reel':m.media_type==='CAROUSEL_ALBUM'?'carousel':m.media_type==='IMAGE'?'single':null
   if(!p||!kind||p.kind!==kind||ambiguous.has(id)||seen.has(id)||m.media_product_type==='STORY'||
      !/^\d+$/.test(id)||!Number.isFinite(when)||when>now||now-when>45*pulseDay)continue
   seen.add(id)
   const design=p.editorialDesign
   const style=labelledStyle(p)
   const author=typeof p.author==='string'?p.author.trim().slice(0,100):''
   out.push({id,kind,author,when,style:pulseStyles.includes(style)?style:null,
    angle:[0,1,2].includes(design?.angle)?design.angle:null,
    likes:pulseNumber(m.like_count),comments:pulseNumber(m.comments_count),
    reach:null,saved:null,shares:null,views:null})
 }
 return out.sort((a,b)=>b.when-a.when)
}
function pulseTotals(rows){
 return Object.fromEntries(pulseFields.map(name=>[name,rows.length&&rows.every(r=>r[name]!==null)?rows.reduce((n,r)=>n+r[name],0):null]))
}
function pulseAnalysis(rows,now,access){
 const advanced=rows.filter(r=>r.reach!==null&&r.saved!==null&&r.shares!==null)
 const formats=['carousel','single','reel'].map(kind=>{
   const group=rows.filter(r=>r.kind===kind)
   return {kind,count:group.length,totals:pulseTotals(group)}
 })
 const eligible=rows.filter(r=>r.author&&r.author!=='Tinta en Pausa'&&now-r.when>=pulseDay&&r.likes!==null&&r.comments!==null)
 const model={},samples={},mode={},confidence={}
 const weekly=[0,1].map(week=>{
   const sample=eligible.filter(r=>r.kind==='carousel'&&now-r.when>=(week*7+1)*pulseDay&&now-r.when<(week*7+8)*pulseDay)
   const n=sample.length
   return {n,likes:n?Math.round(sample.reduce((s,r)=>s+r.likes,0)*10/n)/10:null,authors:new Set(sample.map(r=>r.author)).size,styles:new Set(sample.map(r=>r.style).filter(Boolean)).size}
 })
 for(const {kind} of formats){
   const all=eligible.filter(r=>r.kind===kind).slice(0,kind==='carousel'?22:6)
   const complete=all.filter(r=>r.reach>0&&r.saved!==null&&r.shares!==null)
   const pool=complete.length>=6&&complete.length>=all.length*.75?complete:all
   samples[kind]=pool.length
   confidence[kind]=pool.length<6?'insufficient':pool.length<12?'initial':pool.length<20?'medium':'stable'
   // Never compare a raw count against a rate, or impute unavailable insights as zeros.
   const rich=pool.length>0&&pool.every(r=>r.reach>0&&r.saved!==null&&r.shares!==null)
   mode[kind]=rich?'reach':'basic'
   if(pool.length<6)continue
   const actions=r=>r.likes+2*r.comments+(rich?3*r.saved+3*r.shares:0)
   const typical=rich?pool.reduce((s,r)=>s+actions(r),0)/pool.reduce((s,r)=>s+r.reach,0):0
   const signal=r=>rich?Math.log1p(100*(actions(r)+50*typical)/(r.reach+50)):Math.log1p(actions(r))
   const features=[]
   for(const field of ['author','style','angle']){
     // A Reel uses only the vertical quote frame. Its caption is not a full carousel.
     if(kind!=='carousel'&&field!=='author')continue
     const observed=pool.filter(r=>r[field]!==null)
     for(const key of new Set(observed.map(r=>r[field]))){
       const own=observed.filter(r=>r[field]===key),other=observed.filter(r=>r[field]!==key)
       if(own.length<2||other.length<2)continue
       let sum=0,mass=0
       const deltas=[]
       for(const r of own){
         // Compare with peers closest in publication date. Reduce the influence of older posts and outliers.
         const peers=other.slice().sort((a,b)=>Math.abs(a.when-r.when)-Math.abs(b.when-r.when)).slice(0,8)
         const scores=peers.map(signal).sort((a,b)=>a-b)
         const mid=(scores[Math.floor(scores.length/2)]+scores[Math.floor((scores.length-1)/2)])/2
         const w=2**(-(now-r.when)/(21*pulseDay))
         const delta=w*Math.max(-1,Math.min(1,signal(r)-mid))
         deltas.push(delta);sum+=delta;mass+=w
       }
       // No direction if one exceptional post accounts for the entire advantage.
       if(!sum||deltas.some(d=>(sum-d)*Math.sign(sum)<.025))continue
       const limit=Math.min(own.length,other.length)<3?.035:pool.length<12?.07:.18
       const value=Math.round(1000*Math.max(-limit,Math.min(limit,sum/(mass+6))))/1000
       if(Math.abs(value)>=.015)features.push({field,key,value,n:own.length})
     }
   }
   model[kind]=features
 }
 return {version:1,at:now,access,matched:rows.length,totals:pulseTotals(rows),formats,samples,mode,model,confidence,weekly,
   advanced:{count:advanced.length,totals:pulseTotals(advanced)},
   young:rows.filter(r=>now-r.when<pulseDay).length,
   labelled:eligible.filter(r=>r.kind==='carousel'&&r.style).length,
   angles:eligible.filter(r=>r.kind==='carousel'&&r.angle!==null).length}
}
function pulseWeight(weights,field,key){
 const value=weights?.find(w=>w.field===field&&w.key===key)?.value
 return Number.isFinite(value)?Math.min(.18,Math.max(-.18,value)):0
}
function pulsePolicy(data,kind,step,now=Date.now()){
 // Every fourth choice follows the unmodified rotation. Stale data never steers the editor.
 if(!data||data.version!==1||now<data.at||now-data.at>48*3600000||step%4===3||!Array.isArray(data.model?.[kind]))return []
 return data.model[kind]
}
async function readPulse(token,account,history,queue,now=Date.now(),onRows){
 if(!token||!/^\d+$/.test(account))throw Error('access')
 const signal=AbortSignal.timeout(8000)
 const get=async path=>{
   const response=await fetch('https://graph.facebook.com/v22.0/'+path,{
     headers:{Authorization:'Bearer '+token},signal,redirect:'error',method:'GET'})
   const body=await response.json()
   if(!response.ok||body?.error){
     const reason=body?.error?.code
     throw Error(reason===10||reason===200?'permission':reason===190?'access':'unavailable')
   }
   return body
 }
 const acct=await get(account+'?fields=id,username')
 if(acct.username!=='tinta.enpausa'||String(acct.id)!==account)throw Error('account')
 const media=await get(account+'/media?fields=id,timestamp,media_type,media_product_type,like_count,comments_count&limit=60')
 if(!Array.isArray(media.data))throw Error('unavailable')
 const rows=pulseRows(media.data,history,queue,now)
 if(!rows.length||!rows.some(r=>r.likes!==null&&r.comments!==null))throw Error('unmatched')
 // Probe one post first. Do not retry a missing permission for every publication.
 const eligible=rows.filter(r=>now-r.when>=pulseDay&&r.author&&r.author!=='Tinta en Pausa'&&r.likes!==null&&r.comments!==null)
 const chosen=[...eligible.filter(r=>r.kind==='carousel').slice(0,22),
    ...eligible.filter(r=>r.kind==='single').slice(0,6),...eligible.filter(r=>r.kind==='reel').slice(0,6)]
 let access='basic',stop=false
 const enrich=async r=>{
   try{
     const stats=await get(r.id+'/insights?metric=reach,saved,shares,views')
     if(!Array.isArray(stats.data))throw Error('unavailable')
     for(const metric of stats.data)if(['reach','saved','shares','views'].includes(metric.name))
       r[metric.name]=pulseNumber(metric.values?.[0]?.value??metric.total_value?.value)
   }catch(err){
     if(err.message==='permission'||err.message==='access'||signal.aborted)stop=true
     if(access!=='permission')access=err.message==='permission'?'permission':'partial'
   }
 }
 if(chosen.length){
   await enrich(chosen[0])
   for(let i=1;i<chosen.length&&!stop;i+=4)await Promise.all(chosen.slice(i,i+4).map(enrich))
   if(!stop)access=chosen.every(r=>r.reach!==null&&r.saved!==null&&r.shares!==null)?'insights':'partial'
 }
 if(onRows)onRows(rows)
 return pulseAnalysis(rows,now,access)
}

// Shared with the cloud runner. These identities are for the same passages,
// not a fuzzy author / book match. Never merge different passages by theme.
function comparableText(value){
 return String(value||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()
}
const passageVariants={
 2:['Mira hacia adentro. En tu interior está la fuente del bien'],
 6:['Un minuto entero de dicha; ¿acaso es poco para toda la vida de un hombre?']
}
function usesPassage(p,q){
 if(p.quoteId==='codex:'+q.id||p.qid===q.id||p.referenceQid===q.id)return true
 if(!q.author||comparableText(p.author)!==comparableText(q.author))return false
 const text=' '+comparableText(p.caption)+' '
 return [q.text,...(passageVariants[q.id]||[])].some(v=>v&&text.includes(' '+comparableText(v)+' '))
}
function validateReading(notes){
 if(notes?.length!==5||notes.some(t=>typeof t!=='string'||t.trim().length<8)||!notes[4].endsWith('?'))throw Error('Lectura incompleta.')
 const words=notes.map(v=>new Set(comparableText(v).split(' ')))
 for(let i=0;i<words.length;i++)for(let j=0;j<i;j++){
  const common=[...words[i]].filter(w=>words[j].has(w)).length
  if(2*common/(words[i].size+words[j].size)>.85)throw Error('La lectura repite una lámina.')
 }
 return notes
}
function themeOf(qid){return contrapuntos[qid]?.[0]}
function recentDiversity(available,recent,counts,weights=[]){
 const themes=recent.slice(0,3).map(p=>p.theme||themeOf(p.qid))
 const authors=recent.slice(0,6).map(p=>p.author)
 // Leave enough intervening authors for the end of the rotation.
 const remaining=new Map()
 for(const q of available)remaining.set(q.author,(remaining.get(q.author)||0)+1)
 const crowded=Math.max(0,...remaining.values())*2>=available.length
 const score=q=>[
  Number(authors[0]===q.author),
  crowded?-remaining.get(q.author):0,
  Number(themes[0]===themeOf(q.id)),
  Number(authors.slice(0,3).includes(q.author)),
  Number(themes.includes(themeOf(q.id))),
  authors.filter(a=>a===q.author).length,
  -pulseWeight(weights,'author',q.author),
  counts.get(q.author)||0,
  q.id
 ]
 const ranked=available.map(q=>({q,score:score(q)}))
 return ranked.sort((a,b)=>{
  for(let i=0;i<a.score.length;i++)if(a.score[i]!==b.score[i])return a.score[i]-b.score[i]
  return 0
 })[0]?.q
}
// Keep passage identity separate from editorial similarity. A familiar metaphor
// can influence a choice but never mark a different passage as used.
const readingAngles=[0,1,2]
function editorialLines(row){
 return row.slides?[row.slides[0]?.heading,...row.slides.slice(2).map(p=>p.body)]:
   String(row.caption||'').replace(/«[^»]*»/gu,'\n').split(/\n+/).filter(s=>!s.includes('http')&&!s.includes('#')&&!s.includes(' · ')&&s!=='Relato de Tinta en Pausa')
}
function editorialPhrases(row){
 const phrases=new Set()
 for(const line of editorialLines(row)){
   const words=comparableText(line).split(' ')
   for(let i=0;i<=words.length-6;i++)phrases.add(words.slice(i,i+6).join(' '))
 }
 return phrases
}
const filler=new Set('para pero tanto tanta primera primero tambien como cuando mientras desde donde hasta entonces sobre esta este estas estos aquel aquella porque quien algo mucho todos todas cada entre despues antes otra otro otros otras tener tiene habia puede hacer'.split(' '))
function editorialVocabulary(row){
 return editorialLines(row).map(line=>new Set(comparableText(line).split(' ')
   .filter(w=>w.length>=4&&!filler.has(w)).map(w=>w.length>5?w.replace(/([aeiou])s$/,'$1'):w)))
   .filter(words=>words.size>=4)
}
function overlapRisk(a,b){
 if(Math.min(a.size,b.size)*2<(a.size+b.size)*.68)return false
 let common=0
 for(const word of a)if(b.has(word))common++
 return common>=4&&2*common/(a.size+b.size)>=.68
}
// Synonyms affect the order of new drafts only. They never establish quote identity.
const families=[/^(esper|pacien|aguard|demor)/,/^(temor|mied|asust|angust|pavor)/,/^(domini|control|gobern|mandar)/,
 /^(memori|recuerd|record|olvid)/,/^(call|silenci|mud[oa])/ ,/^(tiemp|reloj|minut|instante)/,
 /^(herid|dolor|sufr|lastim)/,/^(sol[oa]s?$|sol[e]dad|aisl)/,/^(elegi|elecci|decidi|decisi)/,
 /^(perdid|perder|ausen)/,/^(mirad|mirar|observ|contempl)/,/^(verdad|mentir|engan)/,
 /^(camin|send[ae]|rumbo)/,/^(dud|incert|insegur)/,/^(liber|libre)/,/^(perdon|disculp)/]
function ideaGroups(row){
 return editorialVocabulary(row).map(set=>new Set([...set].map(word=>families.findIndex(re=>re.test(word))).filter(i=>i>=0))).filter(set=>set.size>=2)
}
function conceptOverlap(a,b){
 let n=0
 for(const x of a)if(b.has(x)&&++n>=2)return true
 return false
}
function sharedIdea(a,b){
 const prior=ideaGroups(b)
 return ideaGroups(a).some(x=>prior.some(y=>conceptOverlap(x,y)))||
   editorialVocabulary(a).some(x=>editorialVocabulary(b).some(y=>overlapRisk(x,y)))
}
function bestReading(options,recent,visits=[],weights=[]){
 const context=recent.slice(0,40)
 const previous=new Set(),vocabulary=[],concepts=context.flatMap(ideaGroups)
 for(const entry of context){
   for(const phrase of editorialPhrases(entry))previous.add(phrase)
   vocabulary.push(...editorialVocabulary(entry))
 }
 const angles=context.map(p=>p.angle??p.editorialDesign?.angle).filter(a=>readingAngles.includes(a))
 const adaptAngle=angles.length>=3&&weights.some(w=>w.field==='angle')
 const score=item=>{
   const concept=ideaGroups(item).filter(a=>concepts.some(b=>conceptOverlap(a,b))).length
   const exact=[...editorialPhrases(item)].filter(phrase=>previous.has(phrase)).length
   const similar=editorialVocabulary(item).filter(a=>vocabulary.some(b=>overlapRisk(a,b))).length
   // Rotate all three versions of this passage before allowing a repeat.
   return [visits.filter(a=>a===item.angle).length,exact+similar*3+concept*2,
     Number(item.angle===angles[0]),
     Number(!adaptAngle&&item.angle===angles[1]),
     angles.slice(0,9).filter(a=>item.angle===a).length,
     -pulseWeight(weights,'angle',item.angle),Number(item.angle===angles[1])]
 }
 return options.map(item=>({item,score:score(item)})).sort((a,b)=>{
   for(let i=0;i<a.score.length;i++)if(a.score[i]!==b.score[i])return a.score[i]-b.score[i]
   return 0
 })[0].item
}

// Validate the marker stream up to a real entropy-coded scan. A header with
// plausible width and height plus a forged end marker is not a page.
function validJpeg(bytes,page){
 if(bytes.length<100||bytes.length>2500000||bytes[0]!==255||bytes[1]!==216)return false
 const read=i=>bytes[i]*256+bytes[i+1]
 let i=2,frame=false,table=false,huffman=false,scans=0
 while(i<bytes.length){
   if(bytes[i++]!==255)return false
   while(bytes[i]===255)i++
   const tag=bytes[i++]
   if(tag===217)return scans>0&&i===bytes.length
   if(!tag||tag===216||i+2>bytes.length)return false
   const size=read(i),end=i+size
   if(size<2||end>bytes.length)return false
   if([192,193,194].includes(tag)){
     if(frame||size<11||bytes[i+2]!==8||size!==8+3*bytes[i+7]||read(i+5)!==1080||read(i+3)!==(page===6?1920:1350))return false
     frame=true
   }else if(tag===219)table=size>=67
   else if(tag===196)huffman=size>=20
   else if(tag===218){
     if(!frame||!table||!huffman||size<8||size!==6+2*bytes[i+2])return false
     i=end
     while(i<bytes.length){
       if(bytes[i]!==255){i++;continue}
       if(bytes[i+1]===0||bytes[i+1]>=208&&bytes[i+1]<=215){i+=2;continue}
       break
     }
     if(i===end)return false
     scans++
     continue
   }
   i=end
 }
 return false
}
// The same checks run before a new draft is stored and before the runner prints it.
function checkArtwork(plan,quote,pages){
 if(pages.length!==7||plan.slides?.length!==6||new Set(plan.slides.map(p=>p.body)).size!==6||
   plan.author!==quote.author||plan.slides[1].body!=='«'+quote.text+'»'||plan.slides[1].work!==quote.work+' · '+quote.ref)
   throw Error('Edición incompleta o atribuida a otra fuente.')
 for(const [i,svg] of pages.entries()){
   const height=i===6?1920:1350
   if(!svg.includes('viewBox="0 0 1080 '+height+'"')||!svg.includes('<use href=')||/="[^"]{0,60}(?:NaN|Infinity|undefined)"/.test(svg))throw Error('Composición incompleta.')
   const sizes=Array.from(svg.matchAll(/data-px="([0-9.]+)"/g),m=>Number(m[1]))
   if(!sizes.length||Math.min(...sizes)<26)throw Error('Letra demasiado pequeña.')
   if(i===0&&plan.style==='retrato_historico'&&!svg.includes('preserveAspectRatio="xMidYMid meet"'))throw Error('Retrato recortado.')
   const bg=svg.match(/<rect width="1080" height="\d+" fill="(#[\da-f]{6})"/i)?.[1]
   const tone=color=>[1,3,5].reduce((n,k,i)=>{
     const v=parseInt(color.slice(k,k+2),16)/255
     return n+[.2126,.7152,.0722][i]*(v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
   },.05)
   if(!bg)throw Error('Falta el fondo de lectura.')
   for(const m of svg.matchAll(/fill="(#[a-f0-9]{6})" data-px="/ig)){
     const ratio=tone(bg)/tone(m[1])
     if(Math.max(ratio,1/ratio)<3)throw Error('Revisar contraste de la paleta.')
   }
 }
 return true
}
function inspectJpeg(url,bytes,ix,story,digest){
 const code=url.match(/-lectura-(?:[1-7]|story|historia)-([a-f0-9]{14})\.jpg$/i)?.[1]
 return validJpeg(bytes,story?6:0)&&(!code||code===digest.slice(0,14))
}
// END shared editorial policy
function readingHistory(history,queue,quotes){
  const queued=new Map(queue.map(p=>[p.id,p]));
  const confirmed=new Map();
  for(const p of [...queue,...history]){
    if(p.externalMediaId)confirmed.set(p.id||p.externalMediaId,{...queued.get(p.id),...p});
  }
  return [...confirmed.values()].sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt)).map(p=>({
    ...p,qid:quotes.find(q=>usesPassage(p,q))?.id,theme:p.editorialDesign?.theme
  }));
}
function chooseReading(quotes,history,queue,weights=[]){
  const rows=readingHistory(history,queue,quotes);
  const available=quotes.filter(q=>![...queue,...history].some(p=>['pending','confirming'].includes(p.status)&&usesPassage(p,q)));
  if(!available.length)throw Error('Todas las citas están reservadas.');
  const counts=new Map(),visits=new Map();
  for(const p of rows){
    counts.set(p.author,(counts.get(p.author)||0)+1);
    if(p.qid)visits.set(p.qid,(visits.get(p.qid)||0)+1);
  }
  // Finish each complete rotation. Do not repeat the last passages across a cycle boundary.
  const min=Math.min(...available.map(q=>visits.get(q.id)||0));
  const cycle=available.filter(q=>(visits.get(q.id)||0)===min);
  const rested=cycle.filter(q=>!rows.slice(0,12).some(p=>p.qid===q.id));
  return recentDiversity(rested.length?rested:cycle,rows,counts,weights);
}
function angleFor(quote,history,queue,weights=[]){
  const confirmed=readingHistory(history,queue,[quote]);
  const visits=confirmed.filter(p=>p.qid===quote.id).map(p=>p.editorialDesign?.angle??0);
  const preferred=quote.id%3;
  const recent=[...confirmed.slice(0,24),...queue.filter(p=>['pending','confirming'].includes(p.status)),...history.filter(p=>p.status==='confirming')];
  const options=[preferred,...readingAngles.filter(i=>i!==preferred)].map(angle=>{
    const {title,detail,interpretation,scene,question}=readingPlan(quote,angle);
    return {angle,caption:[title,detail,interpretation,scene,question].join('\n')};
  });
  return bestReading(options,recent,visits,weights).angle;
}
function readingPlan(quote,angle=0){
  if(!readingAngles.includes(angle))throw Error('Enfoque inválido.');
  const row=angle===2?relatos[quote.id]:angle===1?contrapuntos[quote.id].slice(1):extendedNotes[quote.id]?.[0]||editorialReadings[quote.id-1];
  validateReading(row);
  const signature=createHash('sha256').update(JSON.stringify([quote.text,quote.author,quote.work,quote.ref])).digest('hex');
  if((editorialFingerprints[quote.id-1]||extendedBooks.find(p=>p.id===quote.id&&p.source===quote.source)?.signature)!==signature)throw Error('La lectura corresponde a otra edición de la cita.');
  if(!row||row.length!==5||row.some(text=>!text.trim())||new Set(row).size!==row.length) {
    throw Error('La cita necesita una lectura editorial completa.');
  }
  const [title, detail, interpretation, scene, question]=row;
  return {title,detail,interpretation,scene,question,angle,...(angle===2?{slides:relatoSlides(quote,row)}:{})};
}

async function printEditionPage(page, svg, outputPath, format, printPage) {
  const height=svg.match(/<svg[^>]*height="(1350|1920)"/)?.[1];
  if(!height)throw Error('Formato editorial inesperado.');
  await page.setViewportSize({width:1080,height:Number(height)});
  await page.setContent(printPage(svg),{waitUntil:'load',timeout:12000});
  const geometry=await page.evaluate(async()=>{
    const scene=document.querySelector('svg');
    const letters=[...scene.querySelectorAll('[data-px]')];
    const floor=scene.viewBox.baseVal.height;
    for(const img of scene.querySelectorAll('image')){
      const bitmap=new Image();bitmap.src=img.getAttribute('href');await bitmap.decode();
      if(!bitmap.naturalWidth||!bitmap.naturalHeight)return false;
    }
    const boxes=letters.map(node=>node.getBBox());
    return letters.length>=3&&letters.every((node,i)=>{
      const box=boxes[i];
      const collision=boxes.slice(i+1).some(other=>other.x+other.width>box.x&&box.x+box.width>other.x&&
        other.y+other.height>box.y&&box.y+box.height>other.y);
      return !collision&&box.width>0&&box.height>0&&Number(node.dataset.px)>=26&&box.x>=66&&box.y>=52
        &&box.x+box.width<=1016&&box.y+box.height<floor-50;
    });
  });
  if(!geometry)throw Error('Algún texto quedó fuera de los márgenes de lectura.');
  await page.screenshot({path:outputPath,type:format,...(format==='jpeg'?{quality:91}:{})});
}

async function generateAutonomousCloudPost(slot, history, queue) {
  const quotes = readJsonSafe(QUOTES_FILE, []);

  if (!Array.isArray(quotes) || quotes.length!==editorialFingerprints.length || new Set(quotes.map(q=>q?.id)).size!==quotes.length || quotes.some((entry) =>
    !Number.isSafeInteger(entry?.id) ||
    !['text', 'author', 'work', 'original', 'ref', 'translation', 'source'].every(
      (field) => typeof entry[field] === 'string' && entry[field].trim(),
    ) ||
    !entry.source.startsWith('https://www.gutenberg.org/'))) {
    throw new Error('Falta un corpus cotejado válido en data/codex-corpus.json.');
  }

  if(quotes.some(q=>!editorialFingerprints[q.id-1]))throw Error('Catálogo base alterado.');
  quotes.push(...extendedBooks);
  for(const q of quotes)for(const angle of readingAngles)readingPlan(q,angle);
  // A failed statistics read must never block the existing publishing path.
  const feedback=await readPulse(META_TOKEN,IG_ID,history,queue).catch(()=>null);
  const kind=slot==='night'?'reel':'carousel';
  const step=history.filter(p=>p.externalMediaId&&p.kind===kind).length;
  const weights=pulsePolicy(feedback,kind,step);
  const quote = chooseReading(quotes,history,queue,weights);

  const angle=angleFor(quote,history,queue,weights);
  const reading = readingPlan(quote,angle);
  const quoteWork = `${quote.work} · ${quote.ref}`;
  const sourceLine = `Fuente · ${quote.author}, ${quoteWork} · ${quote.translation} · ${quote.source}`;
  const { buildEdition, printPage } = await import('./editorial-atlas.mjs');
  const artHistory=readingHistory(history,queue,quotes).reverse().map(p=>p.editorialDesign||!labelledStyle(p)?p:{...p,editorialDesign:{style:labelledStyle(p)}});
  const produce=request=>{
    const result=buildEdition(quote,reading,artHistory,slot,request);
    checkArtwork(result.plan,quote,result.pages);
    return result;
  };
  let edition;
  try{edition=produce({preference:style=>pulseWeight(weights,'style',style)})}
  catch{
    console.log('[ARTE] Segunda composición sobre papel.');
    edition=produce({style:'pagina_de_libro',scene:0});
  }
  const {plan,pages}=edition;
  console.log('[EDICIÓN]',plan.style,'· paleta',plan.scene+1,'·',quote.author,'·',['Lectura','Contrapunto','Relato'][angle]);


  const tmpDir = path.join(ROOT, '.tmp_cloud_gen');
  fs.mkdirSync(tmpDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const stamp = Date.now().toString(36);
  const makeReel = slot === 'night';
  const localMediaFiles = [];
  let localStoryFile = null;

  try {
    if (makeReel) {
      // 9:16 Atmospheric Reel with FFmpeg Ken Burns + soft harmonic piano pad
      const framePng = path.join(tmpDir, `reel_frame_${stamp}.png`);
      const page = await browser.newPage();
      await printEditionPage(page,pages[6],framePng,'png',printPage);
      await page.close();

      // Synthesize 9s warm Dm9 felt-piano pad + rotating v2 camera motion profile with FFmpeg
      const mp4Path = path.join(tmpDir, `reel_${stamp}.mp4`);
      const ffmpegBin = ffmpegStatic || 'ffmpeg';
      const motionProfiles = [
        { id: 'zoom_in', expr: "z='min(1+0.08*on/270,1.08)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'" },
        { id: 'zoom_out', expr: "z='max(1.08-0.08*on/270,1.00)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'" },
        { id: 'pan_right', expr: "z='1.07':x='(iw-iw/zoom)*(on/270)':y='ih/2-(ih/zoom/2)'" },
        { id: 'breathe', expr: "z='1.035+0.025*sin(2*PI*on/270)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'" },
      ];
      const chosenMotion = motionProfiles[history.length % motionProfiles.length];
      console.log('[REEL v2] movimiento:', chosenMotion.id);
      const audioExpr = "aevalsrc='0.11*sin(2*PI*146.83*t)*exp(-0.16*mod(t,4.5))+0.09*sin(2*PI*220*t)*exp(-0.20*mod(t,3))+0.07*sin(2*PI*261.63*t)*exp(-0.22*mod(t,3))+0.05*sin(2*PI*329.63*t)*exp(-0.18*mod(t,4.5))':s=44100:c=stereo";
      const videoChain = `[0:v]scale=2160:3840,zoompan=${chosenMotion.expr}:d=270:s=1080x1920:fps=30,fade=t=in:st=0:d=0.6,fade=t=out:st=8.3:d=0.7,format=yuv420p[v]`;
      const runCloudReel = async (useNorm) => {
        const audioChain = `[1:a]lowpass=f=1200,aecho=0.8:0.78:60|120:0.22|0.14,${useNorm ? 'loudnorm=I=-16:TP=-1.5:LRA=11,' : ''}afade=t=in:st=0:d=1.2,afade=t=out:st=7.4:d=1.6[a]`;
        await execFileAsync(ffmpegBin, [
          '-y',
          '-i', framePng,
          '-f', 'lavfi',
          '-t', '9',
          '-i', audioExpr,
          '-filter_complex',
          `${videoChain};${audioChain}`,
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
      };
      try {
        await runCloudReel(true);
      } catch {
        await runCloudReel(false);
      }
      localMediaFiles.push({ path: mp4Path, mime: 'video/mp4', name: `auto_reel_${stamp}.mp4` });
    } else {
      // 6-Slide Deep Philosophical Carousel (4:5 — 1080x1350 JPEG)
      const page = await browser.newPage();
      for (let i=0;i<6;i++) {
        const file=path.join(tmpDir,`auto_s${i+1}_${stamp}.jpg`);
        await printEditionPage(page,pages[i],file,'jpeg',printPage);
        localMediaFiles.push({path:file,mime:'image/jpeg',name:`auto_${stamp}_s${i+1}.jpg`});
      }
      await page.close();
    }

    const storyPage = await browser.newPage();
    localStoryFile = path.join(tmpDir,`auto_story_${stamp}.jpg`);
    await printEditionPage(storyPage,pages[6],localStoryFile,'jpeg',printPage);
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

  const caption = angle===2?relatoCaption(quote,relatos[quote.id]):[reading.title,'«'+quote.text+'»',quote.author+' · '+quoteWork,reading.interpretation,reading.question,sourceLine,'#literatura #lecturas #tintaenpausa'].join('\n\n');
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
    editorialDesign: {style:plan.style,scene:plan.scene,version:4,angle,theme:themeOf(quote.id)},
  };
}

// Only the final publish call can make a feed post visible. Keep the container
// creation separate so a failure here cannot claim a slot.
async function prepareContainer(item) {
  let c;
  if (item.kind==='carousel') {
    const children=[];
    for (const image_url of item.mediaUrls) {
      const child=await graphPost(IG_ID+'/media',{image_url,is_carousel_item:'true'});
      await waitForContainerReady(child.id,90000);
      children.push(child.id);
    }
    c=await graphPost(IG_ID+'/media',{media_type:'CAROUSEL',children:children.join(','),caption:item.caption});
  } else {
    const file=item.kind==='reel'?{media_type:'REELS',video_url:item.mediaUrls[0],share_to_feed:'true'}:{image_url:item.mediaUrls[0]};
    c=await graphPost(IG_ID+'/media',{...file,caption:item.caption});
  }
  await waitForContainerReady(c.id,item.kind==='reel'?180000:90000);
  return c.id;
}

function recordAttempt(history,queue,entry) {
  const idx=history.findIndex(row=>row.id===entry.id);
  if(idx===-1)history.push(entry);else history[idx]=entry;
  writeJson(HISTORY_FILE,history);
  const item=queue.find(p=>p.id===entry.id);
  if(!item)return;
  if(entry.status==='rejected'){
    Object.assign(item,{status:'pending',slot:null,slotDate:null,runId:null,trigger:null,attemptedAt:null,storyStatus:null});
  }else{
    const fields=['status','slot','slotDate','runId','trigger','attemptedAt','publishedAt','externalMediaId','permalink','storyMediaId','storyStatus','recovered'];
    for(const key of fields)item[key]=entry[key]??null;
  }
  writeJson(QUEUE_FILE,queue);
}

async function persistReservation(){
  if(process.env.GITHUB_ACTIONS!=='true')return;
  // A fast-forward push is also a final compare-and-set after preparing the
  // containers. An interrupted runner leaves a reservation, never a retry.
  const files=['cola_nube.json','historial_publicados.json'];
  try {
    await execFileAsync('git',['-c','user.name=Tinta en Pausa Bot','-c','user.email=bot@tinta-en-pausa.local','commit','--only','-m','Reservar el envío antes de contactar con Instagram','--',...files],{timeout:15000});
    await execFileAsync('git',['push','origin','HEAD:main'],{timeout:30000});
  } catch {
    // If the commit itself failed, the always() step must not push a false hold.
    await execFileAsync('git',['restore','--source=HEAD','--staged','--worktree','--',...files],{timeout:10000}).catch(()=>{});
    throw Error('No se pudo guardar la reserva en la nube. No se solicitó la publicación.');
  }
}
function captionKey(caption){return itemDigest(comparable(caption))}
function confirmationCandidate(entry,feed,known){
  const start=Date.parse(entry.attemptedAt);
  if(!Number.isFinite(start)||!Array.isArray(feed))return;
  const expected={carousel:'CAROUSEL_ALBUM',single:'IMAGE',reel:'VIDEO'}[entry.kind];
  const possible=feed.filter(m=>m.id&&(!m.media_type||m.media_type===expected)&&captionKey(m.caption)===entry.captionKey&&
    Date.parse(m.timestamp)>=start-5000&&Date.parse(m.timestamp)<=start+180000&&Date.parse(m.timestamp)<=Date.now()+5000);
  if(possible.length!==1||known.has(String(possible[0].id))||entry.seen?.includes(itemDigest(String(possible[0].id))))return;
  return possible[0];
}
function confirmEntry(entry,media,recovered=false){
  entry.status='published';
  entry.externalMediaId=String(media.id);
  entry.publishedAt=recovered?new Date(media.timestamp).toISOString():new Date().toISOString();
  entry.permalink=media.permalink||null;
  entry.recovered=recovered;
  entry.seen=null;
}
async function readFeed(){
  const feed=await graphGet(IG_ID+'/media',{fields:'id,caption,permalink,timestamp,media_type',limit:'24'});
  if(!Array.isArray(feed.data))throw Error('No se pudo comprobar el historial de Instagram.');
  return feed.data;
}
async function reconcile(history,queue,focus){
  const pending=history.filter(h=>h.status==='confirming'&&!h.externalMediaId&&
    (focus?h===focus:Date.now()-Date.parse(h.attemptedAt)<48*3600000));
  if(!pending.length)return;
  const feed=await readFeed().catch(()=>null);
  if(!feed)return;
  const known=new Set([...queue,...history].filter(p=>p.externalMediaId).map(p=>String(p.externalMediaId)));
  const matches=pending.map(h=>[h,confirmationCandidate(h,feed,known)]).filter(([,m])=>m);
  for(const [entry,m] of matches){
    if(matches.filter(([,x])=>x.id===m.id).length!==1)continue;
    const queued=queue.find(p=>p.id===entry.id);
    if(queued&&captionKey(queued.caption)!==entry.captionKey)continue;
    confirmEntry(entry,m,true);
    if(!focus&&entry.storyStatus==='waiting')entry.storyStatus='skipped';
    recordAttempt(history,queue,entry);
    console.log('[COMPROBANTE RECUPERADO]',entry.id);
  }
}
async function publishLiveToInstagram(item,entry,history,queue,seen,beforeSend){
  const container=await prepareContainer(item);
  beforeSend();
  const save=()=>recordAttempt(history,queue,entry);
  Object.assign(entry,{status:'confirming',attemptedAt:new Date().toISOString(),captionKey:captionKey(item.caption),
    seen:seen.filter(m=>m.id).map(m=>itemDigest(String(m.id))),storyStatus:item.storyUrl?'waiting':'none'});
  save();
  await persistReservation();
  let pub;
  try{
    pub=await graphPost(IG_ID+'/media_publish',{creation_id:container});
  }catch(err){
    if(err.rejected){
      entry.status='rejected';entry.storyStatus='skipped';entry.seen=null;save();
      throw err;
    }
  }
  if(pub?.id)confirmEntry(entry,pub);
  else {
    // Never resend a POST after a timeout, a 5xx, malformed JSON or a missing ID.
    for(const delay of [2000,5000,10000]){
      await sleep(delay);
      await reconcile(history,queue,entry);
      if(entry.externalMediaId)break;
    }
    if(!entry.externalMediaId)throw Error('Instagram no confirmó el envío. La pieza queda en verificación sin reenviar.');
  }
  save();
  if(!entry.permalink){
    const info=await graphGet(entry.externalMediaId,{fields:'permalink'}).catch(()=>null);
    if(info?.permalink){entry.permalink=info.permalink;save()}
  }
  if(!item.storyUrl)return;
  try{
    const sc=await graphPost(IG_ID+'/media',{media_type:'STORIES',image_url:item.storyUrl});
    await waitForContainerReady(sc.id,90000);
    entry.storyStatus='confirming';
    save();
    const sp=await graphPost(IG_ID+'/media_publish',{creation_id:sc.id});
    if(sp?.id){entry.storyMediaId=String(sp.id);entry.storyStatus='published'}
  }catch(err){
    if(entry.storyStatus!=='confirming'||err.rejected)entry.storyStatus='failed';
  }
  save();
  if(!entry.storyMediaId)console.warn('[HISTORIA]',entry.storyStatus,'· Se conserva el comprobante de la publicación.');
}

async function main() {
  const automaticCron = process.env.GITHUB_EVENT_NAME === 'schedule';
  const recoveryDate = process.env.TINTA_RECOVERY_DATE || '';
  const rawId = process.env.REQUESTED_POST_ID?.trim() || '';
  const standby = standbyRequest(rawId, process.env.GITHUB_EVENT_NAME, SLOT_OVERRIDE, Date.now());
  if(standby?.early&&Date.now()<standby.due){
    console.log('[PREPARACIÓN] Turno reservado. Se espera la hora prevista.');
    await sleep(standby.due-Date.now());
    if(Date.now()<standby.due)throw Error('La hora de publicación aún no llega.');
    standbyRequest(rawId,process.env.GITHUB_EVENT_NAME,SLOT_OVERRIDE,Date.now());
  }
  const automatic = automaticCron || Boolean(recoveryDate) || !!standby;
  const trigger = automaticCron ? readJsonSafe(process.env.GITHUB_EVENT_PATH || '', {}) : {};
  if (automaticCron && !Object.hasOwn(SCHEDULE_SLOTS,trigger.schedule)) throw Error('Horario de origen desconocido.');
  const slot = SCHEDULE_SLOTS[trigger.schedule] || detectMexicoSlot();
  const slotDate = automaticSlotDate(new Date(), slot, automaticCron);
  // Do not let a very late trigger take the next slot or publish two posts in a row.
  const endOfWindow=slotStart(slotDate,slot)+({morning:405,midday:420,night:615}[slot]-45)*60000;
  if(automaticCron&&Date.now()>=endOfWindow){
    console.log('[TURNO VENCIDO] Se protege la siguiente salida.');
    return;
  }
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
  if(!Array.isArray(queue)||!Array.isArray(history))throw Error('Cola o historial incorrecto.');
  if(!DRY_RUN)await reconcile(history,queue);
  const request=manualRequest(standby?'':rawId);
  const requestedId=request.id;
  if (requestedId && (automatic || FORCE_GENERATE)) {
    throw new Error('La publicación inmediata requiere un ID y una ejecución manual específica.');
  }
  if (!requestedId && !DRY_RUN && alreadyPublishedSlot([...history,...queue], slot, slotDate)) {
    if(history.some(h=>h.status==='confirming'&&h.slot===slot&&h.slotDate===slotDate))throw Error('Turno en verificación. Se bloqueó el reenvío.');
    console.log(`[TURNO YA ATENDIDO] ${slotDate} · ${slot}`);
    return;
  }

  const publishedIds = new Set(history.filter((x) => x.externalMediaId).map((x) => x.id));
  let selectedItem = null;
  if (requestedId) {
    selectedItem = queue.find((x) => x.id === requestedId);
    if([...history,...queue].some(p=>p.id===requestedId&&p.status==='confirming'))throw Error('En verificación. Se bloqueó el reenvío.');
    if (publishedIds.has(requestedId) || selectedItem?.externalMediaId || selectedItem?.status === 'published') {
      console.log(`[YA PUBLICADO] ${requestedId}`);
      return;
    }
    if (queue.filter(x=>x.id===requestedId).length!==1||request.digest&&request.digest!==itemDigest(selectedItem))throw Error('Cambió la versión solicitada.');
    if (!selectedItem || selectedItem.status !== 'pending') {
      throw new Error(`La pieza solicitada no está disponible: ${requestedId}`);
    }
  } else if (!FORCE_GENERATE) {
    selectedItem = selectPending(queue, history, slot, standby);
  }

  // A read-only exercise of the early path against the real first item.
  // The virtual time never leaves this dry-run block.
  if(DRY_RUN&&!rawId&&!FORCE_GENERATE&&selectedItem){
    const due=slotStart(slotDate,slot);
    const ticket=['turno-v3',slotDate,slot,selectedItem.id,itemDigest(selectedItem)].join(':');
    for(const clock of [due-300000,due]){
      const check=standbyRequest(ticket,'workflow_dispatch',slot,clock);
      if(check.due!==due||selectPending(queue,history,slot,check)!==selectedItem)throw Error('El ensayo no coincide con la cola.');
    }
    console.log('[SIMULACRO] Preparación anticipada y selección de turno verificadas.');
  }
  const fromQueue = Boolean(selectedItem);
  if (!selectedItem) {
    console.log('[Modo Infinito 24/7] Generando pieza nueva automáticamente en el runner...');
    selectedItem = await generateAutonomousCloudPost(slot, history, queue);
  } else {
    console.log(`[Cola 24/7] Seleccionada pieza pendiente: ${selectedItem.id} | ${selectedItem.title} (${selectedItem.kind})`);
  }

  validateItem(selectedItem);
  if(history.some(h=>h.status==='confirming'&&h.captionKey===captionKey(selectedItem.caption)))throw Error('Ya hay una publicación con ese texto en verificación.');
  let seen=[];
  if (!DRY_RUN||fromQueue) {
    const urls=[...selectedItem.mediaUrls, ...(selectedItem.storyUrl?[selectedItem.storyUrl]:[])];
    const files=await Promise.all(urls.map(async (url,i)=>{
      // Read and validate the actual images before contacting the publishing API.
      if(selectedItem.kind!=='carousel'||!/[.]jpe?g$/i.test(url))return readWithBackoff(url,{method:'HEAD',redirect:'follow'});
      const r=await readWithBackoff(url,{method:'GET',redirect:'follow'});
      if(!r.ok||Number(r.headers.get('Content-Length'))>2500000)throw Error('Imagen no disponible en la página '+(i+1));
      const bytes=new Uint8Array(await r.arrayBuffer());
      const digest=createHash('sha256').update(bytes).digest('hex');
      if(!inspectJpeg(url,bytes,i,url===selectedItem.storyUrl,digest))throw Error('La página '+(i+1)+' no pasa el control de imagen.');
      return r;
    }));
    if(files.some(result=>!result.ok || result.headers.get('Content-Length')==='0')) {
      throw Error('Falta un archivo de la pieza. Se conserva en la cola.');
    }
    console.log('[ARCHIVOS]',files.length,'accesibles');
    seen=await verifyRecentFeed(selectedItem, standby);
    if(automaticCron&&seen.some(m=>!Number.isFinite(Date.parse(m.timestamp))||Date.now()-Date.parse(m.timestamp)<45*60000)){
      console.log('[PAUSA] Ya hay una publicación reciente.');
      return;
    }
  }
  // Check main again after rendering and downloads. Do not publish an obsolete checkout.
  if (process.env.GITHUB_ACTIONS==='true') {
    const local=String((await execFileAsync('git',['rev-parse','HEAD'])).stdout).trim();
    const current=await readWithBackoff('https://api.github.com/repos/'+GITHUB_REPO+'/git/ref/heads/main',
      {headers:{Authorization:'Bearer '+GITHUB_TOKEN,Accept:'application/vnd.github+json'},redirect:'error'});
    if(!current.ok||(await current.json()).object?.sha!==local)throw Error('La cola cambió antes de enviar. Revisa la actividad.');
  }
  if (DRY_RUN) {
    console.log(`[DRY_RUN EXITOSO] Listo para publicar automáticamente en @${acct.username}: "${selectedItem.title}"`);
    return;
  }

  const entry = {
    id: selectedItem.id, quoteId: selectedItem.quoteId || null,
    title: selectedItem.title, author: selectedItem.author, kind: selectedItem.kind,
    slot: requestedId ? 'immediate' : slot, slotDate,
    generatedInCloud: Boolean(selectedItem.generatedInCloud),
    ...(!fromQueue ? {caption:selectedItem.caption,mediaUrls:selectedItem.mediaUrls,storyUrl:selectedItem.storyUrl} : {}),
    ...(selectedItem.editorialDesign ? {editorialDesign:selectedItem.editorialDesign} : {}),
    trigger: standby ? 'standby' : automaticCron ? 'schedule' : 'manual',
    runId: process.env.GITHUB_RUN_ID || null,
    externalMediaId: null, storyMediaId:null, permalink:null, publishedAt:null,
  };
  await publishLiveToInstagram(selectedItem,entry,history,queue,seen,()=>{
    if(automaticCron&&Date.now()>=endOfWindow)throw Error('El turno venció durante la preparación.');
    if(standby){
      standbyRequest(rawId,process.env.GITHUB_EVENT_NAME,slot,Date.now());
      if(Date.now()<standby.due)throw Error('Turno prematuro.');
    }
  });
  console.log('[PUBLICADO LIVE]',entry.trigger,entry.slotDate,entry.slot,entry.externalMediaId,entry.permalink || 'sin enlace');
}


main().catch((err) => {
  console.error('[ERROR AUTOPILOTO 24/7]', err instanceof SyntaxError?'Respuesta o archivo no válido.':err.message);
  process.exit(1);
});
