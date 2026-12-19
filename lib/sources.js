'use strict';

const { TTLCache } = require('./cache');
const { parseSubtitles, decodeSubtitleBuffer, unzipEntries } = require('./subs');

const UA = 'DualSubsJpEn/1.0 (addon personal para Nuvio/Stremio)';
const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;

// Timeouts por fuente pensados para Vercel Hobby (límite total de 10 s):
// si una fuente lenta se cuelga, aborta a tiempo para intentar la siguiente.
const TIMEOUT = {
  cinemeta: 4000,
  anilist: 4500,
  kitsu: 4500,
  kitsunekko: 5000,
  jimaku: 5000,
  osV3: 4500,
  osApi: 6000,
  tmdb: 4000,
  fribb: 2500,
};

const titleCache = new TTLCache(200);
const titleInflight = new Map();
const seasonCountsCache = new TTLCache(200);
const anilistIdCache = new TTLCache(200);
const anilistSeqCache = new TTLCache(200);
const anilistOffsetCache = new TTLCache(200);
const kitsuCache = new TTLCache(200);
const kitsuInflight = new Map();
const anilistInfoCache = new TTLCache(200);
const anilistInfoInflight = new Map();
const fribbCache = new TTLCache(2);
let fribbInflight = null;
const jimakuCache = new TTLCache(100);
const dirCache = new TTLCache(50);
const osV3SearchCache = new TTLCache(100);
const osV3FileCache = new TTLCache(100);
const osSearchCache = new TTLCache(100);
const osFileCache = new TTLCache(100);
const osAuthCache = new TTLCache(4);

async function fetchWithTimeout(url, opts = {}, ms = 6000) {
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

async function fetchText(url, opts, ms = 6000) {
  const res = await fetchWithTimeout(url, opts, ms);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
  return res.text();
}

async function fetchBuffer(url, opts, ms = 6000) {
  const res = await fetchWithTimeout(url, opts, ms);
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

const ANILIST_QUERY =
  'query ($search: String) { Media(search: $search, type: ANIME) { id title { romaji english native } relations { edges { relationType node { id format type } } } } }';

async function queryAnilist(search) {
  if (!search) return { ok: false, media: null };
  try {
    const res = await fetchWithTimeout(
      'https://graphql.anilist.co',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: ANILIST_QUERY, variables: { search } }),
      },
      TIMEOUT.anilist
    );
    if (!res.ok) return { ok: false, media: null };
    const json = await res.json();
    const media = (json && json.data && json.data.Media) || null;
    return { ok: true, media };
  } catch {
    return { ok: false, media: null };
  }
}

// Query por ID con títulos: solo para resolver los nombres de un ID de
// AniList que Fribb no enlaza a IMDb (respaldo de getAnilistInfo).
const ANILIST_TITLES_QUERY =
  'query ($id: Int) { Media(id: $id, type: ANIME) { id title { romaji english native } synonyms } }';

async function queryAnilistTitlesById(id) {
  if (!id) return [];
  try {
    const res = await fetchWithTimeout(
      'https://graphql.anilist.co',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: ANILIST_TITLES_QUERY, variables: { id: Number(id) } }),
      },
      TIMEOUT.anilist
    );
    if (!res.ok) return [];
    const json = await res.json();
    const media = (json && json.data && json.data.Media) || null;
    if (!media) return [];
    const t = media.title || {};
    return titleVariants([t.english, t.romaji, t.native, ...(media.synonyms || [])]);
  } catch {
    return [];
  }
}

function extractSequelId(media) {
  const edges = (media && media.relations && media.relations.edges) || [];
  const seq = edges.find(
    (e) =>
      e &&
      e.relationType === 'SEQUEL' &&
      e.node &&
      e.node.id &&
      (!e.node.type || e.node.type === 'ANIME') &&
      (!e.node.format || e.node.format === 'TV' || e.node.format === 'ONA')
  );
  return seq ? Number(seq.node.id) : null;
}

// Títulos que Cinemeta no tiene (su meta devuelve {} para ese IMDb): sin un
// nombre no hay búsqueda en Kitsunekko ni id de AniList para Jimaku, y los
// mapeos públicos IMDb↔AniList (ani.zip, ARM, Wikidata) tampoco los enlazan.
// Se resuelven a mano, verificados contra Kitsu/AniList. Agregar una línea
// por título nuevo que aparezca sin ficha en Cinemeta.
const TITLE_OVERRIDES = {
  // Sailor Moon Crystal: AniList 14751 (vía mapeo de Kitsu 7163).
  tt3474002: {
    titles: [
      'Sailor Moon Crystal',
      'Bishoujo Senshi Sailor Moon Crystal',
      '美少女戦士セーラームーンCrystal',
    ],
    anilistId: 14751,
  },
  // Welcome to the N.H.K.: AniList 1210 (vía mapeo de Kitsu 1088).
  tt0483089: {
    titles: ['Welcome to the N.H.K.', 'NHK ni Youkoso!', 'N・H・Kにようこそ！'],
    anilistId: 1210,
  },
};

const ANILIST_BY_ID_QUERY =
  'query ($id: Int) { Media(id: $id, type: ANIME) { id episodes format relations { edges { relationType node { id type format episodes } } } } }';

async function queryAnilistById(id) {
  if (!id) return { ok: false, media: null };
  try {
    const res = await fetchWithTimeout(
      'https://graphql.anilist.co',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: ANILIST_BY_ID_QUERY, variables: { id: Number(id) } }),
      },
      TIMEOUT.anilist
    );
    if (!res.ok) return { ok: false, media: null };
    const json = await res.json();
    const media = (json && json.data && json.data.Media) || null;
    return { ok: true, media };
  } catch {
    return { ok: false, media: null };
  }
}

// ---------------------------------------------------------------------------
// Índice comunitario Fribb/anime-lists (IMDb ↔ AniList ↔ Kitsu, sin llave).
// Se carga en modo lazy vía jsDelivr (comprimido) y se compacta en memoria.
// ---------------------------------------------------------------------------

const FRIBB_URL =
  'https://cdn.jsdelivr.net/gh/Fribb/anime-lists@master/anime-list-full.json';

function buildFribbIndex(entries) {
  const byImdb = new Map();
  const byKitsu = new Map();
  const byAnilist = new Map();
  const byMal = new Map();
  const byTmdb = new Map();
  for (const row of entries || []) {
    if (!row) continue;
    const anilistId = Number(row.anilist_id) || null;
    const kitsuId = Number(row.kitsu_id) || null;
    const malId = Number(row.mal_id) || null;
    const rawImdb = row.imdb_id;
    const imdbIds = Array.isArray(rawImdb)
      ? rawImdb.filter(Boolean).map(String)
      : rawImdb
        ? [String(rawImdb)]
        : [];
    const seasonObj = row.season && typeof row.season === 'object' ? row.season : null;
    const season =
      (seasonObj && (Number(seasonObj.tmdb) || Number(seasonObj.tvdb))) || null;

    if (kitsuId) {
      byKitsu.set(String(kitsuId), {
        anilistId,
        imdbId: imdbIds[0] || null,
        season,
      });
    }
    if (anilistId) {
      byAnilist.set(String(anilistId), {
        imdbId: imdbIds[0] || null,
        kitsuId,
        season,
      });
    }
    if (malId) {
      byMal.set(String(malId), {
        anilistId,
        imdbId: imdbIds[0] || null,
        kitsuId,
        season,
      });
    }
    const rawTmdb = row.themoviedb_id;
    const tmdbIds = [];
    if (rawTmdb && typeof rawTmdb === 'object') {
      if (rawTmdb.tv) tmdbIds.push(String(rawTmdb.tv));
      if (rawTmdb.movie) tmdbIds.push(String(rawTmdb.movie));
    } else if (rawTmdb) {
      tmdbIds.push(String(rawTmdb));
    }
    for (const tmdbId of tmdbIds) {
      if (!byTmdb.has(tmdbId)) byTmdb.set(tmdbId, []);
      byTmdb.get(tmdbId).push({ anilistId, imdbId: imdbIds[0] || null, kitsuId, season });
    }
    for (const imdbId of imdbIds) {
      if (!byImdb.has(imdbId)) byImdb.set(imdbId, []);
      byImdb.get(imdbId).push({ anilistId, kitsuId, season });
    }
  }
  return { byImdb, byKitsu, byAnilist, byMal, byTmdb };
}

