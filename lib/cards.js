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
// Cada entrada incluye:
//   - re: detección compacta (sobre el texto sin espacios)
//   - highlightRe (opcional): captura la conjugación natural completa para
//     resaltarla en la tarjeta (si trae grupo 1, se resalta ese grupo)
//   - note: explicación breve en español para el reverso de la tarjeta
const GRAMMAR_PATTERNS = [
  {
    name: '〜てある (preparación)',
    slug: 'te-aru',
    re: /(?:て|んで|いで)ある/,
    highlightRe: /(?:て|んで|いで)あ(?:る|った|って|りま(?:す|した|せん)|らない)/,
    weight: 3,
    note: 'Verbo transitivo en 〜て + ある: estado que quedó así tras una acción hecha a propósito ("está dejado / preparado").',
  },
  {
    name: '〜ばよかった (arrepentimiento)',
    slug: 'ba-yokatta',
    re: /ばよかった/,
    weight: 3,
    note: 'Forma condicional 〜ば + よかった: arrepentimiento o deseo no cumplido ("ojalá hubiera… / debí haber…").',
  },
  {
    name: '〜ておく (dejar hecho)',
    slug: 'te-oku',
    re: /(?:て|で)お(?:く|い)/,
    highlightRe: /(?:て|で)お(?:く|いた|いて|きま(?:す|した)|かない|こう)/,
    weight: 2.5,
    note: 'Forma 〜て + おく: hacer algo de antemano o dejarlo preparado para después.',
  },
  {
    name: '〜てしまう (sin querer / del todo)',
    slug: 'te-shimau',
    re: /(?:て|で)しま(?:う|っ|い|わ|え)|ちゃう|じゃう|ちゃっ|じゃっ/,
    highlightRe: /(?:て|で)しま(?:う|った|って|いま(?:す|した)|わない|おう|えば)|(?:ちゃ|じゃ)(?:う|った|って|いま(?:す|した)|わない|えば)/,
    weight: 2.5,
    note: 'Forma 〜て + しまう (coloquial ちゃう/じゃう): acción completada del todo, hecha sin querer o con matiz de lamento.',
  },
  {
    name: '〜なければならない (obligación)',
    slug: 'nakereba',
    re: /なければ|なきゃ|なくちゃ/,
    highlightRe: /なければ(?:ならない|なりません|ならなかった|いけない|いけません|だめ)?|なきゃ(?:いけない|だめ)?|なくちゃ(?:いけない|だめ)?/,
    weight: 2.5,
    note: 'Obligación ("tener que / deber"): raíz negativa + なければならない (coloquial 〜なきゃ / 〜なくちゃ).',
  },
  {
    name: '〜ことにする (decidir)',
    slug: 'koto-ni-suru',
    re: /ことにす/,
    highlightRe: /ことに(?:する|した|して|しま(?:す|した)|しよう|している|していた)/,
    weight: 2.5,
    note: 'Verbo en forma diccionario/ない + ことにする: tomar una decisión propia ("decidir hacer / no hacer").',
  },
  {
    name: '〜ことになる (resultar que)',
    slug: 'koto-ni-naru',
    re: /ことにな/,
    highlightRe: /ことに(?:なる|なった|なって|なりま(?:す|した)|なっている|なっていた)/,
    weight: 2.5,
    note: 'Verbo + ことになる: algo quedó decidido externamente o resultó así ("se acordó que / resultó que").',
  },
  {
    name: '〜ようになる (llegar a)',
    slug: 'you-ni-naru',
    re: /ようにな/,
    highlightRe: /ように(?:なる|なった|なって|なりま(?:す|した)|なっている|なっていた)/,
    weight: 2.5,
    note: 'Verbo + ようになる: cambio gradual de hábito o capacidad ("llegar a poder / empezar a").',
  },
  {
    name: '〜てもらう／てくれる (favores)',
    slug: 'te-morau',
    re: /(?:て|で)(?:もら|くれ|あげ)/,
    highlightRe: /(?:て|で)(?:もら(?:う|った|って|える|えた|いた(?:い|かった)|いま(?:す|した)|わない)|くれ(?:る|た|て|ない|ま(?:す|した))?|あげ(?:る|た|て|ない|ま(?:す|した)))/,
    weight: 2.5,
    note: 'Dar o recibir un favor: 〜てあげる (hago por otro), 〜てくれる (hacen por mí), 〜てもらう (consigo que alguien haga).',
  },
  {
    name: '受身 (pasiva)',
    slug: 'pasiva',
    re: /(?:され|られ)(?:る|た|て|ない|ます|まし)/,
    highlightRe: /(?:され|られ)(?:る|た|て|ない|なかった|ま(?:す|した|せん))/,
    weight: 2,
    note: 'Voz pasiva (〜られる / 〜される): recibir una acción, muchas veces con matiz de verse afectado o perjudicado.',
  },
  {
    name: '使役 (causativa)',
    slug: 'causativa',
    re: /させる|させた|させて|せられる|させられ/,
    highlightRe: /(?:させ|せ)(?:る|た|て|ない|られ(?:る|た|て|ない)|ま(?:す|した))/,
    weight: 2,
    note: 'Forma causativa (〜させる): hacer que alguien haga algo o dejarle hacerlo.',
  },
  {
    name: '〜てほしい',
    slug: 'te-hoshii',
    re: /(?:て|で)ほしい/,
    highlightRe: /(?:て|で)ほし(?:い|かった|くない|くて)/,
    weight: 2,
    note: 'Forma 〜て + ほしい: querer que otra persona haga algo ("quiero que…").',
  },
  {
    name: '〜たら (condicional)',
    slug: 'tara',
    re: /たら|だったら/,
    highlightRe: /だったら|たら/,
    weight: 2,
    note: 'Condicional 〜たら: "si pasa X" o "cuando haya pasado X" (también indica un hallazgo inesperado tras hacer algo).',
  },
  // Excluye なければ (obligación), 例えば y そういえば (frases hechas).
  {
    name: '〜ば (condicional)',
    slug: 'ba',
    re: /(?<!なけ)れば|(?<!な)ければ|(?<!例|たと|そうい|そう言)えば|ならば/,
    weight: 2,
    note: 'Condicional hipotético 〜ば: "si se cumple esta condición, entonces…" (enfocado en el requisito).',
  },
  // Solo el のに concesivo (tras pasado/adjetivo/nombre+な); el de
  // propósito (使うのに) y ものになる no cuentan.
  {
    name: '〜のに (a pesar de)',
    slug: 'noni',
    re: /(?:た|だ|な|い|ます|です)のに/,
    highlightRe: /(?:た|だ|な|い|ます|です)(のに)/,
    weight: 2,
    note: 'Concesivo 〜のに: "aunque / a pesar de que…", suele expresar sorpresa, frustración o reclamo.',
  },
  {
    name: '〜しか〜ない (solo)',
    slug: 'shika-nai',
    re: /しか[^。]{0,14}(?:ない|ません|なかった)/,
    highlightRe: /しか[^。]{0,14}(?:ない|ません|なかった|ませんでした)/,
    weight: 2,
    note: '〜しか + verbo negativo: "solo / nada más que…" (con matiz de que es poco o no queda otra opción).',
  },
  {
    name: '〜ばかり (puro / nada más)',
    slug: 'bakari',
    re: /ばかり/,
    weight: 2,
    note: '〜ばかり: "puro / todo el tiempo / nada más que" (o tras forma 〜た, "acabar de hacer algo").',
  },
  {
    name: '〜はず (debería ser que)',
    slug: 'hazu',
    re: /はず/,
    highlightRe: /はず(?:だ|です|がない|だった)?/,
    weight: 2,
    note: '〜はず: expectativa lógica ("debería / se supone que…"); 〜はずがない significa "es imposible que".',
  },
  {
    name: '〜らしい (parece / dicen que)',
    slug: 'rashii',
    re: /らしい/,
    highlightRe: /らし(?:い|かった|く)/,
    weight: 2,
    note: '〜らしい: conjetura por información oída ("dicen que / al parecer") o "muy propio/típico de".',
  },
  {
    name: '〜つもり (intención)',
    slug: 'tsumori',
    re: /つもり/,
    highlightRe: /つもり(?:だ|です|だった|はない)?/,
    weight: 2,
    note: 'Verbo en forma diccionario/ない + つもり: intención o plan firme ("tengo pensado / planeo…").',
  },
  {
    name: '〜ために (para / porque)',
    slug: 'tameni',
    re: /ために/,
    weight: 2,
    note: '〜ために: finalidad ("para / con el fin de") o causa formal ("debido a").',
  },
  {
    name: '〜ようと思う (pienso hacer)',
    slug: 'you-to-omou',
    re: /ようと思う|うと思う/,
    highlightRe: /(?:よう|う)と思(?:う|った|って|いま(?:す|した)|っている|っていた)/,
    weight: 2,
    note: 'Forma volitiva (〜よう/〜おう) + と思う: expresar una intención o plan ("estoy pensando en…").',
  },
  {
    name: '〜なくてもいい (no hace falta)',
    slug: 'nakutemo-ii',
    re: /なくてもいい|なくても大丈夫/,
    weight: 2,
    note: 'Negativo 〜なくてもいい: ausencia de obligación ("no hace falta que / está bien si no…").',
  },
  {
    name: '〜てはいけない (prohibido)',
    slug: 'tewa-ikenai',
    re: /(?:て|で)はいけない|ちゃいけない|じゃいけない|(?:て|で)はだめ/,
    highlightRe: /(?:て|で)はいけ(?:ない|ません|なかった)|(?:ちゃ|じゃ)いけ(?:ない|ません)|(?:て|で)はだめ/,
    weight: 2,
    note: 'Prohibición ("no se debe / está prohibido"): forma 〜て + はいけない (coloquial 〜ちゃいけない).',
  },
  {
    name: '〜やすい／にくい',
    slug: 'yasui-nikui',
    re: /やすい|にくい/,
    highlightRe: /(?:やす|にく)(?:い|かった|く(?:ない|て)?)/,
    weight: 2,
    note: 'Raíz ます + やすい ("fácil de… / tiende a…") o にくい ("difícil de…").',
  },
  {
    name: '〜ながら (mientras)',
    slug: 'nagara',
    re: /ながら/,
    weight: 1.5,
    note: 'Raíz ます + ながら: dos acciones hechas a la vez por el mismo sujeto ("mientras hace A, hace B").',
  },
  {
    name: '〜たり (y cosas así)',
    slug: 'tari',
    re: /たり/,
    weight: 1.5,
    note: '〜たり(〜たりする): listar acciones de ejemplo ("hacer cosas como A, B…") o alternar estados.',
  },
  {
    name: '〜すぎる (demasiado)',
    slug: 'sugiru',
    re: /すぎる|すぎた|すぎて|すぎます/,
    highlightRe: /すぎ(?:る|た|て|ない|ま(?:す|した))/,
    weight: 1.5,
    note: 'Raíz de verbo o adjetivo + すぎる: exceso ("demasiado…").',
  },
  // Excluye とても, てもらう y てもいい / なくてもいい.
  {
    name: '〜ても (aunque)',
    slug: 'temo',
    re: /(?<!と)ても(?!ら|いい|大丈夫)|(?:ん|い)でも(?!ら|いい|大丈夫)/,
    weight: 1.5,
    note: 'Forma 〜て + も: concesivo ("aunque / incluso si…").',
  },
  // Excluye ならない, ならば, さよなら, ならう, ならべる.
  {
    name: '〜なら (si es que)',
    slug: 'nara',
    re: /(?<!さよ)なら(?!な|ず|ぬ|う|っ|べ|ば)/,
    weight: 1.5,
    note: 'Condicional contextual 〜なら: "si se trata de / en caso de que…" (respondiendo a lo que se dijo o se asume).',
  },
  {
    name: '〜そう (parece que)',
    slug: 'sou',
    re: /そう(?!(?:なのか|なんだ|なんです))(?:に|な|だ|です)/,
    weight: 1.5,
    note: '〜そう: apariencia visual ("se ve / tiene pinta de") con raíz, o rumor ("dicen que") tras forma simple.',
  },
  {
    name: '〜かもしれない (quizá)',
    slug: 'kamoshirenai',
    re: /かもしれない|かもしれません/,
    highlightRe: /かもしれ(?:ない|ません|なかった)/,
    weight: 1.5,
    note: '〜かもしれない: posibilidad o duda ("quizá / puede que…").',
  },
  {
    name: '〜ところ (justo en el momento)',
    slug: 'tokoro',
    re: /(?:た|る|ている)ところ/,
    highlightRe: /(?:た|る|ている)ところ(?:だ|です|だった)?/,
    weight: 1.5,
    note: '〜ところ: momento exacto de la acción (〜るところ "a punto de", 〜ているところ "justo haciéndolo", 〜たところ "recién terminado").',
  },
  {
    name: '比較 〜より',
    slug: 'yori',
    re: /より/,
    weight: 1,
    note: 'Comparación 〜より: "más que…" (marca el punto de referencia con el que se compara).',
  },
  {
    name: '〜てから (después de)',
    slug: 'te-kara',
    re: /(?:て|で)から/,
    weight: 1,
    note: 'Forma 〜て + から: secuencia temporal ("después de hacer A, ocurre B").',
  },
  {
    name: '〜たい (querer)',
    slug: 'tai',
    re: /(?<!み)たい/,
    highlightRe: /(?<!み)た(?:い|かった|くない|くて)/,
    weight: 0.5,
    note: 'Raíz ます + たい: deseo propio ("quiero hacer…").',
  },
];

