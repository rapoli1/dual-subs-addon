'use strict';

// Extracción local de tarjetas de vocabulario desde los subtítulos duales.
// 1. Toma las frases completas y limpias del episodio (reutilizando isUsable).
// 2. Extrae palabras de contenido con kanji (compuestos de 2+ kanji y verbos/
//    adjetivos con okurigana) excluyendo nombres propios del anime (glosario
//    de AniList) y palabras ultra-básicas/pronombres.
// 3. Consulta Jisho (JMdict, gratis y sin API key) para obtener forma
//    diccionario, lectura exacta, nivel JLPT, categoría y definición.
// 4. Elige las N palabras más rentables (priorizando JLPT N4–N3 comunes,
//    frecuencia en el episodio y reparto a lo largo del capítulo) junto con su
//    mejor frase de ejemplo.

const { isUsable } = require('./cards');
const { tokenizeBatch, kataToHira } = require('./furigana');

const KANJI_RE = /[一-龯々]/;
const COMPOUND_RE = /^[一-龯々]{2,4}$/;
const WORD_WITH_KANJI_RE = /^[一-龯々][一-龯々ぁ-ん]{1,5}$/;

// Palabras ultra-frecuentes (pronombres, números, tiempo básico, fillers) que
// no vale la pena consultar ni convertir en tarjeta de vocabulario N4–N3.
const STOP_WORDS = new Set([
  '私', '僕', '俺', '君', '彼', '彼女', '自分', '相手', '名前', '人間',
  '今日', '明日', '昨日', '今年', '今度', '今回', '最近', '毎日', '時間',
  '本当', '大丈夫', '一番', '一緒', '全然', '絶対', '最初', '最後', '全部',
  '先生', '先輩', '学校', '友達', '家族', '仕事', '意味', '理由', '問題',
  '気分', '気持ち', '気持', '出来', '普通', '特別', '必要', '無理', '以上', '以下', '以外',
  '場合', '結果', '方法', '大変', '一体', '一応', '一生', '二人', '一人',
  '三人', '全員', '何度', '何人', '何か', '何も', '何だ', '全て', '仕方',
  '本当', '実際', '当然', '絶対', '本当', '元気', '好き', '嫌い', '綺麗',
  '下手', '上手', '親切', '便利', '簡単', '有名', '安全', '危険', '自由',
  '男', '女', '人', '子', '目', '手', '口', '顔', '声', '心', '体', '頭',
  '中', '上', '下', '前', '後', '横', '隣', '外', '内', '側', '方', '所',
  '事', '物', '気', '話', '音', '色', '形', '数', '分', '秒', '時', '日',
  '月', '年', '週', '回', '度', '番', '円', '個', '本', '枚', '名', '人',
  '見', '行', '来', '出', '入', '言', '思', '知', '聞', '食', '飲', '書',
  '読', '買', '作', '持', '待', '立', '使', '取', '知っ', '思っ', '言っ',
]);

// Quita partículas/terminaciones coloquiales pegadas si algún token viene largo.
function cleanCandidateSurface(surface) {
  return String(surface || '').trim();
}

function sentenceQualityScore(pair) {
  const compact = pair.jp.replace(/[\s、。！？!?,.「」『』・…ー~〜]/g, '');
  let score = 0;
  if (compact.length >= 10 && compact.length <= 28) score += 2;
  else if (compact.length >= 8 && compact.length <= 36) score += 1;
  if (pair.en.length >= 12 && pair.en.length <= 85) score += 1;
  if (/[。！？?!]$/.test(pair.jp) || /[.!?]$/.test(pair.en)) score += 0.5;
  // Penaliza líneas EN contaminadas con carteles en mayúsculas (p. ej. "- TODAY'S PATTERN -").
  if (/(?:^|\s)-\s*[A-Z]{4,}/.test(pair.en)) score -= 2.5;
  return score;
}

