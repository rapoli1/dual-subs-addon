'use strict';

// Generación local de furigana en macOS sin dependencias npm, usando
// CFStringTokenizer (Foundation) vía osascript (JXA) en un solo lote por
// ejecución. Incluye:
//   - Recorte de okurigana inicial/final/interno (減らさ → 減(へ)らさ)
//   - Corrección contextual de lecturas ambiguas comunes (何: なに vs なん)
//   - Glosario opcional de nombres propios del anime desde AniList GraphQL
//     (ej. 水之江 → みずのえ, 古都吹 → ことぶき)
// En plataformas sin osascript o si falla, degrada a texto plano.

const { execFileSync } = require('child_process');

const KANJI_RE = /[一-龯々ヶ]/;
const KANA_RE = /[ぁ-んァ-ヶー]/;
const PURE_KANA_RE = /^[ぁ-んァ-ヶー]+$/;

function kataToHira(str) {
  return String(str || '').replace(/[ァ-ヶ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
}

// Conversión Hepburn estándar de romaji (AniList) a hiragana.
// Devuelve null si contiene sílabas no japonesas (p. ej. nombres extranjeros).
const ROMAJI_TABLE = {
  // 3 letras
  kya: 'きゃ', kyu: 'きゅ', kyo: 'きょ',
  gya: 'ぎゃ', gyu: 'ぎゅ', gyo: 'ぎょ',
  sha: 'しゃ', shu: 'しゅ', sho: 'しょ',
  sya: 'しゃ', syu: 'しゅ', syo: 'しょ',
  shi: 'し',
  ja: 'じゃ', ju: 'じゅ', jo: 'じょ',
  jya: 'じゃ', jyu: 'じゅ', jyo: 'じょ',
  cha: 'ちゃ', chu: 'ちゅ', cho: 'ちょ',
  tya: 'ちゃ', tyu: 'ちゅ', tyo: 'ちょ',
  chi: 'ち', tsu: 'つ',
  nya: 'にゃ', nyu: 'にゅ', nyo: 'にょ',
  hya: 'ひゃ', hyu: 'ひゅ', hyo: 'ひょ',
  bya: 'びゃ', byu: 'びゅ', byo: 'びょ',
  pya: 'ぴゃ', pyu: 'ぴゅ', pyo: 'ぴょ',
  mya: 'みゃ', myu: 'みゅ', myo: 'みょ',
  rya: 'りゃ', ryu: 'りゅ', ryo: 'りょ',
  dzu: 'づ', dji: 'ぢ',
  // 2 letras
  ka: 'か', ki: 'き', ku: 'く', ke: 'け', ko: 'こ',
  ga: 'が', gi: 'ぎ', gu: 'ぐ', ge: 'げ', go: 'ご',
  sa: 'さ', si: 'し', su: 'す', se: 'せ', so: 'そ',
  za: 'ざ', zi: 'じ', ji: 'じ', zu: 'ず', ze: 'ぜ', zo: 'ぞ',
  ta: 'た', ti: 'ち', tu: 'つ', te: 'て', to: 'と',
  da: 'だ', di: 'ぢ', du: 'づ', de: 'で', do: 'ど',
  na: 'な', ni: 'に', nu: 'ぬ', ne: 'ね', no: 'の',
  ha: 'は', hi: 'ひ', hu: 'ふ', fu: 'ふ', he: 'へ', ho: 'ほ',
  ba: 'ば', bi: 'び', bu: 'ぶ', be: 'べ', bo: 'ぼ',
  pa: 'ぱ', pi: 'ぴ', pu: 'ぷ', pe: 'ぺ', po: 'ぽ',
  ma: 'ま', mi: 'み', mu: 'む', me: 'め', mo: 'も',
  ya: 'や', yu: 'ゆ', yo: 'よ',
  ra: 'ら', ri: 'り', ru: 'る', re: 'れ', ro: 'ろ',
  wa: 'わ', wi: 'ゐ', we: 'ゑ', wo: 'を',
  // 1 letra
  a: 'あ', i: 'い', u: 'う', e: 'え', o: 'お',
};

function romajiToHiragana(raw) {
  let s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/ō/g, 'ou')
    .replace(/ū/g, 'uu')
    .replace(/ā/g, 'aa')
    .replace(/ē/g, 'ee')
    .replace(/ī/g, 'ii')
    .replace(/[\s'-]+/g, '');
  if (!s || /[^a-z]/.test(s)) return null;

  let out = '';
  let i = 0;
  while (i < s.length) {
    // Consonante doble (sokuon っ), excepto nn y mm
    if (
      i + 1 < s.length &&
      s[i] === s[i + 1] &&
      !'aeiounm'.includes(s[i])
    ) {
      out += 'っ';
      i++;
      continue;
    }
    // tch -> っち
    if (s.slice(i, i + 3) === 'tch') {
      out += 'っ';
      i++;
      continue;
    }
    // m silábica antes de b/p/m (Hepburn: Honma/Homma, Namba, Senpai/Sempai)
    if (s[i] === 'm' && i + 1 < s.length && 'bpm'.includes(s[i + 1])) {
      out += 'ん';
      i++;
      continue;
    }
    // Busca la secuencia más larga (3, 2, 1)
    let matched = false;
    for (const len of [3, 2, 1]) {
      const chunk = s.slice(i, i + len);
      if (chunk.length === len && ROMAJI_TABLE[chunk]) {
        out += ROMAJI_TABLE[chunk];
        i += len;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    // n silábica (al final o antes de consonante que no sea y ni vocal)
    if (s[i] === 'n' && (i + 1 === s.length || !'aeiouy'.includes(s[i + 1]))) {
      out += 'ん';
      i++;
      continue;
    }
    return null;
  }
  return out || null;
}

function commonPrefix(strings) {
  if (!strings || strings.length < 2) return '';
  let pref = strings[0];
  for (let i = 1; i < strings.length; i++) {
    const cur = strings[i];
    let j = 0;
    while (j < pref.length && j < cur.length && pref[j] === cur[j]) j++;
    pref = pref.slice(0, j);
    if (!pref) return '';
  }
  return pref;
}

// Construye un mapa { kanji: hiragana } desde los nodos de personajes de AniList.
// Solo agrega entradas con corte seguro (espacio, apellido compartido por familia
// o frontera clara kanji/kana) para evitar segmentaciones arbitrarias.
function extractCharacterGlossary(nodes) {
  const glossary = Object.create(null);
  const byLast = new Map();

  const add = (surface, romaji) => {
    const surf = String(surface || '').trim();
    if (!surf || !KANJI_RE.test(surf) || surf.length < 2) return;
    const hira = romajiToHiragana(romaji);
    if (!hira || kataToHira(surf) === hira) return;
    if (!glossary[surf]) glossary[surf] = hira;
  };

  for (const node of nodes || []) {
    const name = node && node.name;
    if (!name || !name.native) continue;
    const native = String(name.native).trim();
    const last = name.last ? String(name.last).trim() : '';
    const first = name.first ? String(name.first).trim() : '';

    // 1. Nombre completo sin espacios (ej. 水之江梅 → みずのえうめ)
    const compactNative = native.replace(/[\s　]+/g, '');
    if (last && first) {
      add(compactNative, `${last}${first}`);
    } else if (first && !last) {
      add(compactNative, first);
    }

    // 2. Si el nativo ya trae espacio (ej. "水之江 梅")
    const parts = native.split(/[\s　]+/).filter(Boolean);
    if (parts.length === 2 && last && first) {
      add(parts[0], last);
      add(parts[1], first);
      continue;
    }

    // 3. Frontera kanji + kana (ej. 陸奥こまろ con first=Komaro → 陸奥=Michinoku)
    if (parts.length === 1 && last && first) {
      const firstHira = romajiToHiragana(first);
      if (firstHira) {
        const m = compactNative.match(/^([一-龯々ヶ]+)([ぁ-んァ-ヶー]+)$/);
        if (m && kataToHira(m[2]) === firstHira) {
          add(m[1], last);
        }
      }
      const key = last.toLowerCase();
      if (!byLast.has(key)) byLast.set(key, { romaji: last, items: [] });
      byLast.get(key).items.push({ native: compactNative, first });
    }
  }

  // 4. Prefijo común entre familiares con el mismo apellido (ej. 水之江梅 + 水之江松 → 水之江)
  for (const { romaji, items } of byLast.values()) {
    if (items.length < 2) continue;
    const unique = [...new Set(items.map((x) => x.native))];
    if (unique.length < 2) continue;
    const pref = commonPrefix(unique);
    if (pref && pref.length >= 2 && KANJI_RE.test(pref) && !PURE_KANA_RE.test(pref)) {
      add(pref, romaji);
      for (const item of items) {
        const rest = item.native.slice(pref.length);
        if (rest && item.first) add(rest, item.first);
      }
    }
  }

  return glossary;
}

const ANILIST_CHARS_QUERY = `query ($id: Int) {
  Media(id: $id, type: ANIME) {
    characters(sort: [ROLE, RELEVANCE], perPage: 25) {
      nodes {
        name { native full last first }
      }
    }
  }
}`;

async function fetchAnilistGlossary(anilistId) {
  const id = Number(anilistId);
  if (!id || !Number.isFinite(id)) return {};
  try {
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: ANILIST_CHARS_QUERY, variables: { id } }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return {};
    const json = await res.json();
    const nodes = json?.data?.Media?.characters?.nodes || [];
    return extractCharacterGlossary(nodes);
  } catch {
    return {};
  }
}

// Separa okurigana inicial/final (y kana interno único) de un token kanji+kana
// para que <ruby> envuelva solo el kanji:
//   減らさ / へらさ → 減(へ) + らさ
//   お願い / おねがい → お + 願(ねが) + い
//   取り出す / とりだす → 取(と) + り + 出(だ) + す
function splitKanjiReading(surface, rawReading) {
  const s = String(surface || '');
  if (!s) return [];
  const r = kataToHira(rawReading || '').trim();
  if (!r || !KANJI_RE.test(s) || kataToHira(s) === r) {
    return [{ text: s, reading: null }];
  }

  const sHira = kataToHira(s);

  // Prefijo kana idéntico (ej. お願い / おねがい)
  let lead = 0;
  while (
    lead < s.length &&
    lead < r.length &&
    !KANJI_RE.test(s[lead]) &&
    KANA_RE.test(s[lead]) &&
    sHira[lead] === r[lead]
  ) {
    lead++;
  }

  // Sufijo kana idéntico (okurigana, ej. 減らさ / へらさ)
  let trail = 0;
  while (
    trail < s.length - lead &&
    trail < r.length - lead &&
    !KANJI_RE.test(s[s.length - 1 - trail]) &&
    KANA_RE.test(s[s.length - 1 - trail]) &&
    sHira[s.length - 1 - trail] === r[r.length - 1 - trail]
  ) {
    trail++;
  }

  const coreSurface = s.slice(lead, s.length - trail);
  const coreReading = r.slice(lead, r.length - trail);

  if (!coreSurface || !coreReading || !KANJI_RE.test(coreSurface)) {
    return [{ text: s, reading: r }];
  }

  const out = [];
  if (lead > 0) out.push({ text: s.slice(0, lead), reading: null });

  const hasOkurigana = trail > 0;
  const mark = (text, reading) => {
    const tok = { text, reading };
    if (hasOkurigana) Object.defineProperty(tok, 'hasOkurigana', { value: true, enumerable: false });
    return tok;
  };

  // Si el núcleo es kanji + kana + kanji (ej. 取り出 / とりだ) y ese kana
  // aparece una sola vez en la lectura con espacio a ambos lados, sepáralo.
  const midMatch = coreSurface.match(/^([一-龯々ヶ]+)([ぁ-ん]+)([一-龯々ヶ]+)$/);
  if (midMatch) {
    const [, k1, midKana, k2] = midMatch;
    const firstIdx = coreReading.indexOf(midKana, 1);
    const lastIdx = coreReading.lastIndexOf(midKana);
    if (
      firstIdx > 0 &&
      firstIdx === lastIdx &&
      firstIdx + midKana.length < coreReading.length
    ) {
      out.push(mark(k1, coreReading.slice(0, firstIdx)));
      out.push({ text: midKana, reading: null });
      out.push(mark(k2, coreReading.slice(firstIdx + midKana.length)));
    } else {
      out.push(mark(coreSurface, coreReading));
    }
  } else {
    out.push(mark(coreSurface, coreReading));
  }

  if (trail > 0) out.push({ text: s.slice(s.length - trail), reading: null });
  return out;
}

// Correcciones contextuales donde CFStringTokenizer suele equivocarse:
//   - 何: siempre devuelve なん, pero ante partículas como を/が/か/も/に/へ/より/から/まで
//     o fin de cláusula es なに. Mantiene なん ante だ/で/て/と/の y contadores.
//   - 君: aislado tras un nombre propio del glosario (ej. 水之江 + 君) es el
//     honorífico くん, no el pronombre きみ.
//   - 中: tras expresiones de plazo o espacio total (今週中, 今日中, 世界中…) es じゅう.
const NAN_FOLLOW_RE = /^(?:だ|で|て|と|の|な|た|ち|つ|百|千|万|億|人|回|歳|才|時|分|秒|日|月|年|円|番|個|本|枚|匹|台|冊|杯|度|割|階|巻|話|章|倍|等|種|名|件|軒|社|校|駅|曲|着|足|頭|羽|尾|粒|通|組|対|キロ|メートル|センチ|パーセント)/;
const JUU_PREV_RE = /(?:今日|今週|今月|今年|一日|一年|一晩|世界|日本|全国|学校|部屋|家中|家|体|全身|町|街)$/;

function fixContextualReadings(tokens) {
  if (!Array.isArray(tokens)) return tokens;
  return tokens.map((tok, i) => {
    const prev = i > 0 ? tokens[i - 1] : null;
    if (tok.text === '何' && tok.reading === 'なん') {
      let nextText = '';
      for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j].text.trim();
        if (t) {
          nextText = t;
          break;
        }
      }
      if (!nextText || !NAN_FOLLOW_RE.test(nextText)) {
        return { text: tok.text, reading: 'なに' };
      }
    }
    if (tok.text === '君' && tok.reading === 'きみ' && prev && prev.isName) {
      return { text: tok.text, reading: 'くん' };
    }
    if (tok.text === '中' && tok.reading === 'ちゅう' && prev && JUU_PREV_RE.test(prev.text)) {
      return { text: tok.text, reading: 'じゅう' };
    }
    return tok;
  });
}

const JXA_TOKENIZE_SCRIPT = `
ObjC.import('Foundation');

function tokenizeOne(text) {
  var ns = $(text);
  var len = ns.length;
  var locale = $.NSLocale.localeWithLocaleIdentifier('ja');
  var tok = $.CFStringTokenizerCreate(
    null,
    ns,
    $.CFRangeMake(0, len),
    $.kCFStringTokenizerUnitWord,
    locale
  );
  var out = [];
  var lastEnd = 0;
  var guard = 0;
  var maxSteps = text.length + 64;
  var tokenType = Number($.CFStringTokenizerAdvanceToNextToken(tok));
  while (tokenType !== 0 && guard++ < maxSteps) {
    var range = $.CFStringTokenizerGetCurrentTokenRange(tok);
    var start = Number(range.location);
    var end = start + Number(range.length);
    if (start < lastEnd || end > text.length) break;
    if (start > lastEnd) {
      out.push({ text: text.slice(lastEnd, start), reading: null });
    }
    var surface = text.slice(start, end);
    var reading = null;
    if (/[\\u4e00-\\u9fff\\u3005\\u30f6]/.test(surface)) {
      var latin = $.CFStringTokenizerCopyCurrentTokenAttribute(
        tok,
        $.kCFStringTokenizerAttributeLatinTranscription
      );
      if (latin) {
        var latinStr = ObjC.unwrap(latin);
        if (latinStr) {
          var hiraNs = $(latinStr).stringByApplyingTransformReverse(
            $.NSStringTransformLatinToHiragana,
            false
          );
          var hira = hiraNs ? ObjC.unwrap(hiraNs) : null;
          if (hira && hira !== surface) reading = hira;
        }
      }
    }
    out.push({ text: surface, reading: reading });
    lastEnd = end;
    tokenType = Number($.CFStringTokenizerAdvanceToNextToken(tok));
  }
  if (lastEnd < text.length) {
    out.push({ text: text.slice(lastEnd), reading: null });
  }
  return out;
}

function run(argv) {
  var texts = JSON.parse(argv[0] || '[]');
  return JSON.stringify(texts.map(tokenizeOne));
}
`;

function plainTokens(text) {
  const s = String(text || '');
  return s ? [{ text: s, reading: null }] : [];
}

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitByGlossary(text, glossary) {
  const keys = Object.keys(glossary || {})
    .filter((k) => k && glossary[k])
    .sort((a, b) => b.length - a.length);
  if (!keys.length) return [{ text, fixed: false }];

  const re = new RegExp(keys.map(escapeRe).join('|'), 'g');
  const parts = [];
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), fixed: false });
    parts.push({ text: m[0], reading: glossary[m[0]], fixed: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), fixed: false });
  return parts;
}

