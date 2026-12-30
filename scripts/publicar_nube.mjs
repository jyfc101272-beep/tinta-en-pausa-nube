#!/usr/bin/env node
/**
 * Motor Autónomo 24/7 en la Nube para @tinta.enpausa
 * - Prioridad 1: Publica la siguiente pieza pendiente de `cola_nube.json` según la ventana (morning/midday/night).
 * - Prioridad 2 (Modo Infinito): Si `cola_nube.json` se vacía, genera y renderiza automáticamente un
 *   carrusel filosófico profundo de 6 slides (4:5) o un Reel nocturno atmosférico con piano (9:16)
 *   usando Chrome + FFmpeg preinstalados en GitHub Actions, lo sube al Release y lo publica vía Meta Graph API v22.0.
 */

import fs from 'node:fs';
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
const DOSSIERS_FILE = path.join(ROOT, 'data/dossiers_filosoficos.json');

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
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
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

function normalizeKey(str = '') {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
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

async function graphPost(endpoint, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') body.set(k, String(v));
  }
  body.set('access_token', META_TOKEN);
  const res = await fetch(`${GRAPH_BASE}/${endpoint}`, { method: 'POST', body });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(`Meta Graph POST /${endpoint} error (${res.status}): ${JSON.stringify(data.error || data)}`);
  }
  return data;
}