// Reconstruye palabras candidatas desde una oración ya tokenizada con
// tokenizeBatch (que parte okurigana, ej. 痩(や)+せ+細(ほそ)+る → 痩せ細る).
function extractWordsFromTokens(tokens, glossaryKeys) {
  const found = [];
  const nameSet = new Set(glossaryKeys || []);

  // Registra rangos de tokens que llevaban okurigana (ej. 出来 en 出来た,
  // 気持 en 気持ち) para no recortarlos como sustantivos sueltos erróneos.
  const okuriganaRanges = [];
  let cursor = 0;
  for (const t of tokens) {
    const s = cursor;
    const e = cursor + t.text.length;
    cursor = e;
    if (t.hasOkurigana) okuriganaRanges.push({ start: s, end: e });
  }

  // 1. Reconstruye la frase completa y busca compuestos puros de 2–4 kanji
  //    (p. ej. 業務, 説明, 信頼, 期待, 得意, 予感, 国語, 生徒会, 報知器).
  const fullText = tokens.map((t) => t.text).join('');
  const compoundRe = /[一-龯々]{2,4}/g;
  let m;
  while ((m = compoundRe.exec(fullText)) !== null) {
    const word = m[0];
    const start = m.index;
    const end = start + word.length;
    if (STOP_WORDS.has(word)) continue;
    if (okuriganaRanges.some((r) => start < r.end && end > r.start)) continue;
    // Evita cualquier palabra que caiga dentro o coincida con un nombre propio.
    let overlapsName = false;
    for (const nk of nameSet) {
      if (nk.includes(word) || word.includes(nk)) {
        overlapsName = true;
        break;
      }
    }
    if (overlapsName) continue;
    // Evita cortar un compuesto de 5+ kanji en pedazos arbitrarios.
    const charBefore = start > 0 ? fullText[start - 1] : '';
    const charAfter = end < fullText.length ? fullText[end] : '';
    if (KANJI_RE.test(charBefore) || KANJI_RE.test(charAfter)) continue;
    found.push({ surface: word, start, end, kind: 'compound' });
  }

  // 2. También recoge palabras kanji + okurigana cuando un token con kanji
  //    va seguido de un token hiragana corto (ej. 予感, 抑え, 減らさ, 高鳴り).
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const start = pos;
    const end = pos + tok.text.length;
    pos = end;

    if (!tok.reading || !KANJI_RE.test(tok.text)) continue;
    if (nameSet.has(tok.text)) continue;

    // Si es un solo kanji seguido de 1-2 hiragana (verbo/adj como 減ら, 頼む, 抑え)
    if (tok.text.length === 1 && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (!next.reading && /^[ぁ-ん]{1,2}$/.test(next.text)) {
        const surface = tok.text + next.text;
        // Solo si no cae dentro de un compuesto ya capturado y no es stop word
        if (
          !STOP_WORDS.has(tok.text) &&
          !STOP_WORDS.has(surface) &&
          WORD_WITH_KANJI_RE.test(surface) &&
          !/^[一-龯](?:の|が|を|に|へ|と|で|も|は|や|か|よ|ね|な|だ|さ)$/.test(surface)
        ) {
          const overlaps = found.some((f) => start < f.end && end + next.text.length > f.start);
          if (!overlaps) {
            found.push({ surface, start, end: end + next.text.length, kind: 'stem' });
          }
        }
      }
    }
  }

  return found;
}