function runJxaTokenizer(chunks) {
  if (!chunks.length) return [];
  if (process.platform !== 'darwin') {
    return chunks.map(plainTokens);
  }
  try {
    const stdout = execFileSync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_TOKENIZE_SCRIPT, JSON.stringify(chunks)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }
    );
    const raw = JSON.parse(String(stdout || '').trim());
    if (!Array.isArray(raw) || raw.length !== chunks.length) {
      return chunks.map(plainTokens);
    }
    return raw.map((tokens, idx) => {
      if (!Array.isArray(tokens)) return plainTokens(chunks[idx]);
      const expanded = [];
      for (const tok of tokens) {
        if (!tok || typeof tok.text !== 'string' || !tok.text) continue;
        expanded.push(...splitKanjiReading(tok.text, tok.reading));
      }
      const joined = expanded.map((t) => t.text).join('');
      return joined === chunks[idx] ? expanded : plainTokens(chunks[idx]);
    });
  } catch {
    return chunks.map(plainTokens);
  }
}

function tokenizeBatch(texts, opts = {}) {
  const list = (texts || []).map((t) => String(t || ''));
  if (!list.length) return [];
  const glossary = opts && opts.glossary ? opts.glossary : null;

  // Parte cada frase en segmentos libres + entradas fijas del glosario, y
  // manda todos los segmentos libres en una sola llamada a osascript.
  const plans = list.map((text) => splitByGlossary(text, glossary));
  const freeChunks = [];
  for (const plan of plans) {
    for (const seg of plan) {
      if (!seg.fixed && seg.text) {
        seg.chunkIdx = freeChunks.length;
        freeChunks.push(seg.text);
      }
    }
  }

  const tokenizedChunks = runJxaTokenizer(freeChunks);

  return plans.map((plan, idx) => {
    const combined = [];
    for (const seg of plan) {
      if (seg.fixed) {
        combined.push({ text: seg.text, reading: seg.reading, isName: true });
      } else if (seg.chunkIdx !== undefined) {
        combined.push(...tokenizedChunks[seg.chunkIdx]);
      }
    }
    const fixed = fixContextualReadings(combined).map((t) => {
      const tok = { text: t.text, reading: t.reading };
      if (t.hasOkurigana) Object.defineProperty(tok, 'hasOkurigana', { value: true, enumerable: false });
      return tok;
    });
    const joined = fixed.map((t) => t.text).join('');
    return joined === list[idx] ? fixed : plainTokens(list[idx]);
  });
}

module.exports = {
  kataToHira,
  romajiToHiragana,
  extractCharacterGlossary,
  fetchAnilistGlossary,
  splitKanjiReading,
  fixContextualReadings,
  tokenizeBatch,
};
