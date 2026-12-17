'use strict';

const { TTLCache } = require('./cache');
const { mergeCues, cuesToSrt, alignSecondaryCues } = require('./subs');
const { findSubtitle, osEnabled } = require('./sources');

const MANIFEST = {
  id: 'community.dualsubs.jpen.casero',
  version: '1.1.0',
  name: 'Dual Subs JP+EN (casero)',
  description:
    'Subtítulos duales japonés + inglés/español fusionados en un solo archivo. Soporta IDs de IMDb (tt) y Kitsu (kitsu). Fuentes: Kitsunekko (anime, sin llave), Jimaku (anime en emisión, con JIMAKU_API_KEY) y OpenSubtitles (con OPENSUBTITLES_API_KEY).',
  resources: ['subtitles'],
  types: ['movie', 'series', 'anime'],
  idPrefixes: ['tt', 'kitsu'],
  catalogs: [],
  behaviorHints: { configurable: false },
};

const mergedCache = new TTLCache(60);
const inflight = new Map();
const MERGED_TTL = 6 * 3600 * 1000;
const PARTIAL_TTL = 5 * 60 * 1000;

function send(res, status, body, contentType, cacheControl) {
  const defaultCache = status >= 200 && status < 300 ? 'public, max-age=3600' : 'no-store';
  res.writeHead(status, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': cacheControl || defaultCache,
  });
  res.end(body);
}

function sendJson(res, obj) {
  send(res, 200, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function parseStremioId(type, rawId) {
  // IMDb:  series "tt1234567:1:5" · movie "tt1234567"
  // Kitsu: series/anime "kitsu:49877:7" (o "kitsu:49877:2:7") · movie "kitsu:49877"
  const parts = String(rawId).split(':');
  if (parts[0] === 'kitsu' && parts[1]) {
    const kitsuId = parts[1];
    let season = null;
    let episode = null;
    if (parts.length >= 4) {
      const s = Number(parts[2]);
      const e = Number(parts[3]);
      if (Number.isFinite(s) && Number.isFinite(e)) {
        season = s;
        episode = e;
      }
    } else if (parts.length === 3) {
      const e = Number(parts[2]);
      if (Number.isFinite(e)) episode = e;
    }
    return { imdbId: null, kitsuId, season, episode };
  }

  const imdbId = parts[0];
  let season = null;
  let episode = null;
  if ((type === 'series' || type === 'anime') && parts.length >= 3) {
    const s = Number(parts[1]);
    const e = Number(parts[2]);
    if (Number.isFinite(s) && Number.isFinite(e)) {
      season = s;
      episode = e;
    }
  }
  return { imdbId, kitsuId: null, season, episode };
}

async function buildDualSrt(type, rawId, secondLang) {
  const cacheKey = `merged|${type}|${rawId}|${secondLang}`;
  const cached = mergedCache.get(cacheKey);
  if (cached) return cached;
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);

  const job = (async () => {
    const { imdbId, kitsuId, season, episode } = parseStremioId(type, rawId);
    const ctx = { type, imdbId, kitsuId, season, episode };
    const [jp, second] = await Promise.all([
      findSubtitle('ja', ctx),
      findSubtitle(secondLang, ctx),
    ]);
    if (!jp && !second) return null;
    let cues;
    if (jp && second) {
      const { cues: alignedSecond } = alignSecondaryCues(jp.cues, second.cues);
      cues = mergeCues(jp.cues, alignedSecond);
    } else if (jp) {
      cues = mergeCues(jp.cues, []);
    } else {
      cues = mergeCues([], second.cues);
    }
    const srt = cuesToSrt(cues);
    const isPartial = (!jp || !second) && osEnabled();
    mergedCache.set(cacheKey, srt, isPartial ? PARTIAL_TTL : MERGED_TTL);
    return srt;
  })();

  inflight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inflight.delete(cacheKey);
  }
}

async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    send(res, 204, '', 'text/plain', 'no-store');
    return;
  }

  let url;
  let path;
  try {
    url = new URL(req.url, 'http://localhost');
    path = decodeURIComponent(url.pathname);
    // En Vercel el rewrite manda todo a /api/index.js?path=/...; si el path llega
    // como la ruta de la función, se recupera la ruta original del query o cabecera.
    if (path === '/api/index' || path === '/api/index.js') {
      const qPath = url.searchParams.get('path');
      const matched = req.headers['x-matched-path'];
      const raw =
        qPath ||
        (matched && matched !== '/api/index' && matched !== '/api/index.js' ? matched : '/');
      path = decodeURIComponent(raw.startsWith('/') ? raw : `/${raw}`);
    }
  } catch {
    send(res, 400, 'URL inválida', 'text/plain; charset=utf-8');
    return;
  }

  try {
    if (path === '/manifest.json') {
      sendJson(res, MANIFEST);
      return;
    }

    if (path === '/' || path === '') {
      send(
        res,
        200,
        [
          'Addon de subtítulos duales JP+EN (casero).',
          '',
          'Instala en Nuvio/Stremio pegando la URL del manifest:',
          '  <esta-base>/manifest.json',
          '',
          'Sirve subtítulos fusionados: japonés arriba, inglés (o español) abajo.',
        ].join('\n'),
        'text/plain; charset=utf-8'
      );
      return;
    }

    // /subtitles/:type/:id.json  y  /subtitles/:type/:id/:extra.json
    const subMatch = /^\/subtitles\/(movie|series|anime)\/([^/]+?)(?:\/[^/]+)?\.json$/.exec(path);
    if (subMatch) {
      const [, type, rawId] = subMatch;
      const host = req.headers['x-forwarded-host'] || req.headers.host || '';
      const isLocal = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host);
      const proto = isLocal
        ? 'http'
        : req.headers['x-forwarded-proto'] || 'https';
      const base = `${proto}://${host}`;
      const encId = encodeURIComponent(rawId);
      const subtitles = osEnabled()
        ? [
            {
              id: 'dual-jp-en',
              url: `${base}/file/${type}/${encId}/en.srt`,
              lang: 'eng',
            },
            {
              id: 'dual-jp-es',
              url: `${base}/file/${type}/${encId}/es.srt`,
              lang: 'spa',
            },
          ]
        : [
            {
              id: 'dual-jp',
              url: `${base}/file/${type}/${encId}/en.srt`,
              lang: 'jpn',
            },
          ];
      sendJson(res, { subtitles });
      return;
    }

    // /file/:type/:id/:lang.srt
    const fileMatch = /^\/file\/(movie|series|anime)\/([^/]+)\/(en|es)\.srt$/.exec(path);
    if (fileMatch) {
      const [, type, rawId, secondLang] = fileMatch;
      const srt = await buildDualSrt(type, rawId, secondLang);
      if (!srt) {
        send(
          res,
          404,
          'Sin subtítulos disponibles para este título (ni JP ni ' +
            secondLang.toUpperCase() +
            '). El japonés de anime sale de Kitsunekko (sin llave) o Jimaku (con JIMAKU_API_KEY); ' +
            'el inglés/español y el resto de títulos necesitan OPENSUBTITLES_API_KEY (cuenta gratis de OpenSubtitles).',
          'text/plain; charset=utf-8'
        );
        return;
      }
      send(res, 200, srt, 'application/x-subrip; charset=utf-8');
      return;
    }

    send(res, 404, 'Ruta no encontrada', 'text/plain; charset=utf-8');
  } catch (err) {
    send(res, 500, `Error interno: ${err && err.message}`, 'text/plain; charset=utf-8');
  }
}

handler.parseStremioId = parseStremioId;
module.exports = handler;
