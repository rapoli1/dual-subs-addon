'use strict';

const { alignSecondaryCues } = require('./subs');

// Generación local de tarjetas de Anki desde las dos pistas de subtítulos.
// NO es parte del addon en línea: corre en la máquina del usuario con
// tools/make-cards.js. Toma las cues JP y las del segundo idioma, las
// empareja por solape de tiempos (la misma idea que la fusión del addon)
// y elige ~10 líneas por episodio: las de gramática más representativa
// para un nivel N4–N3, repartidas a lo largo del episodio.
//
// Selección determinista, sin IA y sin dependencias: cada línea se puntúa
// con los patrones gramaticales que contiene; hay un tope de 2 tarjetas
// por patrón y una distancia mínima entre tarjetas para que no salgan
// todas del mismo minuto. Si no hay suficientes líneas con patrón, se
// rellena con las frases completas mejor formadas.

// Pesos: qué tan "de examen" y qué tan rentable es el patrón para N3.
const GRAMMAR_PATTERNS = [
  { name: '〜てある (preparación)', slug: 'te-aru', re: /(?:て|んで|いで)ある/, weight: 3 },
  { name: '〜ばよかった (arrepentimiento)', slug: 'ba-yokatta', re: /ばよかった/, weight: 3 },
  { name: '〜ておく (dejar hecho)', slug: 'te-oku', re: /(?:て|で)お(?:く|い)/, weight: 2.5 },
  { name: '〜てしまう (sin querer / del todo)', slug: 'te-shimau', re: /(?:て|で)しま(?:う|っ|い|わ|え)|ちゃう|じゃう|ちゃっ|じゃっ/, weight: 2.5 },
  { name: '〜なければならない (obligación)', slug: 'nakereba', re: /なければ|なきゃ|なくちゃ/, weight: 2.5 },
  { name: '〜ことにする (decidir)', slug: 'koto-ni-suru', re: /ことにす/, weight: 2.5 },
  { name: '〜ことになる (resultar que)', slug: 'koto-ni-naru', re: /ことにな/, weight: 2.5 },
  { name: '〜ようになる (llegar a)', slug: 'you-ni-naru', re: /ようにな/, weight: 2.5 },
  { name: '〜てもらう／てくれる (favores)', slug: 'te-morau', re: /(?:て|で)(?:もら|くれ|あげ)/, weight: 2.5 },
  { name: '受身 (pasiva)', slug: 'pasiva', re: /(?:され|られ)(?:る|た|て|ない|ます|まし)/, weight: 2 },
  { name: '使役 (causativa)', slug: 'causativa', re: /させる|させた|させて|せられる|させられ/, weight: 2 },
  { name: '〜てほしい', slug: 'te-hoshii', re: /(?:て|で)ほしい/, weight: 2 },
  { name: '〜たら (condicional)', slug: 'tara', re: /たら|だったら/, weight: 2 },
  // Excluye なければ (obligación) y 例えば (vocabulario).
  { name: '〜ば (condicional)', slug: 'ba', re: /(?<!なけ)れば|(?<!な)ければ|(?<!例|たと)えば|ならば/, weight: 2 },
  // Solo el のに concesivo (tras pasado/adjetivo/nombre+な); el de
  // propósito (使うのに) y ものになる no cuentan.
  { name: '〜のに (a pesar de)', slug: 'noni', re: /(?:た|だ|な|い|ます|です)のに/, weight: 2 },
  { name: '〜しか〜ない (solo)', slug: 'shika-nai', re: /しか[^。]{0,14}(?:ない|ません|なかった)/, weight: 2 },
  { name: '〜ばかり (puro / nada más)', slug: 'bakari', re: /ばかり/, weight: 2 },
  { name: '〜はず (debería ser que)', slug: 'hazu', re: /はず/, weight: 2 },
  { name: '〜らしい (parece / dicen que)', slug: 'rashii', re: /らしい/, weight: 2 },
  { name: '〜つもり (intención)', slug: 'tsumori', re: /つもり/, weight: 2 },
  { name: '〜ために (para / porque)', slug: 'tameni', re: /ために/, weight: 2 },
  { name: '〜ようと思う (pienso hacer)', slug: 'you-to-omou', re: /ようと思う|うと思う/, weight: 2 },
  { name: '〜なくてもいい (no hace falta)', slug: 'nakutemo-ii', re: /なくてもいい|なくても大丈夫/, weight: 2 },
  { name: '〜てはいけない (prohibido)', slug: 'tewa-ikenai', re: /(?:て|で)はいけない|ちゃいけない|じゃいけない|(?:て|で)はだめ/, weight: 2 },
  { name: '〜やすい／にくい', slug: 'yasui-nikui', re: /やすい|にくい/, weight: 2 },
  { name: '〜ながら (mientras)', slug: 'nagara', re: /ながら/, weight: 1.5 },
  { name: '〜たり (y cosas así)', slug: 'tari', re: /たり/, weight: 1.5 },
  { name: '〜すぎる (demasiado)', slug: 'sugiru', re: /すぎる|すぎた|すぎて|すぎます/, weight: 1.5 },
  // Excluye とても, てもらう y てもいい / なくてもいい.
  { name: '〜ても (aunque)', slug: 'temo', re: /(?<!と)ても(?!ら|いい|大丈夫)|(?:ん|い)でも(?!ら|いい|大丈夫)/, weight: 1.5 },
  // Excluye ならない, ならば, さよなら, ならう, ならべる.
  { name: '〜なら (si es que)', slug: 'nara', re: /(?<!さよ)なら(?!な|ず|ぬ|う|っ|べ|ば)/, weight: 1.5 },
  { name: '〜そう (parece que)', slug: 'sou', re: /そう(?!(?:なのか|なんだ|なんです))(?:に|な|だ|です)/, weight: 1.5 },
  { name: '〜かもしれない (quizá)', slug: 'kamoshirenai', re: /かもしれない|かもしれません/, weight: 1.5 },
  { name: '〜ところ (justo en el momento)', slug: 'tokoro', re: /(?:た|る|ている)ところ/, weight: 1.5 },
  { name: '比較 〜より', slug: 'yori', re: /より/, weight: 1 },
  { name: '〜てから (después de)', slug: 'te-kara', re: /(?:て|で)から/, weight: 1 },
  { name: '〜たい (querer)', slug: 'tai', re: /(?<!み)たい/, weight: 0.5 },
];

