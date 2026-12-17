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
//   --count N    tarjetas a generar (default 10)
//   --lang en|es segundo idioma en el modo --id (default en)
//   --tag TAG    etiqueta de episodio/serie en Anki (default: derivada del título o archivo)
//   --out FILE   archivo TSV de salida (default: tarjetas-<id o 'episodio'>.tsv)
//
// El TSV se importa en Anki con Archivo → Importar; las columnas ya vienen
// declaradas en la cabecera del archivo.

const fs = require('fs');
const path = require('path');
const { parseSubtitles, decodeSubtitleBuffer, alignSecondaryCues } = require('../lib/subs');
const { alignPairs, selectCards, cardsToTsv, sanitizeTag } = require('../lib/cards');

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

async function cuesById(rawId, lang) {
  const { findSubtitle, getTitles } = require('../lib/sources');
  const parts = String(rawId).split(':');
  const imdbId = parts[0];
  const isSeries = parts.length >= 3;
  const ctx = {
    type: isSeries ? 'series' : 'movie',
    imdbId,
    season: isSeries ? Number(parts[1]) : null,
    episode: isSeries ? Number(parts[2]) : null,
  };
  const [jp, second, titles] = await Promise.all([
    findSubtitle('ja', ctx),
    findSubtitle(lang, ctx),
    getTitles(ctx.type, imdbId).catch(() => []),
  ]);
  const titleBase = sanitizeTag((titles && titles[0]) || imdbId);
  const epSuffix = isSeries
    ? `_s${String(ctx.season).padStart(2, '0')}e${String(ctx.episode).padStart(2, '0')}`
    : '';
  return { jp, second, autoTag: `${titleBase}${epSuffix}` };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const count = Math.max(1, Number(args.count) || 10);
  const lang = args.lang === 'es' ? 'es' : 'en';

  let jpCues;
  let secondCues;
  let label;
  let autoTag = '';

  if (args.jp && args.en) {
    jpCues = readCuesFromFile(args.jp);
    secondCues = readCuesFromFile(args.en);
    label = 'episodio';
    autoTag = sanitizeTag(path.basename(args.jp, path.extname(args.jp)));
    if (!jpCues.length || !secondCues.length) {
      console.error('Alguno de los dos archivos no trajo cues legibles.');
      process.exit(1);
    }
  } else if (args.id) {
    label = String(args.id).replace(/[:]/g, '-');
    const { jp, second, autoTag: idTag } = await cuesById(args.id, lang);
    autoTag = idTag;
    if (!jp) {
      console.error(
        `Sin subtítulo en japonés para ${args.id}. En anime sale de Kitsunekko sin llave; ` +
          'el resto de títulos necesita OPENSUBTITLES_API_KEY.'
      );
      process.exit(1);
    }
    if (!second) {
      console.error(
        `Hubo japonés pero no ${lang.toUpperCase()} para ${args.id}: el segundo idioma sale de ` +
          'OpenSubtitles y necesita la API key gratis en la variable OPENSUBTITLES_API_KEY.'
      );
      process.exit(1);
    }
    jpCues = jp.cues;
    secondCues = second.cues;
  } else {
    console.error(
      'Falta el origen: usa --jp/--en con dos archivos o --id con el id de IMDb. Ver la cabecera de este archivo.'
    );
    process.exit(1);
  }

  const { cues: alignedSecond, offsetMs } = alignSecondaryCues(jpCues, secondCues);
  const pairs = alignPairs(jpCues, alignedSecond, { autoOffset: false });
  const cards = selectCards(pairs, count);
  if (!cards.length) {
    console.error('No salieron tarjetas: las dos pistas no se solapan o todo cayó en los filtros.');
    process.exit(1);
  }

  const episodeTag = sanitizeTag(args.tag || autoTag);
  const out = args.out || `tarjetas-${label}.tsv`;
  fs.writeFileSync(
    out,
    cardsToTsv(cards, { lang, extraTags: episodeTag ? [episodeTag] : [] }),
    'utf8'
  );

  if (offsetMs) {
    console.log(`Desfase JP↔${lang.toUpperCase()} corregido automáticamente: ${offsetMs > 0 ? '+' : ''}${offsetMs} ms`);
  }
  console.log(`Pares JP+${lang.toUpperCase()} alineados: ${pairs.length}`);
  console.log(`Tarjetas generadas: ${cards.length} (meta: ${count})`);
  if (episodeTag) console.log(`Etiqueta de episodio: ${episodeTag}`);
  for (const c of cards) {
    const tag = c.patterns.length ? ` [${c.patterns[0]}]` : '';
    console.log(`  ${c.jp}${tag}`);
  }
  console.log(`Archivo: ${out} — impórtalo en Anki con Archivo → Importar.`);
}

main().catch((err) => {
  console.error(`Error: ${err && err.message}`);
  process.exit(1);
});