async function getFribbIndex() {
  const cached = fribbCache.get('idx');
  if (cached) return cached;
  if (fribbInflight) return fribbInflight;
  fribbInflight = (async () => {
    try {
      const res = await fetchWithTimeout(FRIBB_URL, {}, TIMEOUT.fribb);
      if (!res.ok) return null;
      const json = await res.json();
      if (!Array.isArray(json)) return null;
      const idx = buildFribbIndex(json);
      fribbCache.set('idx', idx, 24 * HOUR);
      return idx;
    } catch {
      return null;
    }
  })();
  try {
    return await fribbInflight;
  } finally {
    fribbInflight = null;
  }
}

async function fribbLookupImdb(imdbId, season = null) {
  if (!imdbId) return null;
  const idx = await getFribbIndex();
  if (!idx) return null;
  const list = idx.byImdb.get(String(imdbId));
  if (!list || !list.length) return null;
  const s = season !== null && season !== undefined ? Number(season) : null;
  if (s !== null && Number.isFinite(s)) {
    const exact = list.find((e) => e.season === s && e.anilistId);
    if (exact) return exact;
    if (s > 1) return null;
  }
  return (
    list.find((e) => e.season === 1 && e.anilistId) ||
    list.find((e) => e.anilistId) ||
    list[0]
  );
}

async function fribbLookupKitsu(kitsuId) {
  if (!kitsuId) return null;
  const idx = await getFribbIndex();
  if (!idx) return null;
  return idx.byKitsu.get(String(kitsuId)) || null;
}

async function fribbLookupAnilist(anilistId) {
  if (!anilistId) return null;
  const idx = await getFribbIndex();
  if (!idx) return null;
  return idx.byAnilist.get(String(anilistId)) || null;
}

async function fribbLookupMal(malId) {
  if (!malId) return null;
  const idx = await getFribbIndex();
  if (!idx) return null;
  return idx.byMal.get(String(malId)) || null;
}

async function fribbLookupTmdb(tmdbId, season = null) {
  if (!tmdbId) return null;
  const idx = await getFribbIndex();
  if (!idx) return null;
  const list = idx.byTmdb.get(String(tmdbId));
  if (!list || !list.length) return null;
  const s = season !== null && season !== undefined ? Number(season) : null;
  if (s !== null && Number.isFinite(s)) {
    const exact = list.find((e) => e.season === s && (e.anilistId || e.imdbId));
    if (exact) return exact;
  }
  return (
    list.find((e) => e.season === 1 && (e.anilistId || e.imdbId)) ||
    list.find((e) => e.anilistId || e.imdbId) ||
    list[0]
  );
}

// ---------------------------------------------------------------------------
// TMDB (opcional, solo si hay TMDB_API_KEY): respaldo automático si Cinemeta
// devuelve {} para un IMDb ID.
// ---------------------------------------------------------------------------

async function queryTmdbByImdb(imdbId) {
  const key = process.env.TMDB_API_KEY;
  if (!key || !imdbId) return [];
  try {
    const res = await fetchWithTimeout(
      `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?external_source=imdb_id&api_key=${encodeURIComponent(key)}`,
      { headers: { Accept: 'application/json' } },
      TIMEOUT.tmdb
    );
    if (!res.ok) return [];
    const json = await res.json();
    const hit =
      (json && json.tv_results && json.tv_results[0]) ||
      (json && json.movie_results && json.movie_results[0]);
    if (!hit) return [];
    return [hit.name, hit.original_name, hit.title, hit.original_title].filter(Boolean);
  } catch {
    return [];
  }
}

function extractCinemetaSeasonCounts(videos) {
  if (!Array.isArray(videos) || !videos.length) return null;
  const seen = new Map();
  for (const v of videos) {
    const s = Number(v && v.season);
    const e = Number(v && (v.episode ?? v.number));
    if (!Number.isInteger(s) || s <= 0) continue;
    if (!seen.has(s)) seen.set(s, new Set());
    seen.get(s).add(Number.isInteger(e) && e > 0 ? e : `idx:${seen.get(s).size}`);
  }
  if (!seen.size) return null;
  const counts = {};
  for (const [s, set] of seen.entries()) counts[s] = set.size;
  return counts;
}