const PATTERN_BY_SLUG = new Map(GRAMMAR_PATTERNS.map((p) => [p.slug, p]));

// ---------------------------------------------------------------------------
// Emparejamiento JP ↔ segundo idioma por solape de tiempos
// ---------------------------------------------------------------------------

// Cuando el subtítulo EN/ES agrupa dos líneas JP seguidas del mismo diálogo
// en un solo bloque de 2+ oraciones (p. ej. "さ～て パイセン" + "やっちゃった
// からには 出すものあるよね？" bajo "Well, well, paisen! Since you've been
// caught, you've gotta pay up!"), une ambas mitades JP para que la frase
// coincida con toda la traducción.
function mergeSharedEnPairs(pairs) {
  const out = [];
  for (const cur of pairs) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.en === cur.en &&
      cur.start - prev.end <= 400 &&
      prev.end - prev.start >= 900 &&
      cur.end - cur.start >= 900 &&
      /[.!?;]\s+\S/.test(cur.en)
    ) {
      const mergedJp = `${prev.jp} ${cur.jp}`.trim();
      const compactLen = mergedJp.replace(/[\s、。！？!?,.「」『』・…ー~〜]/g, '').length;
      if (compactLen <= 42) {
        prev.jp = mergedJp;
        prev.end = Math.max(prev.end, cur.end);
        continue;
      }
    }
    out.push({ ...cur });
  }
  return out;
}