function parseJishoEntry(querySurface, data) {
  if (!Array.isArray(data) || !data.length) return null;

  // Busca coincidencia exacta en slug o formas japonesas; para stems de verbo
  // (ej. 減ら, 抑え) acepta un verbo/adjetivo cuya forma escrita empiece por el
  // mismo kanji + primer kana de okurigana.
  let chosen = null;
  for (const item of data.slice(0, 6)) {
    const forms = item.japanese || [];
    const exact = forms.some((f) => f.word === querySurface) || item.slug === querySurface;
    if (exact) {
      chosen = item;
      break;
    }
  }
  if (!chosen && !COMPOUND_RE.test(querySurface)) {
    const stem = querySurface.slice(0, 2);
    chosen = data.slice(0, 4).find((item) =>
      (item.japanese || []).some(
        (f) =>
          f.word &&
          f.word.startsWith(stem) &&
          f.word.length <= querySurface.length + 2
      )
    );
  }
  if (!chosen) return null;

  const jpForm =
    (chosen.japanese || []).find((f) => f.word === querySurface) ||
    (chosen.japanese || []).find((f) => f.word) ||
    (chosen.japanese || [])[0];
  if (!jpForm || !jpForm.reading) return null;

  const senses = (chosen.senses || []).filter(
    (s) =>
      Array.isArray(s.english_definitions) &&
      s.english_definitions.length > 0 &&
      !(s.parts_of_speech || []).some((p) => /Wikipedia/i.test(p))
  );
  if (!senses.length) return null;

  // Ignora entradas que son solo nombres propios en JMdict
  const primaryPos = senses[0].parts_of_speech || [];
  if (
    primaryPos.length &&
    primaryPos.every((p) => /Place|Person|Name|Organization|Company/i.test(p))
  ) {
    return null;
  }

  const defs = [];
  for (const sense of senses.slice(0, 2)) {
    const line = sense.english_definitions.slice(0, 4).join(', ');
    if (line && !defs.includes(line)) defs.push(line);
  }

  const jlptList = (chosen.jlpt || [])
    .map((t) => {
      const m = String(t).match(/jlpt-n([1-5])/i);
      return m ? Number(m[1]) : null;
    })
    .filter(Boolean);
  // Si trae varios niveles, el número más alto es el más accesible (ej. N4 antes que N3).
  const jlptNum = jlptList.length ? Math.max(...jlptList) : null;

  const shortPos = [
    ...new Set(
      primaryPos
        .map((p) =>
          String(p)
            .replace(/Suru verb - included/i, 'Suru verb')
            .replace(/Godan verb with .* ending/i, 'Godan verb')
            .replace(/Ichidan verb/i, 'Ichidan verb')
            .replace(/Na-adjective \(keiyodoshi\)/i, 'Na-adj')
            .replace(/I-adjective \(keiyoushi\)/i, 'I-adj')
            .replace(/Adverb \(fukushi\)/i, 'Adverb')
            .replace(/Noun which may take the genitive case particle 'no'/i, 'Noun')
        )
        .filter((p) => !/transitive|intransitive/i.test(p))
    ),
  ]
    .slice(0, 2)
    .join(' · ');

  return {
    word: jpForm.word || querySurface,
    reading: kataToHira(jpForm.reading),
    jlptNum,
    jlpt: jlptNum ? `JLPT N${jlptNum}` : '',
    jlptSlug: jlptNum ? `jlpt_n${jlptNum}` : '',
    isCommon: Boolean(chosen.is_common),
    pos: shortPos,
    meaning: defs.join(' / '),
  };
}