async function graphGet(endpoint, query = {}) {
  const qs = new URLSearchParams({ ...query, access_token: META_TOKEN });
  const res = await fetch(`${GRAPH_BASE}/${endpoint}?${qs.toString()}`);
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
    const code = st.status_code || 'FINISHED';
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
  const isDark = theme === 'nocturna';
  const bg = isDark ? '#161514' : '#F4EFE6';
  const fg = isDark ? '#F5F2EB' : '#161514';
  const muted = isDark ? '#C8BFA8' : '#4A4640';
  const border = isDark ? 'rgba(200,191,168,0.22)' : 'rgba(22,21,20,0.14)';
  const fontSize = isStory ? 56 : heading ? 50 : 46;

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
    font-family: 'Inter', sans-serif; font-size: 16px;
    letter-spacing: 0.28em; text-transform: uppercase; color: ${muted};
  }
  .center {
    display: flex; flex-direction: column; gap: 30px;
    justify-content: center; flex: 1; padding: 28px 0;
  }
  .heading {
    font-family: 'Instrument Serif', 'Cormorant Garamond', serif;
    font-size: ${Math.round(fontSize * 1.24)}px; line-height: 1.15; font-weight: 400;
  }
  .body {
    font-family: 'EB Garamond', 'Cormorant Garamond', serif;
    font-size: ${fontSize}px; line-height: 1.38; font-weight: 400;
    white-space: pre-line;
  }
  .body em, .heading em { font-style: italic; color: ${isDark ? '#C8BFA8' : '#3E3830'}; }
  .meta {
    margin-top: 12px; padding-top: 22px; border-top: 1px solid ${border};
    font-family: 'Inter', sans-serif; font-size: 18px;
    letter-spacing: 0.16em; text-transform: uppercase; color: ${muted};
  }
  .meta .work {
    display: block; margin-top: 8px; font-family: 'EB Garamond', serif;
    font-size: 26px; letter-spacing: 0.02em; text-transform: none; font-style: italic;
    opacity: 0.85;
  }
  .bottom {
    display: flex; justify-content: space-between; align-items: center;
    font-family: 'Inter', sans-serif; font-size: 16px;
    letter-spacing: 0.28em; text-transform: uppercase; color: ${muted}; opacity: 0.78;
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
async function generateAutonomousCloudPost(slot, history) {
  const quotes = readJsonSafe(QUOTES_FILE, []);
  const dossiers = readJsonSafe(DOSSIERS_FILE, {});
  if (!Array.isArray(quotes) || !quotes.length || quotes.some((entry) =>
    !Number.isSafeInteger(entry?.id) ||
    !['text', 'author', 'work', 'original', 'ref', 'translation', 'source'].every(
      (field) => typeof entry[field] === 'string' && entry[field].trim(),
    ) ||
    !entry.source.startsWith('https://www.gutenberg.org/'))) {
    throw new Error('Falta un corpus cotejado válido en data/codex-corpus.json.');
  }

  const codexHistory = history.filter(({ quoteId }) => String(quoteId).startsWith('codex:'));
  const usedQuoteIds = new Set(codexHistory.map(({ quoteId }) => quoteId));
  const quote = quotes.find(({ id }) => !usedQuoteIds.has(`codex:${id}`)) ||
    quotes[codexHistory.length % quotes.length];
  const quoteWork = `${quote.work} · ${quote.ref}`;
  const sourceLine = `Fuente · ${quote.author}, ${quoteWork} · ${quote.translation} · ${quote.source}`;

  const dossierKey = normalizeKey(quote.author);
  const dossier = dossiers[dossierKey] || {
    school: 'Filosofía y literatura clásica',
    keyConcept: 'Pensar despacio frente al ruido',
    schoolExplanation: `La obra de ${quote.author} recuerda que detenerse a examinar la propia conciencia es un acto de *lucidez silenciosa*.`,
    historicalContext: `Publicado en «${quote.work}»${quote.year ? ` (${quote.year})` : ''}, una lectura que sigue dialogando con nuestra época.`,
    furtherReading: `«${quote.work}» de ${quote.author}.`,
    modernLens: `Hoy vivimos rodeados de respuestas instantáneas; volver a ${quote.author} devuelve peso a las preguntas verdaderas.`,
  };

  const tmpDir = path.join(ROOT, '.tmp_cloud_gen');
  fs.mkdirSync(tmpDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const stamp = Date.now().toString(36);
  const makeReel = slot === 'night';
  const theme = slot === 'night' ? 'nocturna' : 'papel';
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
          eyebrow: `PAUSA NOCTURNA · ${dossier.school.slice(0, 28)}`,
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
      await page.evaluate(() => document.fonts.ready);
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
        {
          eyebrow: `${dossier.school.slice(0, 34)} · ARCHIVO`,
          heading: `Lo que casi nadie lee detrás de esta frase de *${quote.author}*.`,
          body: `${dossier.keyConcept}. Un archivo en 6 páginas para leer despacio.`,
          author: quote.author,
          work: quoteWork,
        },
        {
          eyebrow: 'LA CITA EXACTA',
          heading: '',
          body: `«${quote.text}»`,
          author: quote.author,
          work: quoteWork,
        },
        {
          eyebrow: 'CORRIENTE FILOSÓFICA',
          heading: '',
          body: dossier.schoolExplanation,
          author: '',
          work: '',
        },
        {
          eyebrow: 'CONTEXTO DE LA OBRA',
          heading: '',
          body: dossier.historicalContext,
          author: '',
          work: '',
        },
        {
          eyebrow: 'POR QUÉ IMPORTA HOY',
          heading: '',
          body: dossier.modernLens,
          author: '',
          work: '',
        },
        {
          eyebrow: 'NOTA AL MARGEN · QUÉ LEER',
          heading: '',
          body: `Guarda este archivo para volver cuando regrese el ruido.\n\nPor dónde empezar: *${dossier.furtherReading}*`,
          author: '@tinta.enpausa',
          work: 'Un archivo para pensar despacio',
        },
      ];

      const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
      for (let i = 0; i < slides.length; i++) {
        const s = slides[i];
        await page.setContent(
          buildEditorialSlideHtml({
            width: 1080,
            height: 1350,
            theme: i % 2 === 1 && theme === 'papel' ? 'nocturna' : theme,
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
        await page.evaluate(() => document.fonts.ready);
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
        body: `«${quote.text.slice(0, 140)}${quote.text.length > 140 ? '…' : ''}»`,
        author: quote.work,
        work: 'Toca para leer el archivo completo',
        slideIndex: 1,
        totalSlides: 1,
        isStory: true,
      }),
      { waitUntil: 'networkidle' },
    );
    await storyPage.evaluate(() => document.fonts.ready);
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

  const caption = `«${quote.text}»\n— ${quote.author}, ${quote.work}${quote.year ? ` (${quote.year})` : ''}.\n\n${dossier.modernLens}\n\nSi quieres seguir leyendo: ${dossier.furtherReading}\n\nGuárdalo para cuando vuelva el ruido.\n\n${sourceLine}\n\n#filosofia #literaturaclasica #pensardespacio #lecturas #tintaenpausa #estoicismo`;

  return {
    id: `auto-${stamp}`,
    quoteId: `codex:${quote.id}`,
    title: `${quote.author} — ${makeReel ? 'Reel Pausa Nocturna' : 'Carrusel Filosófico (6 slides)'}`,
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

async function publishLiveToInstagram(item) {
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

  let permalink = null;
  try {
    const info = await graphGet(publishedMediaId, { fields: 'permalink' });
    permalink = info.permalink || null;
  } catch {
    // Non-fatal
  }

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
  const automatic = automaticCron || Boolean(recoveryDate);
  const trigger = automaticCron ? readJsonSafe(process.env.GITHUB_EVENT_PATH || '', {}) : {};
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
  console.log(`[Meta API OK] Cuenta conectada: @${acct.username} (posts actuales: ${acct.media_count})`);

  const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
  const history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const requestedId = process.env.REQUESTED_POST_ID?.trim() || '';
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
    if (publishedIds.has(requestedId) || selectedItem?.status === 'published') {
      console.log(`[YA PUBLICADO] ${requestedId}`);
      return;
    }
    if (!selectedItem || selectedItem.status !== 'pending') {
      throw new Error(`La pieza solicitada no está disponible: ${requestedId}`);
    }
  } else if (!FORCE_GENERATE) {
    const pending = queue.filter((x) => x.status === 'pending' && !x.immediateOnly && !publishedIds.has(x.id));
    selectedItem = pending.find((x) => x.preferredSlot === slot) || pending[0] || null;
  }

  const fromQueue = Boolean(selectedItem);
  if (!selectedItem) {
    console.log('[Modo Infinito 24/7] Generando pieza nueva automáticamente en el runner...');
    selectedItem = await generateAutonomousCloudPost(slot, history);
  } else {
    console.log(`[Cola 24/7] Seleccionada pieza pendiente: ${selectedItem.id} | ${selectedItem.title} (${selectedItem.kind})`);
  }

  if (DRY_RUN) {
    // Verify all remote HTTPS Release URLs return 200 OK
    for (const u of selectedItem.mediaUrls) {
      if (u.startsWith('https://')) {
        const head = await fetch(u, { method: 'HEAD', redirect: 'follow' });
        console.log(`[DRY_RUN] Verificación URL (${head.status}): ${u.split('/').pop()}`);
        if (!head.ok) throw new Error(`Asset inaccesible (${head.status}): ${u}`);
      }
    }
    if (selectedItem.storyUrl && selectedItem.storyUrl.startsWith('https://')) {
      const headS = await fetch(selectedItem.storyUrl, { method: 'HEAD', redirect: 'follow' });
      console.log(`[DRY_RUN] Verificación Story 9:16 (${headS.status}): ${selectedItem.storyUrl.split('/').pop()}`);
      if (!headS.ok) throw new Error(`Story inaccesible (${headS.status}): ${selectedItem.storyUrl}`);
    }
    console.log(`[DRY_RUN EXITOSO] Listo para publicar automáticamente en @${acct.username}: "${selectedItem.title}"`);
    return;
  }

  const res = await publishLiveToInstagram(selectedItem);
  const nowIso = new Date().toISOString();
  console.log(`[PUBLICADO LIVE] media_id=${res.publishedMediaId} | permalink=${res.permalink || 'n/a'} | story=${res.storyMediaId || 'omitida'}`);

  if (fromQueue) {
    selectedItem.status = 'published';
    selectedItem.publishedAt = nowIso;
    selectedItem.externalMediaId = res.publishedMediaId;
    selectedItem.permalink = res.permalink;
    selectedItem.storyMediaId = res.storyMediaId;
    writeJson(QUEUE_FILE, queue);
  }

  history.push({
    id: selectedItem.id,
    quoteId: selectedItem.quoteId || null,
    title: selectedItem.title,
    author: selectedItem.author,
    kind: selectedItem.kind,
    slot: requestedId ? 'immediate' : slot,
    slotDate,
    generatedInCloud: Boolean(selectedItem.generatedInCloud),
    externalMediaId: res.publishedMediaId,
    storyMediaId: res.storyMediaId,
    permalink: res.permalink,
    publishedAt: nowIso,
  });
  writeJson(HISTORY_FILE, history);
}

main().catch((err) => {
  console.error('[ERROR AUTOPILOTO 24/7]', err);
  process.exit(1);
});