// Quita furigana inline que algunos subs de Jimaku ponen entre paréntesis
// tras un kanji: 古都吹(ことぶき) → 古都吹, 汲(く)んで → 汲んで.
function stripInlineFurigana(text) {
  return String(text || '').replace(
    /([一-龯々ヶ]+)[（(][ぁ-んァ-ヶー]{1,12}[）)]/g,
    '$1'
  );
}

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
    const jpText = stripInlineFurigana(
      jp.text.replace(/\n/g, ' ').replace(/^\s*[（(][^）)]{1,12}[）)]\s*/, '')
    ).trim();
    if (jpText && en) pairs.push({ start: jp.start, end: jp.end, jp: jpText, en });
  }
  return mergeSharedEnPairs(pairs);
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
    const jp = stripInlineFurigana(
      jpLines.join(' ').replace(/^\s*[（(][^）)]{1,12}[）)]\s*/, '')
    ).trim();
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
  return mergeSharedEnPairs(pairs);
}

// ---------------------------------------------------------------------------
// Puntuación y selección
// ---------------------------------------------------------------------------

const NOISE_RE = /♪|♫|字幕|提供|翻訳|制作|著作|Subtitle|subtitles by|OpenSubtitles|sync(?:ed)? by/i;
// Cláusulas sueltas a mitad de oración donde el subtítulo EN suele invertir
// el orden respecto al JP (p. ej. "smoking in the bathroom." / "作動させて").
const EN_CONTINUATION_RE = /^(?:(?:\.\.\.|…)\s*)?[a-z][a-z'’-]+/;
const EN_DANGLING_RE = /[,—-]\s*$/;
const JP_DANGLING_RE = /[はがをにへともや、てで]$/;

function isUsable(pair) {
  const jp = pair.jp;
  const en = String(pair.en || '').replace(/<[^>]+>/g, '').trim();
  if (NOISE_RE.test(jp) || NOISE_RE.test(en)) return false;
  const compact = jp.replace(/[\s、。！？!?,.「」『』・…ー~〜]/g, '');
  if (compact.length < 8 || compact.length > 48) return false;
  // Debe tener hiragana (frase real, no un rótulo ni un nombre suelto).
  if (!/[ぁ-ん]/.test(jp)) return false;
  // Descarta sub-cláusulas partidas (EN en minúscula o con coma abierta, JP
  // colgado en partícula o forma 〜て/〜で suspensiva sin cierre).
  if (EN_CONTINUATION_RE.test(en) || EN_DANGLING_RE.test(en)) return false;
  const jpTrim = jp.replace(/[\s「」『』()（）]+$/g, '');
  if (JP_DANGLING_RE.test(jpTrim)) return false;
  // Evita líneas JP cortas que absorbieron 2–3 cues largos de inglés.
  if (en.length > 105 && en.length > compact.length * 5) return false;
  return true;
}

function matchPatterns(jpText) {
  // No borramos espacios: en subtítulos JP marcan pausas entre cláusulas, y
  // borrarlos crea falsos positivos como "隠すなって もっと" → "ても".
  return GRAMMAR_PATTERNS.filter((p) => p.re.test(String(jpText || '')));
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
      notes: p.matches.map((m) => m.note || ''),
      primarySlug: p.matches.length ? p.matches[0].slug : null,
    }));
}

