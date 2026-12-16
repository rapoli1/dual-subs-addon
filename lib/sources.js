'use strict';

const { TTLCache } = require('./cache');
const { parseSubtitles, decodeSubtitleBuffer, unzipEntries } = require('./subs');

const UA = 'DualSubsJpEn/1.0 (addon personal para Nuvio/Stremio)';
const HOUR = 3600 * 1000;

const titleCache = new TTLCache(200);
const dirCache = new TTLCache(50);
const osSearchCache = new TTLCache(100);
const osFileCache = new TTLCache(100);

async function fetchWithTimeout(url, opts = {}, ms = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, opts) {
  const res = await fetchWithTimeout(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
  return res.text();
}

async function fetchBuffer(url, opts) {
  const res = await fetchWithTimeout(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Títulos: Cinemeta (nombre EN) + AniList (romaji / nativo) para poder
// encontrar la carpeta de Kitsunekko, que suele usar el título en romaji.
// ---------------------------------------------------------------------------

function normalizeName(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function getTitles(type, imdbId) {
  const key = `titles|${type}|${imdbId}`;
  const cached = titleCache.get(key);
  if (cached) return cached;

  const titles = [];
  let cinemetaName = null;
  try {
    const json = JSON.parse(
      await fetchText(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`)
    );
    cinemetaName = json && json.meta && json.meta.name;
    if (cinemetaName) titles.push(cinemetaName);
  } catch {
    // Sin Cinemeta seguimos: Kitsunekko no podrá buscar, OpenSubtitles sí.
  }

  if (cinemetaName) {
    try {
      // Timeout corto a propósito: AniList es solo un extra para conseguir
      // el título en romaji; si tarda, se sigue sin él.
      const res = await fetchWithTimeout(
        'https://graphql.anilist.co',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query:
              'query ($search: String) { Media(search: $search, type: ANIME) { title { romaji english native } } }',
            variables: { search: cinemetaName },
          }),
        },
        6000
      );
      if (res.ok) {
        const json = await res.json();
        const t = json && json.data && json.data.Media && json.data.Media.title;
        if (t) {
          if (t.romaji) titles.push(t.romaji);
          if (t.native) titles.push(t.native);
          if (t.english) titles.push(t.english);
        }
      }
    } catch {
      // AniList es un extra; si falla, se busca con el nombre de Cinemeta.
    }
  }

  // Variantes sin subtítulo tras ":" y sin sufijos de temporada.
  const variants = [];
  for (const t of titles) {
    const beforeColon = t.split(':')[0].trim();
    if (beforeColon && beforeColon !== t) variants.push(beforeColon);
  }
  const all = [...new Set([...titles, ...variants].filter(Boolean))];
  titleCache.set(key, all, 24 * HOUR);
  return all;
}

// ---------------------------------------------------------------------------
// Kitsunekko (sin llave): listados HTML por idioma, carpetas por serie.
// ---------------------------------------------------------------------------

const KK_BASE = 'https://kitsunekko.net';
// Verificado el 2026-12-16: Kitsunekko ya solo aloja japonés (y zh/ko);
// su antiguo directorio en inglés devuelve 302 a la portada. El EN/ES sale
// de OpenSubtitles y por tanto necesita la llave gratuita.
const KK_DIRS = { ja: 'japanese' };

async function kkListRoot(langDir) {
  const key = `kk-root|${langDir}`;
  const cached = dirCache.get(key);
  if (cached) return cached;
  const html = await fetchText(
    `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(`subtitles/${langDir}/`)}`
  );
  const folders = [];
  const re = /href="\/dirlist\.php\?dir=subtitles%2F[a-z]+%2F([^"]+?)%2F"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = decodeURIComponent(m[1].replace(/\+/g, ' '));
    if (name) folders.push(name);
  }
  dirCache.set(key, folders, 1 * HOUR);
  return folders;
}

function scoreFolder(folderNorm, candidateNorm) {
  if (!folderNorm || !candidateNorm) return 0;
  if (folderNorm === candidateNorm) return 100;
  // Quita sufijos de temporada de la carpeta ("... 2nd season", "... season 2").
  const stripped = folderNorm
    .replace(/\s+(season\s*\d+|\d+(st|nd|rd|th)\s+season|cour\s*\d+)$/i, '')
    .trim();
  if (stripped === candidateNorm) return 95;
  if (folderNorm.startsWith(candidateNorm + ' ') || candidateNorm.startsWith(folderNorm + ' ')) {
    return 70;
  }
  // Solape de tokens: "frieren" calza con la carpeta "sousou no frieren"
  // aunque no tengamos el romaji completo. Exige un token distintivo (≥4)
  // para no calzar con palabras genéricas cortas.
  const folderTokens = new Set(folderNorm.split(' '));
  const candTokens = candidateNorm.split(' ').filter(Boolean);
  if (
    candTokens.length &&
    candTokens.every((t) => folderTokens.has(t)) &&
    candTokens.some((t) => t.length >= 4)
  ) {
    return 65;
  }
  const candSet = new Set(candTokens);
  const fToks = folderNorm.split(' ').filter(Boolean);
  if (
    fToks.length &&
    fToks.every((t) => candSet.has(t)) &&
    fToks.some((t) => t.length >= 4)
  ) {
    return 60;
  }
  return 0;
}

async function kkFindFolder(langDir, titles) {
  const folders = await kkListRoot(langDir);
  let best = null;
  for (const folder of folders) {
    const fn = normalizeName(folder);
    for (const t of titles) {
      const score = scoreFolder(fn, normalizeName(t));
      if (score && (!best || score > best.score)) best = { folder, score };
    }
  }
  return best ? best.folder : null;
}

async function kkListFolder(langDir, folder) {
  const key = `kk-dir|${langDir}|${folder}`;
  const cached = dirCache.get(key);
  if (cached) return cached;
  const dirPath = `subtitles/${langDir}/${folder}/`;
  const html = await fetchText(
    `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(dirPath)}`
  );
  const files = [];
  const subdirs = [];
  const re = /href="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const href = m[1];
    if (href.startsWith('subtitles/')) {
      const name = href.split('/').pop();
      files.push({ name, url: `${KK_BASE}/${encodeURI(href)}` });
    } else if (href.includes('dirlist.php?dir=')) {
      const sub = decodeURIComponent(
        href.split('dir=')[1] || ''
      );
      // Solo subcarpetas directas de esta carpeta (p. ej. temporadas).
      if (sub.startsWith(dirPath) && sub !== dirPath && sub.endsWith('/')) {
        const name = sub.slice(dirPath.length).replace(/\/$/, '');
        if (name && !name.includes('/')) subdirs.push({ name, dir: sub });
      }
    }
  }
  const result = { files, subdirs };
  dirCache.set(key, result, 1 * HOUR);
  return result;
}

const SUB_EXT = /\.(srt|ass|ssa|vtt)$/i;
const ARCHIVE_EXT = /\.(zip)$/i;
const RAR_EXT = /\.rar$/i;

function episodeScore(name, season, episode) {
  const n = name.toLowerCase();
  if (RAR_EXT.test(n)) return -1;
  let score = -1;
  if (episode === null || episode === undefined) {
    // Película: cualquier archivo de subtítulo sirve.
    if (SUB_EXT.test(n)) score = 50;
    else if (ARCHIVE_EXT.test(n)) score = 30;
  } else {
    const e = Number(episode);
    const s = season === null || season === undefined ? null : Number(season);
    const sxe = /s(\d{1,2})e(\d{1,3})/.exec(n);
    if (sxe) {
      if (Number(sxe[2]) === e && (s === null || Number(sxe[1]) === s)) score = 100;
      else if (Number(sxe[2]) === e) score = 55;
    }
    if (score < 80) {
      const pats = [
        new RegExp(`[-_\\s\\[]ep?\\s?${pad2(e)}(?=\\D|$)`), // - 05, [05], EP05, E05
        new RegExp(`[-_\\s]${pad2(e)}\\s*\\(`), // " 05 (..."
        new RegExp(`^${pad2(e)}(?=\\D)`), // "05...." al inicio
        new RegExp(`[-_\\s]${pad2(e)}\\.(srt|ass|ssa|vtt|zip)$`), // "... - 05.srt"
      ];
      for (const p of pats) {
        if (p.test(n)) {
          score = Math.max(score, 78);
          break;
        }
      }
    }
    if (score >= 0 && ARCHIVE_EXT.test(n)) score -= 5; // prefiere archivo directo
  }
  return score;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pickBestFile(files, season, episode) {
  let best = null;
  for (const f of files) {
    const score = episodeScore(f.name, season, episode);
    if (score >= 0 && (!best || score > best.score)) best = { ...f, score };
  }
  return best;
}

async function kkFetchCues(langDir, titles, season, episode) {
  const folder = await kkFindFolder(langDir, titles);
  if (!folder) return null;
  const { files, subdirs } = await kkListFolder(langDir, folder);
  let allFiles = [...files];
  // Un nivel de subcarpetas (temporadas sueltas).
  for (const sd of subdirs.slice(0, 6)) {
    try {
      const html = await fetchText(
        `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(sd.dir)}`
      );
      const re = /href="(subtitles\/[^"]+)"/g;
      let m;
      while ((m = re.exec(html)) !== null) {
        allFiles.push({
          name: m[1].split('/').pop(),
          url: `${KK_BASE}/${encodeURI(m[1])}`,
        });
      }
    } catch {
      // Subcarpeta ilegible: se ignora.
    }
  }
  const pick = pickBestFile(allFiles, season, episode);
  if (!pick) return null;
  return fileToCues(pick, season, episode);
}

async function fileToCues(file, season, episode) {
  const buf = await fetchBuffer(file.url);
  if (ARCHIVE_EXT.test(file.name)) {
    const entries = unzipEntries(buf);
    const inner = [...entries.entries()]
      .filter(([name]) => SUB_EXT.test(name) && !name.startsWith('__MACOSX'))
      .map(([name, data]) => ({ name: name.split('/').pop(), data }));
    if (!inner.length) return null;
    // Dentro del zip se elige por el mismo criterio de episodio usando el
    // nombre interno; si nada calza, el archivo más grande (suele ser el bueno).
    let chosen = null;
    let bestScore = -1;
    for (const f of inner) {
      const s = episodeScore(f.name, season, episode);
      if (s > bestScore) {
        bestScore = s;
        chosen = f;
      }
    }
    if (!chosen || bestScore < 0) {
      chosen = inner.sort((a, b) => b.data.length - a.data.length)[0];
    }
    return parseSubtitles(decodeSubtitleBuffer(chosen.data), chosen.name);
  }
  return parseSubtitles(decodeSubtitleBuffer(buf), file.name);
}

// ---------------------------------------------------------------------------
// OpenSubtitles (solo si hay OPENSUBTITLES_API_KEY en el entorno)
// ---------------------------------------------------------------------------

const OS_BASE = 'https://api.opensubtitles.com/api/v1';

function osEnabled() {
  return Boolean(process.env.OPENSUBTITLES_API_KEY);
}

async function osFindFileId(lang, imdbId, season, episode) {
  const numId = String(imdbId).replace(/^tt/, '');
  const params = new URLSearchParams({
    imdb_id: numId,
    languages: lang,
    order_by: 'download_count',
    order_direction: 'desc',
  });
  if (season !== null && season !== undefined) params.set('season_number', String(season));
  if (episode !== null && episode !== undefined) params.set('episode_number', String(episode));
  const key = `os-search|${params.toString()}`;
  const cached = osSearchCache.get(key);
  if (cached !== undefined) return cached;

  let fileId = null;
  try {
    const res = await fetchWithTimeout(`${OS_BASE}/subtitles?${params}`, {
      headers: {
        'Api-Key': process.env.OPENSUBTITLES_API_KEY,
        Accept: 'application/json',
      },
    });
    if (res.ok) {
      const json = await res.json();
      const items = (json.data || []).filter(
        (d) => d.attributes && d.attributes.files && d.attributes.files.length
      );
      if (items.length) fileId = items[0].attributes.files[0].file_id;
    }
  } catch {
    // Sin red o API caída: se degrada a null.
  }
  osSearchCache.set(key, fileId, 6 * HOUR);
  return fileId;
}

async function osFetchCues(lang, imdbId, season, episode) {
  const fileId = await osFindFileId(lang, imdbId, season, episode);
  if (!fileId) return null;
  const cacheKey = `os-file|${fileId}`;
  const cached = osFileCache.get(cacheKey);
  if (cached) return parseSubtitles(cached, 'os.srt');

  const res = await fetchWithTimeout(`${OS_BASE}/download`, {
    method: 'POST',
    headers: {
      'Api-Key': process.env.OPENSUBTITLES_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ file_id: fileId }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  if (!json.link) return null;
  const buf = await fetchBuffer(json.link);
  const text = decodeSubtitleBuffer(buf);
  osFileCache.set(cacheKey, text, 24 * HOUR);
  return parseSubtitles(text, json.file_name || 'os.srt');
}

// ---------------------------------------------------------------------------
// Entrada principal: busca un idioma con el mejor orden de fuentes.
// Kitsunekko primero (sin cuota); OpenSubtitles como respaldo con llave.
// ---------------------------------------------------------------------------

async function findSubtitle(lang, ctx) {
  const { type, imdbId, season, episode } = ctx;
  const kkDir = KK_DIRS[lang];
  if (kkDir) {
    try {
      const titles = await getTitles(type, imdbId);
      if (titles.length) {
        const cues = await kkFetchCues(kkDir, titles, season, episode);
        if (cues && cues.length) return { cues, source: 'kitsunekko' };
      }
    } catch {
      // Kitsunekko caído o sin la serie: se intenta la siguiente fuente.
    }
  }
  if (osEnabled()) {
    try {
      const cues = await osFetchCues(lang, imdbId, season, episode);
      if (cues && cues.length) return { cues, source: 'opensubtitles' };
    } catch {
      // Igual: degradar con elegancia.
    }
  }
  return null;
}

module.exports = { findSubtitle, getTitles, osEnabled };
