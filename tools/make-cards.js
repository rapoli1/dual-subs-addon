#!/usr/bin/env node
'use strict';

// Genera ~10 tarjetas de Anki por episodio desde los subtítulos duales.
// Corre LOCAL en tu máquina; no es parte del addon en línea.
//
// Uso A — desde dos archivos de subtítulos que ya tengas:
//   node tools/make-cards.js --jp frieren-jp.srt --en frieren-en.srt
//
// Uso B — por id de IMDb, reutilizando las fuentes del addon
// (Kitsunekko para el JP de anime; OpenSubtitles para el segundo idioma,
// con la llave en la variable de entorno OPENSUBTITLES_API_KEY):
//   node tools/make-cards.js --id tt22248376:1:1
//   node tools/make-cards.js --id tt0816692 --lang es
//
// Opciones:
//   --mode MODO     grammar (default, gramática N4–N3) o vocab (vocabulario clave vía Jisho/JMdict)
//   --count N       tarjetas a generar (default 10)
//   --lang en|es    segundo idioma en el modo --id (default en)
//   --addon URL     descarga el SRT dual ya fusionado desde tu addon en Vercel (sin llaves locales)
//   --tag TAG       etiqueta de episodio/serie en Anki (default: derivada del título o archivo)
//   --out FILE      archivo TSV de salida (default: tarjetas-<id o 'episodio'>.tsv)
//   --anki          envía las tarjetas directo a Anki vía AnkiConnect (sin importar TSV a mano)
//   --deck NOMBRE   mazo destino para --anki (default: "Dual Subs" o "Dual Subs::Vocabulario")
//   --model NOMBRE  tipo de nota para --anki (default: "Dual Subs JP" o "Dual Subs Vocab")
//   --no-furigana   desactiva la generación automática de furigana (<ruby>) en macOS
//   --anki-url URL  endpoint de AnkiConnect (default: $ANKICONNECT_URL o http://127.0.0.1:8765)
//
// El TSV se importa en Anki con Archivo → Importar; con --anki se insertan directo
// si tienes Anki abierto con el complemento AnkiConnect (código 2055492159).

const fs = require('fs');
const path = require('path');
const { parseSubtitles, decodeSubtitleBuffer, alignSecondaryCues } = require('../lib/subs');
const {
  DUAL_SUBS_MODEL,
  DUAL_SUBS_VOCAB_MODEL,
  alignPairs,
  pairsFromDualSrt,
  selectCards,
  cardsToTsv,
  buildAnkiConnectNotes,
  sanitizeTag,
} = require('../lib/cards');
const { tokenizeBatch, fetchAnilistGlossary } = require('../lib/furigana');
const { selectVocabCards } = require('../lib/vocab');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

function readCuesFromFile(file) {
  const buf = fs.readFileSync(file);
  return parseSubtitles(decodeSubtitleBuffer(buf), file);
}

function inferType(rawId) {
  const parts = String(rawId).split(':');
  return parts.length >= 3 ? 'series' : 'movie';
}

async function pairsFromAddon(addonBase, rawId, lang) {
  const { parseStremioId } = require('../lib/handler');
  const raw = String(rawId);
  const type = inferType(raw);
  const base = String(addonBase).replace(/\/+$/, '').replace(/\/manifest\.json.*$/, '');
  const url = `${base}/file/${type}/${encodeURIComponent(raw)}/${lang}.srt`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`El addon respondió HTTP ${res.status} en ${url}`);
  }
  const text = await res.text();
  const cues = parseSubtitles(text, 'dual.srt');
  const pairs = pairsFromDualSrt(cues);
  const parsed = parseStremioId(type, raw);
  const idBase = sanitizeTag(
    parsed.kitsuId || parsed.anilistId || parsed.malId || parsed.tmdbId || parsed.imdbId || raw
  );
  const epSuffix =
    parsed.episode !== null && parsed.episode !== undefined
      ? parsed.season !== null && parsed.season !== undefined
        ? `_s${String(parsed.season).padStart(2, '0')}e${String(parsed.episode).padStart(2, '0')}`
        : `_e${String(parsed.episode).padStart(2, '0')}`
      : '';
  return { pairs, autoTag: `${idBase}${epSuffix}` };
}

async function cuesById(rawId, lang) {
  const { findSubtitle, getTitles, getKitsuInfo, getAnilistInfo } = require('../lib/sources');
  const { parseStremioId } = require('../lib/handler');
  const raw = String(rawId);
  const type = inferType(raw);
  const parsed = parseStremioId(type, raw);
  const { imdbId, kitsuId, anilistId, malId, tmdbId, season, episode } = parsed;
  const ctx = { type, ...parsed };
  const [jp, second, metaTitles] = await Promise.all([
    findSubtitle('ja', ctx),
    findSubtitle(lang, ctx),
    kitsuId
      ? getKitsuInfo(kitsuId)
          .then((k) => (k ? k.titles : []))
          .catch(() => [])
      : anilistId
        ? getAnilistInfo(anilistId, type)
            .then((a) => (a ? a.titles : []))
            .catch(() => [])
        : imdbId
          ? getTitles(type, imdbId).catch(() => [])
          : Promise.resolve([]),
  ]);
  const titleBase = sanitizeTag(
    (metaTitles && metaTitles[0]) || kitsuId || anilistId || malId || tmdbId || imdbId
  );
  const epSuffix =
    episode !== null && episode !== undefined
      ? season !== null && season !== undefined
        ? `_s${String(season).padStart(2, '0')}e${String(episode).padStart(2, '0')}`
        : `_e${String(episode).padStart(2, '0')}`
      : '';
  return { jp, second, autoTag: `${titleBase}${epSuffix}` };
}