async function getTitles(type, imdbId) {
  // Cinemeta solo expone /meta/movie/ y /meta/series/ (nunca /meta/anime/).
  const cmType = type === 'movie' ? 'movie' : 'series';
  const key = `titles|${cmType}|${imdbId}`;
  const cached = titleCache.get(key);
  if (cached) return cached;
  if (titleInflight.has(key)) return titleInflight.get(key);

  const job = (async () => {
    const titles = [];
    let cinemetaName = null;
    try {
      const json = JSON.parse(
        await fetchText(
          `https://v3-cinemeta.strem.io/meta/${cmType}/${imdbId}.json`,
          {},
          TIMEOUT.cinemeta
        )
      );
      const meta = json && json.meta;
      cinemetaName = meta && meta.name;
      if (cinemetaName) titles.push(cinemetaName);
      const counts = extractCinemetaSeasonCounts(meta && meta.videos);
      if (counts) seasonCountsCache.set(`seasons|${cmType}|${imdbId}`, counts, 24 * HOUR);
    } catch {
      // Sin Cinemeta seguimos: se intenta TMDB / overrides / OpenSubtitles.
    }

    if (!titles.length && imdbId && process.env.TMDB_API_KEY) {
      const tmdbTitles = await queryTmdbByImdb(imdbId);
      if (tmdbTitles.length) {
        titles.push(...tmdbTitles);
        cinemetaName = tmdbTitles[0];
      }
    }

    if (cinemetaName) {
      const { ok, media } = await queryAnilist(cinemetaName);
      if (ok) {
        // El id de AniList (T1) se guarda aparte: Jimaku indexa sus entradas por
        // ese id y lo reutilizamos sin repetir la llamada a AniList.
        const s1Key = `anilist|${cmType}|${imdbId}|1`;
        if (media && media.id) {
          anilistIdCache.set(s1Key, Number(media.id), 24 * HOUR);
          const seqId = extractSequelId(media);
          if (seqId) anilistSeqCache.set(s1Key, seqId, 24 * HOUR);
        } else {
          anilistIdCache.set(s1Key, null, 6 * HOUR);
        }
        const t = media && media.title;
        if (t) {
          if (t.romaji) titles.push(t.romaji);
          if (t.native) titles.push(t.native);
          if (t.english) titles.push(t.english);
        }
      }
    }

    if (!titles.length && imdbId && TITLE_OVERRIDES[imdbId]) {
      const ov = TITLE_OVERRIDES[imdbId];
      titles.push(...ov.titles);
      if (ov.anilistId) {
        const s1Key = `anilist|${cmType}|${imdbId}|1`;
        if (anilistIdCache.get(s1Key) === undefined) {
          anilistIdCache.set(s1Key, ov.anilistId, 24 * HOUR);
        }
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
  })();

  titleInflight.set(key, job);
  try {
    return await job;
  } finally {
    titleInflight.delete(key);
  }
}

// Calcula cuántos episodios suman las temporadas anteriores (1 .. season-1)
// para mapear S2E1 -> episodio absoluto en carpetas planas de Kitsunekko
// (p. ej. Sailor Moon 1992: T1=46 -> S2E1=47, T1+T2=89 -> S3E1=90).
// Usa primero meta.videos de Cinemeta (misma grilla que Stremio/Nuvio, sin
// llamadas extra) y solo si falta cae a la cadena SEQUEL de AniList.
async function getSeasonOffset(type, imdbId, season) {
  const s = Number(season);
  if (!imdbId || !Number.isInteger(s) || s <= 1) return 0;

  const cmType = type === 'movie' ? 'movie' : 'series';
  const sKey = `seasons|${cmType}|${imdbId}`;
  if (!seasonCountsCache.get(sKey)) await getTitles(cmType, imdbId);
  const counts = seasonCountsCache.get(sKey);
  if (counts) {
    let total = 0;
    let complete = true;
    for (let prev = 1; prev < s; prev++) {
      const n = counts[prev];
      if (!Number.isInteger(n) || n <= 0) {
        complete = false;
        break;
      }
      total += n;
    }
    if (complete && total > 0) return total;
  }

  // Respaldo: cadena SEQUEL en AniList si Cinemeta no trajo meta.videos.
  const offKey = `al-off|${type}|${imdbId}|${s}`;
  const cachedOff = anilistOffsetCache.get(offKey);
  if (cachedOff !== undefined) return cachedOff;

  const s1Id = await getAnilistId(type, imdbId, 1);
  if (!s1Id) return 0;

  let curId = s1Id;
  let total = 0;
  let okAll = true;
  const seen = new Set();
  for (let prev = 1; prev < s; prev++) {
    if (!curId || seen.has(curId)) {
      okAll = false;
      break;
    }
    seen.add(curId);
    const { ok, media } = await queryAnilistById(curId);
    if (!ok) return 0; // Fallo de red: no envenenamos la caché.
    if (!media || !Number.isInteger(media.episodes) || media.episodes <= 0) {
      okAll = false;
      break;
    }
    total += media.episodes;
    curId = extractSequelId(media);
  }
  const result = okAll && total > 0 ? total : 0;
  anilistOffsetCache.set(offKey, result, result ? 24 * HOUR : 6 * HOUR);
  return result;
}

// Id de AniList para la temporada pedida. Reutiliza la llamada de getTitles
// para T1 (y reintenta si AniList falló temporalmente); para T2+ resuelve el
// anilist_id propio de esa temporada (por relación SEQUEL o búsqueda con
// "Season N") y evita devolver el id de T1 por error.
async function getAnilistId(type, imdbId, season = 1) {
  const cmType = type === 'movie' ? 'movie' : 'series';
  const s = season && Number(season) > 1 ? Number(season) : 1;
  const s1Key = `anilist|${cmType}|${imdbId}|1`;
  const targetKey = `anilist|${cmType}|${imdbId}|${s}`;
  const cachedTarget = anilistIdCache.get(targetKey);
  if (cachedTarget !== undefined) return cachedTarget;

  const titles = await getTitles(type, imdbId);
  if (s === 1) {
    const afterTitles = anilistIdCache.get(s1Key);
    if (afterTitles !== undefined) return afterTitles;
    // AniList falló temporalmente en un getTitles previo: reintentamos ahora.
    if (!titles.length) return null;
    const { ok, media } = await queryAnilist(titles[0]);
    if (!ok) return null;
    const id = media && media.id ? Number(media.id) : null;
    anilistIdCache.set(s1Key, id, id ? 24 * HOUR : 6 * HOUR);
    const seqId = extractSequelId(media);
    if (seqId) anilistSeqCache.set(s1Key, seqId, 24 * HOUR);
    return id;
  }

  // Temporada 2+: primero intentamos la relación SEQUEL de T1 (exacta en T2).
  if (s === 2) {
    if (anilistIdCache.get(s1Key) === undefined && titles.length) {
      await getAnilistId(type, imdbId, 1);
    }
    const seqId = anilistSeqCache.get(s1Key);
    if (seqId) {
      anilistIdCache.set(targetKey, seqId, 24 * HOUR);
      return seqId;
    }
  }

  if (!titles.length) return null;
  const s1Id = anilistIdCache.get(s1Key) || null;
  const { ok, media } = await queryAnilist(`${titles[0]} Season ${s}`);
  if (!ok) return null;
  const id = media && media.id ? Number(media.id) : null;
  // Si AniList devolvió el mismo id de T1 (fallback difuso), no lo usamos para T2+.
  const resolved = id && id !== s1Id ? id : null;
  anilistIdCache.set(targetKey, resolved, resolved ? 24 * HOUR : 6 * HOUR);
  return resolved;
}

// ---------------------------------------------------------------------------
// Kitsu: resuelve títulos + anilist_id (e imdbId si existe) en una sola
// llamada a kitsu.io cuando Nuvio/Stremio entrega un ID kitsu:<id>:<ep>.
// ---------------------------------------------------------------------------

const KITSU_BASE = 'https://kitsu.io/api/edge';

function titleVariants(list) {
  const clean = list.filter(Boolean);
  const variants = [];
  for (const t of clean) {
    const beforeColon = t.split(':')[0].trim();
    if (beforeColon && beforeColon !== t) variants.push(beforeColon);
  }
  return [...new Set([...clean, ...variants])];
}

async function getKitsuInfo(kitsuId) {
  if (!kitsuId) return null;
  const key = `kitsu|${kitsuId}`;
  const cached = kitsuCache.get(key);
  if (cached !== undefined) return cached;
  if (kitsuInflight.has(key)) return kitsuInflight.get(key);

  const job = (async () => {
    try {
      const res = await fetchWithTimeout(
        `${KITSU_BASE}/anime/${encodeURIComponent(kitsuId)}?include=mappings`,
        { headers: { Accept: 'application/vnd.api+json' } },
        TIMEOUT.kitsu
      );
      if (!res.ok) return null;
      const json = await res.json();
      const attrs = (json && json.data && json.data.attributes) || {};
      const t = attrs.titles || {};
      const titles = titleVariants([t.en, attrs.canonicalTitle, t.en_jp, t.ja_jp]);
      const englishTitle = t.en || attrs.canonicalTitle || t.en_jp || null;
      const romajiTitle = t.en_jp || attrs.canonicalTitle || null;

      let anilistId = null;
      let imdbId = null;
      const included = Array.isArray(json && json.included) ? json.included : [];
      for (const item of included) {
        if (!item || item.type !== 'mappings' || !item.attributes) continue;
        const site = String(item.attributes.externalSite || '').toLowerCase();
        const extId = String(item.attributes.externalId || '').trim();
        if (!extId) continue;
        if (site.startsWith('anilist') && !anilistId) {
          const num = Number(extId);
          if (Number.isFinite(num) && num > 0) anilistId = num;
        } else if (site.startsWith('imdb') && !imdbId) {
          imdbId = extId.startsWith('tt') ? extId : `tt${extId}`;
        }
      }

      // Si Kitsu no trajo mapeo a IMDb o AniList, intentamos Fribb (sin llave).
      if (!imdbId || !anilistId) {
        const fb = await fribbLookupKitsu(kitsuId);
        if (fb) {
          if (!anilistId && fb.anilistId) anilistId = fb.anilistId;
          if (!imdbId && fb.imdbId) imdbId = fb.imdbId;
        }
      }

      // Si aún no hay AniList ID, resolvemos por título en AniList.
      if (!anilistId && (romajiTitle || englishTitle)) {
        const { ok, media } = await queryAnilist(romajiTitle || englishTitle);
        if (ok && media && media.id) anilistId = Number(media.id);
      }

      const seasonFromTitle =
        folderSeasonNumber(normalizeName(attrs.canonicalTitle || '')) ||
        folderSeasonNumber(normalizeName(t.en || '')) ||
        null;

      const info = {
        kitsuId: String(kitsuId),
        titles,
        englishTitle,
        romajiTitle,
        anilistId,
        imdbId,
        seasonFromTitle,
      };
      kitsuCache.set(key, info, 24 * HOUR);
      return info;
    } catch {
      // Error de red/timeout: no envenenamos la caché.
      return null;
    }
  })();

  kitsuInflight.set(key, job);
  try {
    return await job;
  } finally {
    kitsuInflight.delete(key);
  }
}

// Espejo de getKitsuInfo para IDs que llegan directo de AniList
// ("anilist:191656:7"): Fribb aporta IMDb/Kitsu sin llave; los títulos salen
// de Cinemeta vía el IMDb enlazado o, si Fribb no enlaza, de AniList por ID.
async function getAnilistInfo(anilistId, type = 'series') {
  if (!anilistId) return null;
  const cmType = type === 'movie' ? 'movie' : 'series';
  const key = `anilist|${anilistId}`;
  const cached = anilistInfoCache.get(key);
  if (cached !== undefined) return cached;
  if (anilistInfoInflight.has(key)) return anilistInfoInflight.get(key);

  const job = (async () => {
    try {
      const fb = await fribbLookupAnilist(anilistId);
      const imdbId = (fb && fb.imdbId) || null;
      const kitsuId = fb && fb.kitsuId ? String(fb.kitsuId) : null;
      const season = (fb && fb.season) || null;

      let titles = [];
      if (imdbId) titles = await getTitles(cmType, imdbId);
      if (!titles.length) titles = await queryAnilistTitlesById(anilistId);
      if (!imdbId && !kitsuId && !titles.length) return null;

      const info = { anilistId: Number(anilistId), imdbId, kitsuId, season, titles };
      anilistInfoCache.set(key, info, 24 * HOUR);
      return info;
    } catch {
      // Error de red/timeout: no envenenamos la caché.
      return null;
    }
  })();

  anilistInfoInflight.set(key, job);
  try {
    return await job;
  } finally {
    anilistInfoInflight.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Kitsunekko (sin llave): listados HTML por idioma, carpetas por serie.
// ---------------------------------------------------------------------------

const KK_BASE = 'https://kitsunekko.net';
// Verificado el 2026-12-16: Kitsunekko ya solo aloja japonés (y zh/ko);
// su antiguo directorio en inglés devuelve 302 a la portada. El EN/ES sale
// de OpenSubtitles y por tanto necesita la llave gratuita.
const KK_DIRS = { ja: 'japanese' };

function unescapeHtml(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function kkBuildFileEntry(rawHref) {
  const cleanHref = unescapeHtml(rawHref);
  const parts = cleanHref.split('/').map(decodeSegment);
  const name = parts[parts.length - 1] || '';
  const url = `${KK_BASE}/${parts.map((p) => encodeURIComponent(p)).join('/')}`;
  return { name, url };
}

async function kkListRoot(langDir) {
  const key = `kk-root|${langDir}`;
  const cached = dirCache.get(key);
  if (cached) return cached;
  const html = await fetchText(
    `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(`subtitles/${langDir}/`)}`,
    {},
    TIMEOUT.kitsunekko
  );
  const folders = [];
  const re = /href="\/dirlist\.php\?dir=subtitles%2F[a-z]+%2F([^"]+?)%2F"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = decodeSegment(unescapeHtml(m[1]).replace(/\+/g, ' '));
    if (name) folders.push(name);
  }
  dirCache.set(key, folders, 1 * HOUR);
  return folders;
}

function scoreFolder(folderNorm, candidateNorm) {
  if (!folderNorm || !candidateNorm) return 0;
  if (folderNorm === candidateNorm) return 100;
  // Quita sufijos de temporada de la carpeta ("... 2nd season", "... season 2", "... s2").
  const stripped = folderNorm
    .replace(/\s+(season\s*\d+|\d+(st|nd|rd|th)\s+season|cour\s*\d+|s\d{1,2})$/i, '')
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

function folderSeasonNumber(folderNorm) {
  const m =
    /(?:^|\s)(?:season\s*|s)(\d{1,2})(?=\s|$)|(?:^|\s)(\d{1,2})(?:st|nd|rd|th)\s+season(?=\s|$)/.exec(
      folderNorm
    );
  return m ? Number(m[1] || m[2]) : null;
}

function kkRankFolders(folders, titles, season = null, limit = 3) {
  const normTitles = titles.map(normalizeName).filter(Boolean);
  const s = season === null || season === undefined ? null : Number(season);
  const entries = [];
  for (const folder of folders) {
    const fn = normalizeName(folder);
    let base = 0;
    for (const tn of normTitles) {
      const sc = scoreFolder(fn, tn);
      if (sc > base) base = sc;
    }
    if (base) entries.push({ folder, fn, base });
  }
  // Si existe una carpeta exacta (100) o exacta sin sufijo de temporada (95),
  // las coincidencias por tokens (60–70) quedan fuera: pueden ser OTRA serie
  // ("Sailor Moon" calzaba por tokens con la carpeta de Crystal y se servía
  // el guion equivocado cuando la carpeta buena no daba el episodio).
  const hasExact = entries.some((e) => e.base >= 95);
  const ranked = [];
  for (const { folder, fn, base } of entries) {
    if (hasExact && base < 95) continue;
    let score = base;
    if (s !== null && Number.isFinite(s)) {
      const fSeason = folderSeasonNumber(fn);
      if (fSeason === s) score += 20;
      else if (fSeason !== null) score -= 25;
      else if (s === 1) score += 5;
    }
    if (score > 0) ranked.push({ folder, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => r.folder);
}

async function kkFindFolders(langDir, titles, season, limit = 3) {
  const folders = await kkListRoot(langDir);
  return kkRankFolders(folders, titles, season, limit);
}

async function kkListFolder(langDir, folder) {
  const key = `kk-dir|${langDir}|${folder}`;
  const cached = dirCache.get(key);
  if (cached) return cached;
  const dirPath = `subtitles/${langDir}/${folder}/`;
  const html = await fetchText(
    `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(dirPath)}`,
    {},
    TIMEOUT.kitsunekko
  );
  const files = [];
  const subdirs = [];
  const re = /href="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const href = unescapeHtml(m[1]);
    if (href.startsWith('subtitles/')) {
      files.push(kkBuildFileEntry(href));
    } else if (href.includes('dirlist.php?dir=')) {
      const sub = decodeSegment((href.split('dir=')[1] || '').replace(/\+/g, ' '));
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
  const isSub = SUB_EXT.test(n);
  const isZip = ARCHIVE_EXT.test(n);
  if (!isSub && !isZip) return -1;
  let score = -1;
  if (episode === null || episode === undefined) {
    // Película: cualquier archivo de subtítulo sirve.
    if (isSub) score = 50;
    else if (isZip) score = 30;
  } else {
    const e = Number(episode);
    const s = season === null || season === undefined ? null : Number(season);
    const sxe = /s(\d{1,2})e(\d{1,3})/.exec(n);
    if (sxe) {
      if (Number(sxe[2]) === e && (s === null || Number(sxe[1]) === s)) score = 100;
      else if (s !== null && Number(sxe[1]) !== s) return -1; // otra temporada explícita
    }
    if (score < 88) {
      const jpEp = new RegExp(`(?:第|[-_\\s\\[])0?${e}話`);
      if (jpEp.test(n)) score = Math.max(score, 88);
    }
    if (score < 85) {
      const explicitEp = new RegExp(`[-_\\s\\[]ep?\\s?0?${e}(?:v\\d)?(?=\\D|$)`);
      if (explicitEp.test(n)) score = Math.max(score, 85);
    }
    if (score < 78) {
      const pad3 = String(e).padStart(3, '0');
      const pats = [
        new RegExp(`[-_\\s\\[]${pad2(e)}(?:v\\d)?(?=[.\\s_\\-\\]\\(\\)]|$)`), // - 05, [05], 05 (1080p)
        new RegExp(`^${pad2(e)}(?:v\\d)?(?=\\D)`), // "05...." al inicio
        new RegExp(`^0?${e}(?:v\\d)?(?=\\.(?:srt|ass|ssa|vtt|zip)$)`), // "5.srt" o "05.srt"
        // Series largas con numeración de 3 dígitos: "Sailor_Moon_001.srt".
        new RegExp(`[-_\\s\\[]${pad3}(?:v\\d)?(?=[.\\s_\\-\\]\\(\\)]|$)`),
        new RegExp(`^${pad3}(?:v\\d)?(?=\\D)`),
      ];
      for (const p of pats) {
        if (p.test(n)) {
          score = Math.max(score, 78);
          break;
        }
      }
    }
    // Packs .zip de temporada completa (p. ej. "Crystal S2 (01-13).zip" o "1-200.zip").
    // Evita confundir un .zip de otro episodio suelto (p. ej. "Frieren - 02.zip") con un pack.
    if (score < 0 && isZip && !sxe) {
      const seasonMatch =
        /(?:^|[\s(\[_-])(?:season\s*|s)(\d{1,2})(?=[\s)\]_.-]|$)|(\d{1,2})(?:st|nd|rd|th)\s+season/.exec(
          n
        );
      const zipSeason = seasonMatch ? Number(seasonMatch[1] || seasonMatch[2]) : null;
      const range = /(?:^|[\s(\[_-])0?(\d{1,3})\s*[-~～]\s*0?(\d{1,3})(?:[\s)\]_.-]|$)/.exec(n);
      if (range) {
        const lo = Number(range[1]);
        const hi = Number(range[2]);
        if (lo <= e && e <= hi && hi - lo >= 1 && hi <= 999) {
          if (zipSeason !== null && s !== null) {
            // Pack con temporada explícita + rango (p. ej. "Crystal S2 (01-13).zip"):
            // gana a archivos sueltos sin temporada (78) y descarta packs de otra temporada.
            score = zipSeason === s ? 95 : -1;
          } else {
            score = 40;
          }
        }
      } else {
        const looksLikeSingleEp =
          /(?:第|[-_\s\[])0?\d{1,3}話/.test(n) ||
          /[-_\s\[]ep?\s?\d{1,3}(?:v\d)?(?=\D|$)/.test(n) ||
          /[-_\s\[]\d{2,3}(?:v\d)?(?=[.\s_\-\]\(\)]|$)/.test(n) ||
          /^\d{2,3}(?:v\d)?(?=\D)/.test(n);
        if (!looksLikeSingleEp) {
          if (zipSeason !== null && s !== null) {
            score = zipSeason === s ? 35 : -1;
          } else {
            score = 20;
          }
        }
      }
    }
    if (score >= 45 && isZip) score -= 5; // prefiere archivo suelto ante mismo empate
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

function selectKitsunekkoPick(allFiles, folderName, season, episode, absEpisode = null) {
  const folderSeason = folderSeasonNumber(normalizeName(folderName || ''));
  const relPick = pickBestFile(allFiles, season, episode);
  // En carpetas planas (sin temporada en el nombre) para temporadas 2+, si no
  // hubo match explícito de temporada (S02E01 o S2 (01-13).zip -> score >= 90)
  // y conocemos el episodio absoluto (p. ej. Sailor Moon S2E1 = 47), preferimos
  // el archivo con numeración absoluta.
  if (
    absEpisode &&
    season !== null &&
    season !== undefined &&
    Number(season) > 1 &&
    folderSeason === null &&
    (!relPick || relPick.score < 90)
  ) {
    const absPick = pickBestFile(allFiles, null, absEpisode);
    if (absPick) return { pick: absPick, pickSeason: null, pickEpisode: absEpisode };
  }
  return relPick ? { pick: relPick, pickSeason: season, pickEpisode: episode } : null;
}

async function kkFetchCues(langDir, titles, season, episode, absEpisode = null) {
  const folders = await kkFindFolders(langDir, titles, season, 3);
  if (!folders.length) return null;
  for (const folder of folders) {
    try {
      const { files, subdirs } = await kkListFolder(langDir, folder);
      const allFiles = [...files];
      // Un nivel de subcarpetas (temporadas sueltas).
      for (const sd of subdirs.slice(0, 6)) {
        try {
          const html = await fetchText(
            `${KK_BASE}/dirlist.php?dir=${encodeURIComponent(sd.dir)}`,
            {},
            TIMEOUT.kitsunekko
          );
          const re = /href="(subtitles\/[^"]+)"/g;
          let m;
          while ((m = re.exec(html)) !== null) {
            allFiles.push(kkBuildFileEntry(m[1]));
          }
        } catch {
          // Subcarpeta ilegible: se ignora.
        }
      }
      const chosen = selectKitsunekkoPick(allFiles, folder, season, episode, absEpisode);
      if (!chosen) continue;
      const cues = await fileToCues(chosen.pick, chosen.pickSeason, chosen.pickEpisode, absEpisode);
      if (cues && cues.length) return cues;
    } catch {
      // Carpeta inaccesible: intenta la siguiente candidata.
    }
  }
  return null;
}

async function fileToCues(file, season, episode, absEpisode = null, timeoutMs = TIMEOUT.kitsunekko) {
  const buf = await fetchBuffer(file.url, {}, timeoutMs);
  if (ARCHIVE_EXT.test(file.name)) {
    const entries = unzipEntries(buf);
    const inner = [...entries.entries()]
      .filter(([name]) => SUB_EXT.test(name) && !name.startsWith('__MACOSX'))
      .map(([name, data]) => ({ name: name.split('/').pop(), data }));
    if (!inner.length) return null;
    const findBest = (s, e) => {
      let best = null;
      let bestScore = -1;
      for (const f of inner) {
        const sc = episodeScore(f.name, s, e);
        if (sc > bestScore) {
          bestScore = sc;
          best = f;
        }
      }
      return { best, bestScore };
    };
    let { best: chosen, bestScore } = findBest(season, episode);
    // Si el zip es de una temporada concreta (p. ej. S2) pero sus archivos
    // internos usan numeración absoluta (14..26), probamos con absEpisode.
    if ((!chosen || bestScore < 0) && absEpisode && absEpisode !== episode) {
      const alt = findBest(null, absEpisode);
      if (alt.best && alt.bestScore >= 0) {
        chosen = alt.best;
        bestScore = alt.bestScore;
      }
    }
    if (!chosen || bestScore < 0) {
      // Si es una serie, solo aceptamos el archivo sin match interno si el propio
      // .zip ya coincidía con el episodio y contiene un único subtítulo.
      const outerBase = file.baseScore !== undefined ? file.baseScore : file.score;
      if (
        episode !== null &&
        episode !== undefined &&
        (inner.length > 1 || (outerBase !== undefined && outerBase < 50))
      ) {
        return null;
      }
      chosen = inner.sort((a, b) => b.data.length - a.data.length)[0];
    }
    return parseSubtitles(decodeSubtitleBuffer(chosen.data), chosen.name);
  }
  return parseSubtitles(decodeSubtitleBuffer(buf), file.name);
}

// ---------------------------------------------------------------------------
// Jimaku (jimaku.cc; solo japonés de anime y solo si hay JIMAKU_API_KEY en
// el entorno). Repositorio de subtítulos JP indexado por id de AniList; cubre
// series en emisión que Kitsunekko aún no tiene, con pistas ja[cc] ripeadas
// de Netflix JP / ABEMA. La llave es gratis: cuenta en jimaku.cc → /account.
// Sin llave se salta en silencio, igual que OpenSubtitles.
// ---------------------------------------------------------------------------

const JIMAKU_BASE = 'https://jimaku.cc/api';

function jimakuEnabled() {
  return Boolean(process.env.JIMAKU_API_KEY);
}

async function jimakuFetchJson(path) {
  const res = await fetchWithTimeout(
    `${JIMAKU_BASE}${path}`,
    {
      headers: {
        Authorization: process.env.JIMAKU_API_KEY,
        Accept: 'application/json',
      },
    },
    TIMEOUT.jimaku
  );
  if (!res.ok) return null;
  return res.json();
}

async function jimakuFindEntryId(anilistId) {
  const key = `jimaku-entry|${anilistId}`;
  const cached = jimakuCache.get(key);
  if (cached !== undefined) return cached;
  let entryId = null;
  let cacheable = false;
  try {
    const json = await jimakuFetchJson(
      `/entries/search?anilist_id=${encodeURIComponent(anilistId)}`
    );
    if (Array.isArray(json)) {
      cacheable = true;
      const match =
        json.find((e) => e && Number(e.anilist_id) === Number(anilistId)) || json[0];
      if (match && match.id) entryId = Number(match.id);
    }
  } catch {
    // Sin red o API caída: se degrada a null sin envenenar la caché.
  }
  if (cacheable) jimakuCache.set(key, entryId, 6 * HOUR);
  return entryId;
}

// Elección de archivo de Jimaku para un episodio (función pura, testeable).
// Por episodio suele haber varias pistas JP de cortes distintos; se prefiere:
// (a) .srt sobre .ass — el .ass trae estilos que la fusión no aprovecha;
// (b) rips de closed captions de streaming (Netflix / ABEMA, marcados ja[cc])
//     sobre extracciones fansub — los CC calzan mejor con los releases web;
// (c) se evitan los marcados "Has Mistakes" si hay cualquier alternativa.
// El episodio debe calzar según episodeScore (mismos patrones que Kitsunekko).
function pickJimakuFile(files, season, episode) {
  let best = null;
  const sNum = season === null || season === undefined ? null : Number(season);
  for (const f of files || []) {
    if (!f || !f.name || !f.url) continue;
    const isSub = SUB_EXT.test(f.name);
    const isZip = ARCHIVE_EXT.test(f.name);
    if (!isSub && !isZip) continue;
    const n = f.name.toLowerCase();
    // Si el archivo declara explícitamente otra temporada (p. ej. S01E05 cuando
    // pedimos temporada 2), lo descartamos para no mezclar temporadas.
    const sxe = /s(\d{1,2})e(\d{1,3})/.exec(n);
    if (sxe && sNum !== null && Number(sxe[1]) !== sNum) continue;
    const base = episodeScore(f.name, season, episode);
    if (base < 0) continue;
    let score = base;
    if (/\.srt$/i.test(f.name)) score += 30;
    else if (/\.vtt$/i.test(f.name)) score += 10;
    if (n.includes('netflix') || n.includes('abema') || n.includes('ja[cc]')) score += 20;
    const hasMistakes = n.includes('has mistakes');
    const size = Number(f.size) || 0;
    const isBetter =
      !best ||
      (!hasMistakes && best.hasMistakes) ||
      (hasMistakes === best.hasMistakes &&
        (score > best.score || (score === best.score && size > best.size)));
    if (isBetter) {
      best = { name: f.name, url: f.url, score, baseScore: base, hasMistakes, size };
    }
  }
  return best;
}

async function jimakuListFiles(entryId, episode) {
  const key = `jimaku-files|${entryId}|${episode === null || episode === undefined ? 'all' : episode}`;
  const cached = jimakuCache.get(key);
  if (cached !== undefined) return cached;
  let files = null;
  try {
    const qs =
      episode === null || episode === undefined
        ? ''
        : `?episode=${encodeURIComponent(episode)}`;
    const json = await jimakuFetchJson(`/entries/${entryId}/files${qs}`);
    if (Array.isArray(json)) files = json;
  } catch {
    // Igual que el resto de fuentes: cualquier fallo degrada a null.
  }
  // En series en emisión un listado vacío puede llenarse minutos después: TTL corto.
  if (files) jimakuCache.set(key, files, files.length ? 6 * HOUR : 15 * MINUTE);
  return files;
}

async function jimakuFetchCues(anilistId, season, episode) {
  if (!jimakuEnabled() || !anilistId) return null;
  const entryId = await jimakuFindEntryId(anilistId);
  if (!entryId) return null;
  let files = await jimakuListFiles(entryId, episode);
  let pick = files ? pickJimakuFile(files, season, episode) : null;
  if (!pick) {
    // El filtro ?episode= de Jimaku puede no calzar con la numeración de la
    // entrada (p. ej. numeración absoluta); se reintenta con la lista completa
    // y episodeScore decide.
    files = await jimakuListFiles(entryId, null);
    pick = files ? pickJimakuFile(files, season, episode) : null;
  }
  if (!pick) return null;
  return fileToCues(pick, season, episode, null, TIMEOUT.jimaku);
}

// ---------------------------------------------------------------------------
// OpenSubtitles v3 (addon público de Stremio, sin llave ni cuota de 20/día).
// Sirve .srt UTF-8 directos por IMDb para EN, ES y respaldo de JP.
// ---------------------------------------------------------------------------

const OS_V3_BASE = 'https://opensubtitles-v3.strem.io';
const OS_V3_LANG = { en: 'eng', es: 'spa', ja: 'jpn' };

function pickOsV3Sub(subtitles, lang) {
  const target = OS_V3_LANG[lang];
  if (!target || !Array.isArray(subtitles)) return null;
  let best = null;
  for (const s of subtitles) {
    if (!s || !s.url || s.lang !== target) continue;
    let score = 10;
    const name = String(s.subtitleFileName || s.movieReleaseName || '').toLowerCase();
    if (/\.srt$/i.test(name)) score += 20;
    if (String(s.SubEncoding || '').toLowerCase() === 'utf-8') score += 10;
    if (/webrip|web-?dl|netflix|nf\b|crunchyroll|\bcr\b/.test(name)) score += 15;
    if (/hi\b|sdh|hearing/.test(name)) score -= 5;
    if (!best || score > best.score) best = { url: s.url, name: name || 'osv3.srt', score };
  }
  return best;
}

async function osV3FetchCues(lang, type, imdbId, season, episode) {
  if (!imdbId || !OS_V3_LANG[lang]) return null;
  const isEp = episode !== null && episode !== undefined;
  const stremioType = isEp ? 'series' : 'movie';
  const idPart = isEp ? `${imdbId}:${season || 1}:${episode}` : imdbId;
  const searchKey = `osv3-s|${stremioType}|${idPart}`;

  let list = osV3SearchCache.get(searchKey);
  if (list === undefined) {
    try {
      const res = await fetchWithTimeout(
        `${OS_V3_BASE}/subtitles/${stremioType}/${encodeURIComponent(idPart)}.json`,
        { headers: { Accept: 'application/json' } },
        TIMEOUT.osV3
      );
      if (res.ok) {
        const json = await res.json();
        list = Array.isArray(json && json.subtitles) ? json.subtitles : [];
        osV3SearchCache.set(searchKey, list, list.length ? 6 * HOUR : 15 * MINUTE);
      } else {
        list = null;
      }
    } catch {
      list = null;
    }
  }
  if (!list || !list.length) return null;

  const pick = pickOsV3Sub(list, lang);
  if (!pick) return null;
  const fileKey = `osv3-f|${pick.url}`;
  const cachedText = osV3FileCache.get(fileKey);
  if (cachedText) return parseSubtitles(cachedText, pick.name);

  try {
    const buf = await fetchBuffer(pick.url, {}, TIMEOUT.osV3);
    const text = decodeSubtitleBuffer(buf);
    const cues = parseSubtitles(text, pick.name);
    if (cues.length) {
      osV3FileCache.set(fileKey, text, 24 * HOUR);
      return cues;
    }
  } catch {
    // Falla la descarga: se degradará al API oficial de OpenSubtitles.
  }
  return null;
}

// ---------------------------------------------------------------------------
// OpenSubtitles (solo si hay OPENSUBTITLES_API_KEY en el entorno;
// con OPENSUBTITLES_USERNAME + OPENSUBTITLES_PASSWORD usa /login JWT para
// aprovechar la cuota completa de 20 descargas/día de la cuenta gratis)
// ---------------------------------------------------------------------------

const OS_BASE = 'https://api.opensubtitles.com/api/v1';

function osEnabled() {
  return Boolean(process.env.OPENSUBTITLES_API_KEY);
}

function osHasLogin() {
  return Boolean(process.env.OPENSUBTITLES_USERNAME && process.env.OPENSUBTITLES_PASSWORD);
}

async function osGetAuth(forceRefresh = false) {
  if (!osHasLogin()) return { token: null, baseUrl: OS_BASE };
  const key = `os-auth|${process.env.OPENSUBTITLES_USERNAME}`;
  if (!forceRefresh) {
    const cached = osAuthCache.get(key);
    if (cached) return cached;
  }
  try {
    const res = await fetchWithTimeout(`${OS_BASE}/login`, {
      method: 'POST',
      headers: {
        'Api-Key': process.env.OPENSUBTITLES_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        username: process.env.OPENSUBTITLES_USERNAME,
        password: process.env.OPENSUBTITLES_PASSWORD,
      }),
    });
    if (res.ok) {
      const json = await res.json();
      if (json && json.token) {
        const host = json.base_url
          ? String(json.base_url).replace(/^https?:\/\//, '').replace(/\/+$/, '')
          : '';
        const baseUrl = host ? `https://${host}/api/v1` : OS_BASE;
        const auth = { token: json.token, baseUrl };
        osAuthCache.set(key, auth, 23 * HOUR);
        return auth;
      }
    }
  } catch {
    // Si falla el login, seguimos con modo API-Key sin token.
  }
  return { token: null, baseUrl: OS_BASE };
}

function osHeaders(token, extra = {}) {
  const h = {
    'Api-Key': process.env.OPENSUBTITLES_API_KEY,
    Accept: 'application/json',
    ...extra,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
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
  let cacheable = false;
  try {
    const auth = await osGetAuth();
    const res = await fetchWithTimeout(`${auth.baseUrl}/subtitles?${params}`, {
      headers: osHeaders(auth.token),
    });
    if (res.ok) {
      cacheable = true;
      const json = await res.json();
      const items = (json.data || []).filter(
        (d) => d.attributes && d.attributes.files && d.attributes.files.length
      );
      if (items.length) fileId = items[0].attributes.files[0].file_id;
    }
  } catch {
    // Sin red o API caída: se degrada a null sin envenenar la caché.
  }
  if (cacheable) osSearchCache.set(key, fileId, 6 * HOUR);
  return fileId;
}

async function osRequestDownload(fileId, forceRefresh = false) {
  const auth = await osGetAuth(forceRefresh);
  const res = await fetchWithTimeout(`${auth.baseUrl}/download`, {
    method: 'POST',
    headers: osHeaders(auth.token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ file_id: fileId }),
  });
  if (res.status === 401 && auth.token && !forceRefresh) {
    return osRequestDownload(fileId, true);
  }
  return res;
}

function pickOsQueryMatch(items, titles, season, episode) {
  const normTitles = (titles || []).map(normalizeName).filter(Boolean);
  const eNum = episode === null || episode === undefined ? null : Number(episode);
  const sNum = season === null || season === undefined ? null : Number(season);
  let best = null;
  for (const item of items || []) {
    const attr = item && item.attributes;
    if (!attr || !attr.files || !attr.files.length) continue;
    const fd = attr.feature_details || {};
    if (eNum !== null && fd.episode_number != null && Number(fd.episode_number) !== eNum) {
      continue;
    }
    if (sNum !== null && fd.season_number != null && Number(fd.season_number) !== sNum) {
      continue;
    }
    const structuredNames = [fd.parent_title, fd.title].map(normalizeName).filter(Boolean);
    const releaseName = normalizeName(attr.release || '');
    let titleScore = 0;
    if (structuredNames.length) {
      for (const cn of structuredNames) {
        for (const tn of normTitles) {
          const sc = scoreFolder(cn, tn);
          if (sc > titleScore) titleScore = sc;
        }
      }
      // Si OpenSubtitles trae título estructurado (parent_title/title), exigimos
      // coincidencia exacta o sin sufijo de temporada (>=95) para no cruzar
      // "Sailor Moon" con "Sailor Moon Crystal".
      if (titleScore < 95) continue;
    } else if (releaseName) {
      for (const tn of normTitles) {
        const sc = scoreFolder(releaseName, tn);
        if (sc > titleScore) titleScore = sc;
      }
      if (titleScore < 70) continue;
    } else {
      continue;
    }
    const dl = Number(attr.download_count) || 0;
    const seasonBonus =
      sNum !== null && fd.season_number != null && Number(fd.season_number) === sNum ? 10 : 0;
    const score = titleScore + seasonBonus;
    if (!best || score > best.score || (score === best.score && dl > best.dl)) {
      best = { fileId: attr.files[0].file_id, score, dl };
    }
  }
  return best ? best.fileId : null;
}

async function osFindFileIdByQuery(lang, titles, season, episode) {
  const queries = [...new Set((titles || []).filter(Boolean))].slice(0, 2);
  if (!queries.length) return null;

  for (const query of queries) {
    const params = new URLSearchParams({
      query,
      languages: lang,
      order_by: 'download_count',
      order_direction: 'desc',
    });
    if (episode !== null && episode !== undefined) {
      params.set('type', 'episode');
      params.set('episode_number', String(episode));
      if (season !== null && season !== undefined) params.set('season_number', String(season));
    } else {
      params.set('type', 'movie');
    }
    const key = `os-q|${params.toString()}`;
    const cached = osSearchCache.get(key);
    if (cached !== undefined) {
      if (cached) return cached;
      continue;
    }

    let fileId = null;
    let cacheable = false;
    try {
      const auth = await osGetAuth();
      const res = await fetchWithTimeout(`${auth.baseUrl}/subtitles?${params}`, {
        headers: osHeaders(auth.token),
      });
      if (res.ok) {
        cacheable = true;
        const json = await res.json();
        fileId = pickOsQueryMatch(json.data || [], titles, season, episode);
      }
    } catch {
      // Sin red o API caída: no se envenena la caché.
    }
    if (cacheable) osSearchCache.set(key, fileId, 6 * HOUR);
    if (fileId) return fileId;
  }
  return null;
}

async function osDownloadByFileId(fileId) {
  if (!fileId) return null;
  const cacheKey = `os-file|${fileId}`;
  const cached = osFileCache.get(cacheKey);
  if (cached) return parseSubtitles(cached, 'os.srt');

  const res = await osRequestDownload(fileId);
  if (!res.ok) return null;
  const json = await res.json();
  if (!json.link) return null;
  const buf = await fetchBuffer(json.link, {}, TIMEOUT.osApi);
  const text = decodeSubtitleBuffer(buf);
  osFileCache.set(cacheKey, text, 24 * HOUR);
  return parseSubtitles(text, json.file_name || 'os.srt');
}

async function osFetchCues(lang, imdbId, season, episode, fallbackTitles = null) {
  let fileId = imdbId ? await osFindFileId(lang, imdbId, season, episode) : null;
  if (!fileId && fallbackTitles) {
    const resolved =
      typeof fallbackTitles === 'function' ? await fallbackTitles() : fallbackTitles;
    if (resolved && resolved.length) {
      fileId = await osFindFileIdByQuery(lang, resolved, season, episode);
    }
  }
  return osDownloadByFileId(fileId);
}

// ---------------------------------------------------------------------------
// Entrada principal: busca un idioma con el mejor orden de fuentes.
// - Japonés: Jimaku primero (si hay JIMAKU_API_KEY; series, anime y películas),
//   luego Kitsunekko, luego OpenSubtitles v3 (gratis) y por último API oficial.
// - Inglés / Español: OpenSubtitles v3 (sin cuota diaria) primero y API oficial
//   de OpenSubtitles como respaldo (incluye búsqueda por título para Kitsu).
// Soporta IDs de IMDb (tt...), Kitsu (kitsu:<id>:<ep>) y AniList
// (anilist:<id>:<ep>).
// ---------------------------------------------------------------------------

async function resolveAnilistIdForJimaku(type, imdbId, kitsuInfo, season) {
  if (kitsuInfo && kitsuInfo.anilistId) return kitsuInfo.anilistId;
  if (!imdbId) return null;
  if (TITLE_OVERRIDES[imdbId] && TITLE_OVERRIDES[imdbId].anilistId && (!season || Number(season) <= 1)) {
    return TITLE_OVERRIDES[imdbId].anilistId;
  }
  const fb = await fribbLookupImdb(imdbId, season);
  if (fb && fb.anilistId) return fb.anilistId;
  return getAnilistId(type, imdbId, season);
}

async function findSubtitle(lang, ctx) {
  const { type, imdbId: rawImdbId, kitsuId, anilistId: rawAnilistId, malId, tmdbId, season, episode } = ctx;
  let imdbId = rawImdbId || null;
  let anilistId = rawAnilistId || null;
  let kitsuInfo = null;
  let anilistInfo = null;
  let extraSeason = null;

  // Resuelve mal: o tmdb: vía Fribb para obtener anilistId e imdbId.
  if (!anilistId && !imdbId && malId) {
    const fb = await fribbLookupMal(malId);
    if (fb) {
      if (fb.anilistId) anilistId = String(fb.anilistId);
      if (fb.imdbId) imdbId = fb.imdbId;
      if (fb.season) extraSeason = fb.season;
    }
  } else if (!anilistId && !imdbId && tmdbId) {
    const fb = await fribbLookupTmdb(tmdbId, season);
    if (fb) {
      if (fb.anilistId) anilistId = String(fb.anilistId);
      if (fb.imdbId) imdbId = fb.imdbId;
      if (fb.season) extraSeason = fb.season;
    }
  }

  // Para japonés con anilistId directo, Jimaku corre primero SIN esperar a
  // Fribb/Cinemeta (ahorra varios segundos en arranque frío en Vercel/TV).
  if (lang === 'ja' && anilistId && jimakuEnabled()) {
    try {
      const cues = await jimakuFetchCues(Number(anilistId), season, episode);
      if (cues && cues.length) return { cues, source: 'jimaku' };
    } catch {
      // Jimaku caído, sin la serie o sin el episodio: seguimos con respaldos.
    }
  }

  if (kitsuId) {
    kitsuInfo = await getKitsuInfo(kitsuId);
    if (kitsuInfo && kitsuInfo.imdbId && !imdbId) imdbId = kitsuInfo.imdbId;
  }
  if (anilistId) {
    anilistInfo = await getAnilistInfo(anilistId, type);
    if (anilistInfo && anilistInfo.imdbId && !imdbId) imdbId = anilistInfo.imdbId;
  }

  const isEpisode = episode !== null && episode !== undefined;
  const effectiveSeason =
    season !== null && season !== undefined
      ? season
      : (kitsuInfo && kitsuInfo.seasonFromTitle) ||
        (anilistInfo && anilistInfo.season) ||
        extraSeason ||
        null;

  // 1. Japonés: Jimaku primero cuando hay llave (series, anime y películas).
  if (lang === 'ja' && !anilistId && jimakuEnabled()) {
    try {
      const jimakuAnilistId = await resolveAnilistIdForJimaku(type, imdbId, kitsuInfo, season);
      if (jimakuAnilistId) {
        // Para Kitsu (sin season explícito en el ID), pasamos season tal cual (null)
        // porque el anilist_id de Kitsu ya apunta a la temporada exacta.
        const cues = await jimakuFetchCues(jimakuAnilistId, season, episode);
        if (cues && cues.length) return { cues, source: 'jimaku' };
      }
    } catch {
      // Jimaku caído, sin la serie o sin el episodio: siguiente fuente.
    }
  }

  // 2. Japonés: Kitsunekko (sin llave; respaldo de Jimaku o principal si no hay JIMAKU_API_KEY).
  const kkDir = KK_DIRS[lang];
  if (kkDir) {
    try {
      const titles = kitsuInfo
        ? kitsuInfo.titles
        : anilistInfo
          ? anilistInfo.titles
          : imdbId
            ? await getTitles(type, imdbId)
            : [];
      if (titles.length) {
        let absEpisode = null;
        if (imdbId && isEpisode && effectiveSeason && Number(effectiveSeason) > 1) {
          const offset = await getSeasonOffset(type, imdbId, effectiveSeason);
          if (offset > 0) absEpisode = offset + Number(episode);
        }
        const cues = await kkFetchCues(kkDir, titles, effectiveSeason, episode, absEpisode);
        if (cues && cues.length) return { cues, source: 'kitsunekko' };
      }
    } catch {
      // Kitsunekko caído o sin la serie: se intenta la siguiente fuente.
    }
  }

  // 3. OpenSubtitles v3 de Stremio (gratis, sin API key ni límite de 20/día).
  // Se omite si el IMDb está en TITLE_OVERRIDES (IDs con colisión/ausentes en Cinemeta).
  if (imdbId && !TITLE_OVERRIDES[imdbId]) {
    try {
      const cues = await osV3FetchCues(lang, type, imdbId, effectiveSeason, episode);
      if (cues && cues.length) return { cues, source: 'opensubtitles-v3' };
    } catch {
      // Siguiente fuente.
    }
  }

  // 4. OpenSubtitles API oficial (con OPENSUBTITLES_API_KEY; soporta búsqueda por título).
  if (osEnabled()) {
    try {
      // Resolución lazy de títulos: solo llama a getTitles si la búsqueda por
      // imdb_id en OpenSubtitles no encontró nada, evitando frenar hits directos.
      const fallbackTitles = kitsuInfo
        ? kitsuInfo.titles
        : anilistInfo
          ? anilistInfo.titles
          : imdbId
            ? () => getTitles(type, imdbId)
            : null;
      const cues = await osFetchCues(lang, imdbId, effectiveSeason, episode, fallbackTitles);
      if (cues && cues.length) return { cues, source: 'opensubtitles' };
    } catch {
      // Igual: degradar con elegancia.
    }
  }
  return null;
}

module.exports = {
  findSubtitle,
  getTitles,
  getSeasonOffset,
  getAnilistId,
  getKitsuInfo,
  getAnilistInfo,
  fribbLookupAnilist,
  buildFribbIndex,
  osEnabled,
  jimakuEnabled,
  pickJimakuFile,
  pickOsV3Sub,
  pickOsQueryMatch,
  jimakuFetchCues,
  episodeScore,
  pickBestFile,
  selectKitsunekkoPick,
  kkBuildFileEntry,
  kkRankFolders,
};