// ---------------------------------------------------------------------------
// Emparejamiento JP ↔ segundo idioma por solape de tiempos
// ---------------------------------------------------------------------------

function alignPairs(jpCues, enCues, opts = {}) {
  const secondary =
    opts.autoOffset === false ? enCues : alignSecondaryCues(jpCues, enCues).cues;
  const pairs = [];
  let j = 0;
  for (const jp of jpCues) {
    while (j < secondary.length && secondary[j].end <= jp.start) j++;
    const texts = [];
    for (let k = j; k < secondary.length && secondary[k].start < jp.end; k++) {
      if (secondary[k].end > jp.start) texts.push(secondary[k].text.replace(/\n/g, ' '));
    }
    const en = texts.join(' ').trim();
    // Fuera la etiqueta de hablante que traen los subs de Kitsunekko: （フリーレン）…
    const jpText = jp.text.replace(/\n/g, ' ').replace(/^\s*[（(][^）)]{1,12}[）)]\s*/, '').trim();
    if (jpText && en) pairs.push({ start: jp.start, end: jp.end, jp: jpText, en });
  }
  return pairs;
}

function pairsFromDualSrt(cues) {
  const JP_RE = /[ぁ-んァ-ヶ一-龯]/;
  const pairs = [];
  for (const c of cues || []) {
    const lines = String(c.text || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    const jpLines = lines.filter((l) => JP_RE.test(l));
    const trLines = lines.filter((l) => !JP_RE.test(l));
    if (!jpLines.length || !trLines.length) continue;
    const jp = jpLines
      .join(' ')
      .replace(/^\s*[（(][^）)]{1,12}[）)]\s*/, '')
      .trim();
    const en = trLines.join(' ').trim();
    if (!jp || !en) continue;
    const prev = pairs[pairs.length - 1];
    if (prev && prev.jp === jp) {
      if (!prev.en.includes(en)) prev.en = `${prev.en} ${en}`.trim();
      prev.end = Math.max(prev.end, c.end);
      continue;
    }
    pairs.push({ start: c.start, end: c.end, jp, en });
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// Puntuación y selección
// ---------------------------------------------------------------------------

const NOISE_RE = /♪|♫|字幕|提供|翻訳|制作|著作|Subtitle|subtitles by|OpenSubtitles|sync(?:ed)? by/i;

function isUsable(pair) {
  const jp = pair.jp;
  if (NOISE_RE.test(jp) || NOISE_RE.test(pair.en)) return false;
  const compact = jp.replace(/[\s、。！？!?,.「」『』・…ー~〜]/g, '');
  if (compact.length < 8 || compact.length > 48) return false;
  // Debe tener hiragana (frase real, no un rótulo ni un nombre suelto).
  if (!/[ぁ-ん]/.test(jp)) return false;
  return true;
}

function matchPatterns(jpText) {
  const plain = jpText.replace(/\s/g, '');
  return GRAMMAR_PATTERNS.filter((p) => p.re.test(plain));
}

function fallbackScore(pair) {
  // Frases completas y de largo medio: buen material aunque no traigan
  // un patrón de la lista.
  const len = pair.jp.replace(/\s/g, '').length;
  let score = 0;
  if (len >= 10 && len <= 32) score += 1;
  if (/[。！？]$/.test(pair.jp)) score += 0.5;
  if (/[一-龯]/.test(pair.jp)) score += 0.25;
  if (/(です|ます|だ|た|ない|る|う|い)$/.test(pair.jp.replace(/[。！？]$/, ''))) score += 0.25;
  return score;
}

function selectCards(pairs, count = 10) {
  const usable = pairs.filter(isUsable);
  const seen = new Set();
  const deduped = usable.filter((p) => {
    if (seen.has(p.jp)) return false;
    seen.add(p.jp);
    return true;
  });

  const scored = deduped.map((pair) => {
    const matches = matchPatterns(pair.jp);
    const score = matches.reduce((acc, m) => acc + m.weight, 0);
    return { ...pair, matches, score, primary: matches.length ? matches[0].slug : null };
  });

  const picked = [];
  const perPattern = new Map();
  const farFromPicked = (pair, gapMs) =>
    picked.every((p) => Math.abs(p.start - pair.start) >= gapMs);

  const tryPick = (cand) => {
    if (picked.length >= count || picked.includes(cand)) return false;
    if ((perPattern.get(cand.primary) || 0) >= 2) return false;
    if (!farFromPicked(cand, 30000)) return false;
    picked.push(cand);
    perPattern.set(cand.primary, (perPattern.get(cand.primary) || 0) + 1);
    return true;
  };

  // Pasada 1: una tarjeta por tramo del episodio. Sin esto, el puntaje
  // global concentra las 10 en los primeros minutos si ahí se junta la
  // gramática pesada (visto en Frieren 1x01: 9 de 10 antes del minuto 11).
  const byScore = [...scored]
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.start - b.start);
  if (scored.length && count > 1) {
    const first = Math.min(...scored.map((p) => p.start));
    const last = Math.max(...scored.map((p) => p.start));
    const bucketMs = (last - first) / count;
    if (bucketMs > 30000) {
      for (let b = 0; b < count; b++) {
        const from = first + b * bucketMs;
        const to = b === count - 1 ? Infinity : from + bucketMs;
        const cand = byScore.find((p) => p.start >= from && p.start < to && tryPick(p));
        void cand;
      }
    }
  }

  // Pasada 2: gramática por puntaje global, para los tramos sin patrón.
  for (const cand of byScore) {
    if (picked.length >= count) break;
    tryPick(cand);
  }

  // Pasada 3: relleno con las frases completas mejor formadas. Las de un
  // patrón ya en su tope van al final: solo entran si no hay otra cosa.
  if (picked.length < count) {
    const capped = (p) => ((perPattern.get(p.primary) || 0) >= 2 ? 1 : 0);
    const rest = scored
      .filter((p) => !picked.includes(p))
      .map((p) => ({ p, fb: fallbackScore(p) }))
      .sort((a, b) => capped(a.p) - capped(b.p) || b.fb - a.fb || a.p.start - b.p.start);
    for (const { p } of rest) {
      if (picked.length >= count) break;
      if (!farFromPicked(p, 20000)) continue;
      picked.push(p);
    }
  }

  return picked
    .sort((a, b) => a.start - b.start)
    .map((p) => ({
      start: p.start,
      jp: p.jp,
      en: p.en,
      patterns: p.matches.map((m) => m.name),
      slugs: p.matches.map((m) => m.slug),
    }));
}

// ---------------------------------------------------------------------------
// Salida TSV importable en Anki
// ---------------------------------------------------------------------------

function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function cleanField(text) {
  return String(text).replace(/[\t\r\n]+/g, ' ').trim();
}

function sanitizeTag(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

function cardsToTsv(cards, opts = {}) {
  const cfg = typeof opts === 'string' ? { lang: opts } : opts || {};
  const secondCol = cfg.lang === 'es' ? 'Español' : 'Inglés';
  const extraTags = (cfg.extraTags || []).map(sanitizeTag).filter(Boolean);
  const lines = [
    '#separator:tab',
    '#html:false',
    `#columns:Japonés\t${secondCol}\tTiempo\tGramática\tEtiquetas`,
    '#tags column:5',
  ];
  for (const card of cards) {
    const tags = [...new Set(['dual_subs', ...extraTags, ...card.slugs])].join(' ');
    lines.push(
      [
        cleanField(card.jp),
        cleanField(card.en),
        formatTime(card.start),
        cleanField(card.patterns.join(' · ')),
        tags,
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildAnkiConnectNotes(cards, opts = {}) {
  const deckName = opts.deck || 'Dual Subs';
  const modelName = opts.model || 'Basic';
  const extraTags = (opts.extraTags || []).map(sanitizeTag).filter(Boolean);
  return cards.map((card) => {
    const meta = [formatTime(card.start), cleanField(card.patterns.join(' · '))]
      .filter(Boolean)
      .join(' · ');
    const back = meta
      ? `${escapeHtml(cleanField(card.en))}<br><br><small>${escapeHtml(meta)}</small>`
      : escapeHtml(cleanField(card.en));
    return {
      deckName,
      modelName,
      fields: {
        Front: escapeHtml(cleanField(card.jp)),
        Back: back,
      },
      options: { allowDuplicate: false },
      tags: [...new Set(['dual_subs', ...extraTags, ...card.slugs])],
    };
  });
}

module.exports = {
  GRAMMAR_PATTERNS,
  alignPairs,
  pairsFromDualSrt,
  matchPatterns,
  selectCards,
  cardsToTsv,
  buildAnkiConnectNotes,
  sanitizeTag,
  formatTime,
};
