'use strict';

const { TTLCache } = require('./cache');
const { mergeCues, cuesToSrt, alignSecondaryCues } = require('./subs');
const { findSubtitle } = require('./sources');

const MANIFEST = {
  id: 'community.dualsubs.jpen.casero',
  version: '1.2.2',
  name: 'Dual Subs JP+EN (casero)',
  description:
    'Subtítulos duales inglés/español + japonés fusionados en un solo archivo. Soporta IDs de IMDb (tt), Kitsu (kitsu), AniList (anilist), MAL (mal) y TMDB (tmdb).',
  resources: ['subtitles'],
  types: ['movie', 'series', 'anime'],
  idPrefixes: ['tt', 'kitsu', 'anilist', 'mal', 'tmdb'],
  catalogs: [],
  behaviorHints: { configurable: false },
};

const mergedCache = new TTLCache(60);
const inflight = new Map();
const MERGED_TTL = 6 * 3600 * 1000;
const PARTIAL_TTL = 5 * 60 * 1000;
const CACHE_CDN_SRT = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';
const CACHE_PARTIAL_SRT = 'public, max-age=300, s-maxage=300';
const CACHE_META = 'public, max-age=3600, s-maxage=3600';

function send(res, status, body, contentType, cacheControl, isHead = false) {
  const defaultCache = status >= 200 && status < 300 ? CACHE_META : 'no-store';
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': cacheControl || defaultCache,
  });
  res.end(isHead ? undefined : buf);
}

function sendJson(res, obj, isHead = false) {
  send(res, 200, JSON.stringify(obj), 'application/json; charset=utf-8', undefined, isHead);
}

function parseStremioId(type, rawId) {
  // IMDb:    series "tt1234567:1:5" · movie "tt1234567"
  // TMDB:    series "tmdb:283938:1:7" · movie "tmdb:283938"
  // Kitsu:   series/anime "kitsu:49877:7" (o "kitsu:49877:2:7") · movie "kitsu:49877"
  // AniList: series/anime "anilist:191656:7" (o "anilist:191656:2:7") · movie "anilist:191656"
  // MAL:     series/anime "mal:61578:7" (o "mal:61578:2:7") · movie "mal:61578"
  const parts = String(rawId).split(':');
  const base = {
    imdbId: null,
    kitsuId: null,
    anilistId: null,
    malId: null,
    tmdbId: null,
    season: null,
    episode: null,
  };
  if ((parts[0] === 'kitsu' || parts[0] === 'anilist' || parts[0] === 'mal') && parts[1]) {
    if (parts[0] === 'kitsu') base.kitsuId = parts[1];
    else if (parts[0] === 'anilist') base.anilistId = parts[1];
    else base.malId = parts[1];
    if (parts.length >= 4) {
      const s = Number(parts[2]);
      const e = Number(parts[3]);
      if (Number.isFinite(s) && Number.isFinite(e)) {
        base.season = s;
        base.episode = e;
      }
    } else if (parts.length === 3) {
      const e = Number(parts[2]);
      if (Number.isFinite(e)) base.episode = e;
    }
    return base;
  }
  if (parts[0] === 'tmdb' && parts[1]) {
    base.tmdbId = parts[1];
    if (parts.length >= 4) {
      const s = Number(parts[2]);
      const e = Number(parts[3]);
      if (Number.isFinite(s) && Number.isFinite(e)) {
        base.season = s;
        base.episode = e;
      }
    } else if (parts.length === 3) {
      const e = Number(parts[2]);
      if (Number.isFinite(e)) base.episode = e;
    }
    return base;
  }

  base.imdbId = parts[0];
  if ((type === 'series' || type === 'anime') && parts.length >= 3) {
    const s = Number(parts[1]);
    const e = Number(parts[2]);
    if (Number.isFinite(s) && Number.isFinite(e)) {
      base.season = s;
      base.episode = e;
    }
  }
  return base;
}

function secondaryStyle() {
  const s = String(process.env.DUAL_SUBS_STYLE || 'italic').toLowerCase().trim();
  return s === 'plain' || s === 'color' || s === 'italic' ? s : 'italic';
}

async function buildDualSrt(type, rawId, secondLang) {
  const style = secondaryStyle();
  const cacheKey = `merged|${type}|${rawId}|${secondLang}|${style}`;
  const cached = mergedCache.get(cacheKey);
  if (cached) return cached;
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);

  const job = (async () => {
    const parsed = parseStremioId(type, rawId);
    const ctx = { type, ...parsed };
    const [jp, second] = await Promise.all([
      findSubtitle('ja', ctx),
      findSubtitle(secondLang, ctx),
    ]);
    if (!jp && !second) return null;
    let cues;
    if (jp && second) {
      const { cues: alignedSecond } = alignSecondaryCues(jp.cues, second.cues);
      cues = mergeCues(jp.cues, alignedSecond, { secondaryStyle: style });
    } else if (jp) {
      cues = mergeCues(jp.cues, []);
    } else {
      cues = mergeCues([], second.cues);
    }
    const result = { srt: cuesToSrt(cues), isPartial: !jp || !second };
    mergedCache.set(cacheKey, result, result.isPartial ? PARTIAL_TTL : MERGED_TTL);
    return result;
  })();

  inflight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inflight.delete(cacheKey);
  }
}