async function ankiInvoke(url, action, params = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, version: 6, params }),
    });
  } catch (err) {
    throw new Error(
      `No pude conectar con AnkiConnect en ${url} (${err.message}). ` +
        'Abre Anki en tu computadora y verifica que el addon AnkiConnect (2055492159) esté instalado.'
    );
  }
  if (!res.ok) throw new Error(`AnkiConnect respondió HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`AnkiConnect (${action}): ${json.error}`);
  return json.result;
}

async function resolveAnilistIdForGlossary(rawId) {
  if (!rawId) return null;
  try {
    const { parseStremioId } = require('../lib/handler');
    const { getKitsuInfo, getAnilistId } = require('../lib/sources');
    const raw = String(rawId);
    const type = inferType(raw);
    const parsed = parseStremioId(type, raw);
    if (parsed.anilistId) return Number(parsed.anilistId);
    if (parsed.kitsuId) {
      const info = await getKitsuInfo(parsed.kitsuId);
      if (info && info.anilistId) return Number(info.anilistId);
    }
    if (parsed.imdbId) {
      const id = await getAnilistId(type, parsed.imdbId, parsed.season);
      if (id) return Number(id);
    }
  } catch {
    // Sin red o sin mapeo AniList: seguimos con el tokenizador normal.
  }
  return null;
}

async function ensureAnkiModel(url, modelDef) {
  const models = await ankiInvoke(url, 'modelNames');
  if (!Array.isArray(models) || !models.includes(modelDef.modelName)) {
    await ankiInvoke(url, 'createModel', {
      modelName: modelDef.modelName,
      inOrderFields: modelDef.inOrderFields,
      css: modelDef.css,
      cardTemplates: modelDef.cardTemplates,
    });
    return true;
  }
  const templates = {};
  for (const t of modelDef.cardTemplates) {
    templates[t.Name] = { Front: t.Front, Back: t.Back };
  }
  await ankiInvoke(url, 'updateModelTemplates', {
    model: { name: modelDef.modelName, templates },
  });
  await ankiInvoke(url, 'updateModelStyling', {
    model: { name: modelDef.modelName, css: modelDef.css },
  });
  return false;
}

async function pushToAnkiConnect(cards, { deck, model, url, extraTags }) {
  let modelCreated = false;
  if (model === DUAL_SUBS_MODEL.modelName) {
    modelCreated = await ensureAnkiModel(url, DUAL_SUBS_MODEL);
  } else if (model === DUAL_SUBS_VOCAB_MODEL.modelName) {
    modelCreated = await ensureAnkiModel(url, DUAL_SUBS_VOCAB_MODEL);
  }
  await ankiInvoke(url, 'createDeck', { deck });
  const notes = buildAnkiConnectNotes(cards, { deck, model, extraTags });
  const ids = await ankiInvoke(url, 'addNotes', { notes });
  const added = (ids || []).filter(Boolean).length;
  const skipped = notes.length - added;
  return { added, skipped, modelCreated };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode === 'vocab' ? 'vocab' : 'grammar';
  const count = Math.max(1, Number(args.count) || 10);
  const lang = args.lang === 'es' ? 'es' : 'en';

  let jpCues;
  let secondCues;
  let pairs;
  let offsetMs = 0;
  let label;
  let autoTag = '';

  const addonUrl =
    (typeof args.addon === 'string' && args.addon) || process.env.DUAL_SUBS_ADDON_URL || '';

  if (args.jp && args.en) {
    jpCues = readCuesFromFile(args.jp);
    secondCues = readCuesFromFile(args.en);
    label = 'episodio';
    autoTag = sanitizeTag(path.basename(args.jp, path.extname(args.jp)));
    if (!jpCues.length || !secondCues.length) {
      console.error('Alguno de los dos archivos no trajo cues legibles.');
      process.exit(1);
    }
  } else if (args.id && addonUrl) {
    label = String(args.id).replace(/[:]/g, '-');
    const res = await pairsFromAddon(addonUrl, args.id, lang);
    pairs = res.pairs;
    autoTag = res.autoTag;
    if (!pairs.length) {
      console.error(`El SRT del addon para ${args.id} no trajo líneas duales JP+${lang.toUpperCase()}.`);
      process.exit(1);
    }
  } else if (args.id) {
    label = String(args.id).replace(/[:]/g, '-');
    const { jp, second, autoTag: idTag } = await cuesById(args.id, lang);
    autoTag = idTag;
    if (!jp) {
      console.error(
        `Sin subtítulo en japonés para ${args.id}. En anime sale de Kitsunekko sin llave; ` +
          'para Jimaku configura JIMAKU_API_KEY o usa --addon https://<tu-proyecto>.vercel.app.'
      );
      process.exit(1);
    }
    if (!second) {
      console.error(
        `Hubo japonés pero no ${lang.toUpperCase()} para ${args.id}: el segundo idioma sale de ` +
          'OpenSubtitles v3 o OpenSubtitles API (OPENSUBTITLES_API_KEY).'
      );
      process.exit(1);
    }
    jpCues = jp.cues;
    secondCues = second.cues;
  } else {
    console.error(
      'Falta el origen: usa --jp/--en con dos archivos o --id con el id de IMDb/Kitsu/AniList. Ver la cabecera de este archivo.'
    );
    process.exit(1);
  }

  if (!pairs) {
    const aligned = alignSecondaryCues(jpCues, secondCues);
    offsetMs = aligned.offsetMs;
    pairs = alignPairs(jpCues, aligned.cues, { autoOffset: false });
  }

  let glossary = {};
  let anilistId = null;
  if (mode === 'vocab' || (args.anki && !args['no-furigana'])) {
    anilistId = await resolveAnilistIdForGlossary(args.id);
    glossary = anilistId ? await fetchAnilistGlossary(anilistId) : {};
  }

  const cards =
    mode === 'vocab'
      ? await selectVocabCards(pairs, count, { glossary })
      : selectCards(pairs, count);
  if (!cards.length) {
    console.error('No salieron tarjetas: las dos pistas no se solapan o todo cayó en los filtros.');
    process.exit(1);
  }

  const episodeTag = sanitizeTag(args.tag || autoTag);
  const extraTags = episodeTag ? [episodeTag] : [];

  if (offsetMs) {
    console.log(`Desfase JP↔${lang.toUpperCase()} corregido automáticamente: ${offsetMs > 0 ? '+' : ''}${offsetMs} ms`);
  }
  console.log(`Pares JP+${lang.toUpperCase()} alineados: ${pairs.length}`);
  console.log(`Tarjetas generadas (${mode}): ${cards.length} (meta: ${count})`);
  if (episodeTag) console.log(`Etiqueta de episodio: ${episodeTag}`);
  const glossaryCount = Object.keys(glossary).length;
  if (glossaryCount) {
    console.log(`Glosario de personajes (AniList ${anilistId}): ${glossaryCount} lecturas`);
  }
  for (const c of cards) {
    if (mode === 'vocab') {
      const lv = c.jlpt ? ` ${c.jlpt}` : '';
      console.log(`  ${c.word} (${c.reading}${lv}) — ${c.meaning} | ${c.jp}`);
    } else {
      const tag = c.patterns.length ? ` [${c.patterns[0]}]` : '';
      console.log(`  ${c.jp}${tag}`);
    }
  }

  if (args.anki) {
    const defaultDeck = mode === 'vocab' ? 'Dual Subs::Vocabulario' : 'Dual Subs';
    const defaultModel =
      mode === 'vocab' ? DUAL_SUBS_VOCAB_MODEL.modelName : DUAL_SUBS_MODEL.modelName;
    const deck = typeof args.deck === 'string' ? args.deck : defaultDeck;
    const model = typeof args.model === 'string' ? args.model : defaultModel;
    const ankiUrl =
      (typeof args['anki-url'] === 'string' && args['anki-url']) ||
      process.env.ANKICONNECT_URL ||
      'http://127.0.0.1:8765';
    let cardsToPush = cards;
    if (mode === 'grammar' && model === DUAL_SUBS_MODEL.modelName && !args['no-furigana']) {
      const tokenLists = tokenizeBatch(
        cards.map((c) => c.jp),
        { glossary }
      );
      cardsToPush = cards.map((c, i) => ({ ...c, tokens: tokenLists[i] }));
    } else if (mode === 'vocab' && args['no-furigana']) {
      cardsToPush = cards.map((c) => ({ ...c, tokens: null }));
    }
    const { added, skipped, modelCreated } = await pushToAnkiConnect(cardsToPush, {
      deck,
      model,
      url: ankiUrl,
      extraTags,
    });
    if (modelCreated) {
      console.log(`Tipo de nota "${model}" creado automáticamente en Anki.`);
    }
    console.log(
      `AnkiConnect (${deck} · ${model}): ${added} tarjetas añadidas${skipped ? `, ${skipped} omitidas por duplicadas` : ''}.`
    );
  }

  if (!args.anki || args.out) {
    const out = args.out || `tarjetas-${mode === 'vocab' ? 'vocab-' : ''}${label}.tsv`;
    const tsvCards =
      mode === 'vocab'
        ? cards.map((c) => ({
            ...c,
            patterns: [`${c.word} (${c.reading}): ${c.meaning}`],
          }))
        : cards;
    fs.writeFileSync(out, cardsToTsv(tsvCards, { lang, extraTags }), 'utf8');
    console.log(`Archivo: ${out} — impórtalo en Anki con Archivo → Importar.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err && err.message}`);
  process.exit(1);
});