// ---------------------------------------------------------------------------
// Resaltado del patrón objetivo + furigana (<ruby>) y tipo de nota Dual Subs JP
// ---------------------------------------------------------------------------

function findPatternSpan(jpText, patternOrSlug) {
  const text = String(jpText || '');
  const pat =
    typeof patternOrSlug === 'string' ? PATTERN_BY_SLUG.get(patternOrSlug) : patternOrSlug;
  if (!text || !pat) return null;

  const regexes = pat.highlightRe ? [pat.highlightRe, pat.re] : [pat.re];
  for (const baseRe of regexes) {
    const flags = baseRe.flags.includes('d') ? baseRe.flags : `${baseRe.flags}d`;
    const re = new RegExp(baseRe.source, flags);
    const m = re.exec(text);
    if (!m) continue;
    const [start, end] =
      m.indices && m.indices[1] ? m.indices[1] : [m.index, m.index + m[0].length];
    if (end <= start) continue;
    return { start, end };
  }
  return null;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderTokenHtml(text, reading) {
  if (reading) {
    return `<ruby>${escapeHtml(text)}<rt>${escapeHtml(reading)}</rt></ruby>`;
  }
  return escapeHtml(text);
}

// Renderiza la frase JP en HTML combinando <ruby> para furigana y
// <span class="target"> alrededor del patrón gramatical objetivo.
// Garantiza etiquetas bien anidadas incluso cuando el patrón cae en medio
// de un token o contiene kanji.
function renderHighlightedRuby(jpText, tokens, patternOrSlug) {
  const text = String(jpText || '');
  if (!text) return '';

  const validTokens =
    Array.isArray(tokens) &&
    tokens.length > 0 &&
    tokens.map((t) => t.text).join('') === text
      ? tokens
      : [{ text, reading: null }];

  const span =
    patternOrSlug &&
    typeof patternOrSlug === 'object' &&
    typeof patternOrSlug.start === 'number' &&
    typeof patternOrSlug.end === 'number'
      ? patternOrSlug
      : findPatternSpan(text, patternOrSlug);
  if (!span || span.end <= span.start) {
    return validTokens.map((t) => renderTokenHtml(t.text, t.reading)).join('');
  }

  let out = '';
  let pos = 0;
  let inTarget = false;
  const setTarget = (want) => {
    if (want && !inTarget) {
      out += '<span class="target">';
      inTarget = true;
    } else if (!want && inTarget) {
      out += '</span>';
      inTarget = false;
    }
  };

  for (const tok of validTokens) {
    const start = pos;
    const end = pos + tok.text.length;
    pos = end;

    if (end <= span.start || start >= span.end) {
      setTarget(false);
      out += renderTokenHtml(tok.text, tok.reading);
    } else if (start >= span.start && end <= span.end) {
      setTarget(true);
      out += renderTokenHtml(tok.text, tok.reading);
    } else if (!tok.reading) {
      // Token sin furigana que cruza el borde: se parte limpiamente.
      const cutStart = Math.max(start, span.start) - start;
      const cutEnd = Math.min(end, span.end) - start;
      if (cutStart > 0) {
        setTarget(false);
        out += escapeHtml(tok.text.slice(0, cutStart));
      }
      setTarget(true);
      out += escapeHtml(tok.text.slice(cutStart, cutEnd));
      if (cutEnd < tok.text.length) {
        setTarget(false);
        out += escapeHtml(tok.text.slice(cutEnd));
      }
    } else {
      // Token con <ruby> que solapa parcialmente: se incluye entero para no
      // partir la etiqueta <ruby>.
      setTarget(true);
      out += renderTokenHtml(tok.text, tok.reading);
    }
  }
  setTarget(false);
  return out;
}

const DUAL_SUBS_MODEL = {
  modelName: 'Dual Subs JP',
  inOrderFields: ['Sentence', 'Grammar', 'GrammarNote', 'Translation', 'Time'],
  css: `.card {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  text-align: center;
  color: #1f2937;
  background-color: #fafafa;
  margin: 0;
  padding: 0;
}
.nightMode.card, .night_mode.card, .nightMode .card, .night_mode .card {
  color: #f3f4f6;
  background-color: #1c1e24;
}
.card-wrap {
  max-width: 740px;
  margin: 0 auto;
  padding: 28px 22px;
}
.sentence {
  font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", "Meiryo", sans-serif;
  font-size: 36px;
  line-height: 2.25;
  letter-spacing: 0.02em;
  word-break: keep-all;
  overflow-wrap: anywhere;
}
@media (max-width: 600px) {
  .sentence {
    font-size: 28px;
    line-height: 2.15;
  }
}
ruby {
  ruby-position: over;
}
ruby rt {
  font-size: 0.46em;
  font-weight: 400;
  color: #6b7280;
  opacity: 0.92;
  user-select: none;
}
.nightMode ruby rt, .night_mode ruby rt {
  color: #9ca3af;
}
.target {
  color: #d9480f;
  font-weight: 700;
  background: rgba(217, 72, 15, 0.11);
  border-bottom: 2.5px solid rgba(217, 72, 15, 0.65);
  border-radius: 5px;
  padding: 0 4px 1px;
}
.nightMode .target, .night_mode .target {
  color: #ff9472;
  background: rgba(255, 148, 114, 0.15);
  border-bottom-color: rgba(255, 148, 114, 0.78);
}
.hint {
  margin-top: 22px;
  font-size: 13px;
  color: #6b7280;
}
.nightMode .hint, .night_mode .hint {
  color: #9ca3af;
}
hr#answer {
  border: none;
  border-top: 1px solid rgba(128, 128, 128, 0.28);
  margin: 22px auto;
  max-width: 520px;
}
.grammar-box {
  margin: 0 auto 18px;
  padding: 12px 16px;
  max-width: 560px;
  border-radius: 10px;
  background: rgba(217, 72, 15, 0.08);
  border: 1px solid rgba(217, 72, 15, 0.22);
}
.nightMode .grammar-box, .night_mode .grammar-box {
  background: rgba(255, 148, 114, 0.1);
  border-color: rgba(255, 148, 114, 0.28);
}
.grammar-badge {
  font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", sans-serif;
  font-size: 18px;
  font-weight: 700;
  color: #c2410c;
  margin-bottom: 4px;
}
.nightMode .grammar-badge, .night_mode .grammar-badge {
  color: #ffb088;
}
.grammar-note {
  font-size: 15px;
  line-height: 1.5;
  color: #374151;
}
.nightMode .grammar-note, .night_mode .grammar-note {
  color: #d1d5db;
}
.translation {
  font-size: 21px;
  line-height: 1.5;
  color: #111827;
  margin: 12px auto 0;
  max-width: 600px;
}
.nightMode .translation, .night_mode .translation {
  color: #f3f4f6;
}
.meta {
  margin-top: 16px;
  font-size: 13px;
  color: #6b7280;
}
.nightMode .meta, .night_mode .meta {
  color: #9ca3af;
}`,
  cardTemplates: [
    {
      Name: 'Comprehension',
      Front: `<div class="card-wrap front">
  <div class="sentence">{{Sentence}}</div>
  {{#Grammar}}
    <div class="hint">Reconoce la parte resaltada</div>
  {{/Grammar}}
  {{^Grammar}}
    <div class="hint">Lee e intenta comprender la frase</div>
  {{/Grammar}}
</div>`,
      Back: `<div class="card-wrap back">
  <div class="sentence">{{Sentence}}</div>
  <hr id="answer">
  {{#Grammar}}
    <div class="grammar-box">
      <div class="grammar-badge">{{Grammar}}</div>
      {{#GrammarNote}}<div class="grammar-note">{{GrammarNote}}</div>{{/GrammarNote}}
    </div>
  {{/Grammar}}
  <div class="translation">{{Translation}}</div>
  {{#Time}}<div class="meta">⏱ {{Time}}</div>{{/Time}}
</div>`,
    },
  ],
};

const DUAL_SUBS_VOCAB_MODEL = {
  modelName: 'Dual Subs Vocab',
  inOrderFields: ['Sentence', 'Word', 'Reading', 'Level', 'Meaning', 'Translation', 'Time'],
  css: `.card {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  text-align: center;
  color: #1f2937;
  background-color: #fafafa;
  margin: 0;
  padding: 0;
}
.nightMode.card, .night_mode.card, .nightMode .card, .night_mode .card {
  color: #f3f4f6;
  background-color: #1c1e24;
}
.card-wrap {
  max-width: 740px;
  margin: 0 auto;
  padding: 28px 22px;
}
.sentence {
  font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", "Meiryo", sans-serif;
  font-size: 36px;
  line-height: 2.25;
  letter-spacing: 0.02em;
  word-break: keep-all;
  overflow-wrap: anywhere;
}
@media (max-width: 600px) {
  .sentence {
    font-size: 28px;
    line-height: 2.15;
  }
}
ruby {
  ruby-position: over;
}
ruby rt {
  font-size: 0.46em;
  font-weight: 400;
  color: #6b7280;
  opacity: 0.92;
  user-select: none;
}
.nightMode ruby rt, .night_mode ruby rt {
  color: #9ca3af;
}
.front ruby rt {
  visibility: hidden;
}
.back ruby rt {
  visibility: visible;
}
.target {
  color: #0369a1;
  font-weight: 700;
  background: rgba(2, 132, 199, 0.12);
  border-bottom: 2.5px solid rgba(2, 132, 199, 0.65);
  border-radius: 5px;
  padding: 0 4px 1px;
}
.nightMode .target, .night_mode .target {
  color: #38bdf8;
  background: rgba(56, 189, 248, 0.16);
  border-bottom-color: rgba(56, 189, 248, 0.78);
}
.hint {
  margin-top: 22px;
  font-size: 13px;
  color: #6b7280;
}
.nightMode .hint, .night_mode .hint {
  color: #9ca3af;
}
hr#answer {
  border: none;
  border-top: 1px solid rgba(128, 128, 128, 0.28);
  margin: 22px auto;
  max-width: 520px;
}
.vocab-box {
  margin: 0 auto 18px;
  padding: 14px 18px;
  max-width: 560px;
  border-radius: 10px;
  background: rgba(2, 132, 199, 0.08);
  border: 1px solid rgba(2, 132, 199, 0.22);
}
.nightMode .vocab-box, .night_mode .vocab-box {
  background: rgba(56, 189, 248, 0.1);
  border-color: rgba(56, 189, 248, 0.28);
}
.vocab-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 6px;
}
.vocab-word {
  font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", sans-serif;
  font-size: 26px;
  font-weight: 700;
  color: #0369a1;
}
.nightMode .vocab-word, .night_mode .vocab-word {
  color: #7dd3fc;
}
.vocab-reading {
  font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic", sans-serif;
  font-size: 17px;
  color: #4b5563;
}
.nightMode .vocab-reading, .night_mode .vocab-reading {
  color: #cbd5e1;
}
.vocab-level {
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(2, 132, 199, 0.14);
  color: #0369a1;
}
.nightMode .vocab-level, .night_mode .vocab-level {
  background: rgba(56, 189, 248, 0.2);
  color: #bae6fd;
}
.vocab-meaning {
  font-size: 18px;
  font-weight: 500;
  line-height: 1.45;
  color: #111827;
}
.nightMode .vocab-meaning, .night_mode .vocab-meaning {
  color: #f3f4f6;
}
.translation {
  font-size: 19px;
  line-height: 1.5;
  color: #374151;
  margin: 12px auto 0;
  max-width: 600px;
}
.nightMode .translation, .night_mode .translation {
  color: #d1d5db;
}
.meta {
  margin-top: 16px;
  font-size: 13px;
  color: #6b7280;
}
.nightMode .meta, .night_mode .meta {
  color: #9ca3af;
}`,
  cardTemplates: [
    {
      Name: 'Vocab',
      Front: `<div class="card-wrap front">
  <div class="sentence">{{Sentence}}</div>
  <div class="hint">¿Qué significa la palabra resaltada?</div>
</div>`,
      Back: `<div class="card-wrap back">
  <div class="sentence">{{Sentence}}</div>
  <hr id="answer">
  <div class="vocab-box">
    <div class="vocab-head">
      <span class="vocab-word">{{Word}}</span>
      {{#Reading}}<span class="vocab-reading">{{Reading}}</span>{{/Reading}}
      {{#Level}}<span class="vocab-level">{{Level}}</span>{{/Level}}
    </div>
    <div class="vocab-meaning">{{Meaning}}</div>
  </div>
  <div class="translation">{{Translation}}</div>
  {{#Time}}<div class="meta">⏱ {{Time}}</div>{{/Time}}
</div>`,
    },
  ],
};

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

function buildAnkiConnectNotes(cards, opts = {}) {
  const deckName = opts.deck || 'Dual Subs';
  const modelName = opts.model || 'Basic';
  const extraTags = (opts.extraTags || []).map(sanitizeTag).filter(Boolean);
  const useDualSubsModel = modelName === DUAL_SUBS_MODEL.modelName;
  const useVocabModel = modelName === DUAL_SUBS_VOCAB_MODEL.modelName;

  return cards.map((card) => {
    const tags = [...new Set(['dual_subs', ...extraTags, ...(card.slugs || [])])];

    if (useVocabModel) {
      const cleanJp = cleanField(card.jp);
      const sentenceHtml = renderHighlightedRuby(cleanJp, card.tokens, card.targetSpan || null);
      return {
        deckName,
        modelName,
        fields: {
          Sentence: sentenceHtml,
          Word: escapeHtml(cleanField(card.word || '')),
          Reading: escapeHtml(cleanField(card.reading || '')),
          Level: escapeHtml(cleanField(card.level || '')),
          Meaning: escapeHtml(cleanField(card.meaning || '')),
          Translation: escapeHtml(cleanField(card.en)),
          Time: formatTime(card.start),
        },
        options: { allowDuplicate: false },
        tags,
      };
    }

    if (useDualSubsModel) {
      const cleanJp = cleanField(card.jp);
      const primarySlug = card.primarySlug || (card.slugs && card.slugs[0]) || null;
      const primaryPat = primarySlug ? PATTERN_BY_SLUG.get(primarySlug) : null;
      const sentenceHtml = renderHighlightedRuby(cleanJp, card.tokens, primaryPat || primarySlug);
      const grammarName =
        (card.patterns && card.patterns[0]) || (primaryPat && primaryPat.name) || '';
      const grammarNote =
        (card.notes && card.notes[0]) || (primaryPat && primaryPat.note) || '';
      return {
        deckName,
        modelName,
        fields: {
          Sentence: sentenceHtml,
          Grammar: escapeHtml(cleanField(grammarName)),
          GrammarNote: escapeHtml(cleanField(grammarNote)),
          Translation: escapeHtml(cleanField(card.en)),
          Time: formatTime(card.start),
        },
        options: { allowDuplicate: false },
        tags,
      };
    }

    const meta = [formatTime(card.start), cleanField((card.patterns || []).join(' · '))]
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
      tags,
    };
  });
}

module.exports = {
  GRAMMAR_PATTERNS,
  DUAL_SUBS_MODEL,
  DUAL_SUBS_VOCAB_MODEL,
  isUsable,
  alignPairs,
  pairsFromDualSrt,
  matchPatterns,
  findPatternSpan,
  renderHighlightedRuby,
  selectCards,
  cardsToTsv,
  buildAnkiConnectNotes,
  sanitizeTag,
  formatTime,
};