async function handler(req, res) {
  const isHead = req.method === 'HEAD';
  if (req.method === 'OPTIONS') {
    send(res, 204, '', 'text/plain', 'no-store', true);
    return;
  }

  let url;
  let rawPath;
  try {
    url = new URL(req.url, 'http://localhost');
    rawPath = url.pathname;
    // En Vercel el rewrite manda todo a /api/index.js?path=/...; si el path llega
    // como la ruta de la función, se recupera la ruta original del query o cabecera.
    if (rawPath === '/api/index' || rawPath === '/api/index.js') {
      const qPath = url.searchParams.get('path');
      const matched = req.headers['x-matched-path'];
      const raw =
        qPath ||
        (matched && matched !== '/api/index' && matched !== '/api/index.js' ? matched : '/');
      rawPath = raw.startsWith('/') ? raw : `/${raw}`;
    }
  } catch {
    send(res, 400, 'URL inválida', 'text/plain; charset=utf-8', undefined, isHead);
    return;
  }

  try {
    if (rawPath === '/manifest.json') {
      sendJson(res, MANIFEST, isHead);
      return;
    }

    if (rawPath === '/' || rawPath === '') {
      send(
        res,
        200,
        [
          'Addon de subtítulos duales JP+EN (casero).',
          '',
          'Instala en Nuvio/Stremio pegando la URL del manifest:',
          '  <esta-base>/manifest.json',
          '',
          'Sirve subtítulos fusionados: inglés (o español) arriba, japonés abajo.',
        ].join('\n'),
        'text/plain; charset=utf-8',
        undefined,
        isHead
      );
      return;
    }

    // /subtitles/:type/:id.json  y  /subtitles/:type/:id/:extra.json
    // Acepta barras dentro de :extra (p. ej. filename=Season%201%2FEp01.mkv) y
    // decodifica solo el segmento :id para no fallar ante "%" raros en filename.
    const subMatch = /^\/subtitles\/(movie|series|anime)\/([^/]+?)(?:\/.+)?\.json$/.exec(rawPath);
    if (subMatch) {
      let rawId;
      try {
        rawId = decodeURIComponent(subMatch[2]);
      } catch {
        send(res, 400, 'URL inválida', 'text/plain; charset=utf-8', undefined, isHead);
        return;
      }
      const type = subMatch[1];
      const host = req.headers['x-forwarded-host'] || req.headers.host || '';
      const isLocal = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host);
      const proto = isLocal
        ? 'http'
        : req.headers['x-forwarded-proto'] || 'https';
      const base = `${proto}://${host}`;
      const encId = encodeURIComponent(rawId);
      // Con OpenSubtitles v3 (gratis, sin llave) siempre hay soporte EN y ES.
      // label lo leen clientes como NuvioTV para distinguir las pistas en pantalla.
      const subtitles = [
        {
          id: 'dual-jp-en',
          url: `${base}/file/${type}/${encId}/en.srt`,
          lang: 'eng',
          label: 'Dual EN+JP',
        },
        {
          id: 'dual-jp-es',
          url: `${base}/file/${type}/${encId}/es.srt`,
          lang: 'spa',
          label: 'Dual ES+JP',
        },
      ];
      console.log(`[dual-subs] ${req.method} /subtitles/${type}/${rawId} -> 200`);
      sendJson(res, { subtitles }, isHead);
      return;
    }

    // /file/:type/:id/:lang.srt
    const fileMatch = /^\/file\/(movie|series|anime)\/([^/]+)\/(en|es)\.srt$/.exec(rawPath);
    if (fileMatch) {
      let rawId;
      try {
        rawId = decodeURIComponent(fileMatch[2]);
      } catch {
        send(res, 400, 'URL inválida', 'text/plain; charset=utf-8', undefined, isHead);
        return;
      }
      const type = fileMatch[1];
      const secondLang = fileMatch[3];
      const built = await buildDualSrt(type, rawId, secondLang);
      if (!built) {
        console.log(`[dual-subs] ${req.method} /file/${type}/${rawId}/${secondLang}.srt -> 404`);
        send(
          res,
          404,
          'Sin subtítulos disponibles para este título (ni JP ni ' +
            secondLang.toUpperCase() +
            '). El japonés de anime sale de Jimaku (con JIMAKU_API_KEY) o Kitsunekko; ' +
            'el inglés/español sale de OpenSubtitles v3 (sin llave) y OpenSubtitles API.',
          'text/plain; charset=utf-8',
          undefined,
          isHead
        );
        return;
      }
      console.log(
        `[dual-subs] ${req.method} /file/${type}/${rawId}/${secondLang}.srt -> 200 (partial=${built.isPartial})`
      );
      send(
        res,
        200,
        built.srt,
        'application/x-subrip; charset=utf-8',
        built.isPartial ? CACHE_PARTIAL_SRT : CACHE_CDN_SRT,
        isHead
      );
      return;
    }

    send(res, 404, 'Ruta no encontrada', 'text/plain; charset=utf-8', undefined, isHead);
  } catch (err) {
    send(res, 500, `Error interno: ${err && err.message}`, 'text/plain; charset=utf-8', undefined, isHead);
  }
}

handler.parseStremioId = parseStremioId;
module.exports = handler;