async function lookupJisho(surface) {
  const q = cleanCandidateSurface(surface);
  if (!q) return null;
  try {
    const url = `https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'dual-subs-addon/1.2',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return parseJishoEntry(q, json && json.data);
  } catch {
    return null;
  }
}

function scoreVocabEntry(entry, episodeFreq, bestSentenceScore) {
  if (!entry) return -Infinity;
  // Descarta N5 (demasiado básico) y palabras raras no comunes sin JLPT.
  if (entry.jlptNum === 5) return -10;
  if (!entry.isCommon && !entry.jlptNum) return -10;

  let score = 0;
  if (entry.jlptNum === 3) score += 5.5;
  else if (entry.jlptNum === 4) score += 4.5;
  else if (entry.jlptNum === 2) score += 3.5;
  else if (entry.jlptNum === 1) score += 2.2;
  else score += 1.8; // común sin etiqueta JLPT (frecuente en anime)

  if (entry.isCommon) score += 2.5;
  else score -= 2.5;

  // Palabras que aparecen 2+ veces en el episodio tienen retorno inmediato.
  if (episodeFreq >= 2) score += Math.min(2, (episodeFreq - 1) * 0.9);
  score += bestSentenceScore * 0.5;
  return score;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

// Selecciona ~count tarjetas de vocabulario clave desde los pares del episodio.
// Acepta opts.lookup (inyectable para tests sin red) y opts.glossary (AniList).
async function selectVocabCards(pairs, count = 10, opts = {}) {
  const glossary = (opts && opts.glossary) || {};
  const glossaryKeys = Object.keys(glossary);
  const lookupFn = (opts && opts.lookup) || lookupJisho;

  const usable = (pairs || []).filter(isUsable);
  const seenJp = new Set();
  const deduped = usable.filter((p) => {
    if (seenJp.has(p.jp)) return false;
    seenJp.add(p.jp);
    return true;
  });
  if (!deduped.length) return [];

  const tokenLists =
    opts && Array.isArray(opts.tokenLists) && opts.tokenLists.length === deduped.length
      ? opts.tokenLists
      : tokenizeBatch(
          deduped.map((p) => p.jp),
          { glossary }
        );

  // Agrupa ocurrencias por forma superficial para calcular frecuencia y elegir
  // la mejor frase de ejemplo para cada palabra.
  const bySurface = new Map();
  for (let i = 0; i < deduped.length; i++) {
    const pair = deduped[i];
    const tokens = tokenLists[i];
    const sentScore = sentenceQualityScore(pair);
    const words = extractWordsFromTokens(tokens, glossaryKeys);
    const seenInSent = new Set();

    for (const w of words) {
      if (seenInSent.has(w.surface)) continue;
      seenInSent.add(w.surface);
      if (!bySurface.has(w.surface)) {
        bySurface.set(w.surface, {
          surface: w.surface,
          kind: w.kind,
          count: 0,
          occurrences: [],
        });
      }
      const bucket = bySurface.get(w.surface);
      bucket.count++;
      bucket.occurrences.push({
        pair,
        tokens,
        start: w.start,
        end: w.end,
        sentScore,
      });
    }
  }

  // Prioriza compuestos de 2+ kanji primero y luego stems; limita consultas a Jisho.
  const maxLookups = Math.max(55, count * 5);
  const preRanked = [...bySurface.values()]
    .sort((a, b) => {
      const kindDiff = (b.kind === 'compound' ? 1 : 0) - (a.kind === 'compound' ? 1 : 0);
      if (kindDiff !== 0) return kindDiff;
      if (b.count !== a.count) return b.count - a.count;
      return b.occurrences[0].sentScore - a.occurrences[0].sentScore;
    })
    .slice(0, maxLookups);

  const lookedUp = await mapWithConcurrency(preRanked, 5, async (cand) => {
    const entry = await lookupFn(cand.surface);
    if (!entry) return null;
    const sortedOccs = [...cand.occurrences].sort(
      (a, b) => b.sentScore - a.sentScore || a.pair.start - b.pair.start
    );
    const bestOcc = sortedOccs[0];
    const score = scoreVocabEntry(entry, cand.count, bestOcc.sentScore);
    return {
      surface: cand.surface,
      entry,
      score,
      count: cand.count,
      occurrences: sortedOccs,
      bestOcc,
    };
  });

  // Deduplica por forma diccionario (entry.word) conservando el mejor puntaje.
  const byDictWord = new Map();
  for (const item of lookedUp) {
    if (!item || item.score <= 0) continue;
    const key = item.entry.word;
    const prev = byDictWord.get(key);
    if (!prev || item.score > prev.score) {
      byDictWord.set(key, item);
    }
  }

  const ranked = [...byDictWord.values()].sort(
    (a, b) => b.score - a.score || a.bestOcc.pair.start - b.bestOcc.pair.start
  );

  // Elige palabras evitando repetir la misma frase y repartiendo por tiempo.
  const picked = [];
  const usedSentences = new Set();

  const tryAdd = (item, minGapMs) => {
    if (picked.length >= count) return false;
    if (picked.some((p) => p.entry.word === item.entry.word)) return false;
    const occ = item.occurrences.find(
      (o) =>
        !usedSentences.has(o.pair.jp) &&
        picked.every((p) => Math.abs(p.occ.pair.start - o.pair.start) >= minGapMs)
    );
    if (!occ) return false;
    usedSentences.add(occ.pair.jp);
    picked.push({ ...item, occ });
    return true;
  };

  // Pasada 1: con separación mínima de 25 s entre ejemplos.
  for (const item of ranked) {
    if (picked.length >= count) break;
    tryAdd(item, 25000);
  }
  // Pasada 2: si faltan para llegar a count, relaja separación pero sin repetir frase.
  for (const item of ranked) {
    if (picked.length >= count) break;
    tryAdd(item, 0);
  }

  return picked
    .sort((a, b) => a.occ.pair.start - b.occ.pair.start)
    .map(({ entry, occ, surface }) => ({
      start: occ.pair.start,
      jp: occ.pair.jp,
      en: occ.pair.en,
      tokens: occ.tokens,
      word: entry.word,
      reading: entry.reading,
      level: [entry.jlpt, entry.pos].filter(Boolean).join(' · '),
      meaning: entry.meaning,
      jlpt: entry.jlpt,
      slugs: ['vocab', ...(entry.jlptSlug ? [entry.jlptSlug] : [])],
      targetSpan: { start: occ.start, end: occ.end },
      surface,
    }));
}

module.exports = {
  STOP_WORDS,
  extractWordsFromTokens,
  parseJishoEntry,
  lookupJisho,
  scoreVocabEntry,
  selectVocabCards,
};
