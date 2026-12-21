'use strict';

// Generación local de furigana en macOS sin dependencias npm, usando
// CFStringTokenizer (Foundation) vía osascript (JXA) en un solo lote por
// ejecución. En plataformas sin osascript o si falla, devuelve tokens sin
// lectura para degradar a texto plano sin romper el flujo.

const { execFileSync } = require('child_process');

const KANJI_RE = /[一-龯々ヶ]/;
const KANA_RE = /[ぁ-んァ-ヶー]/;

function kataToHira(str) {
  return String(str || '').replace(/[ァ-ヶ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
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
      out.push({ text: k1, reading: coreReading.slice(0, firstIdx) });
      out.push({ text: midKana, reading: null });
      out.push({ text: k2, reading: coreReading.slice(firstIdx + midKana.length) });
    } else {
      out.push({ text: coreSurface, reading: coreReading });
    }
  } else {
    out.push({ text: coreSurface, reading: coreReading });
  }

  if (trail > 0) out.push({ text: s.slice(s.length - trail), reading: null });
  return out;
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

function tokenizeBatch(texts) {
  const list = (texts || []).map((t) => String(t || ''));
  if (!list.length) return [];
  if (process.platform !== 'darwin') {
    return list.map(plainTokens);
  }
  try {
    const stdout = execFileSync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_TOKENIZE_SCRIPT, JSON.stringify(list)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }
    );
    const raw = JSON.parse(String(stdout || '').trim());
    if (!Array.isArray(raw) || raw.length !== list.length) {
      return list.map(plainTokens);
    }
    return raw.map((tokens, idx) => {
      if (!Array.isArray(tokens)) return plainTokens(list[idx]);
      const expanded = [];
      for (const tok of tokens) {
        if (!tok || typeof tok.text !== 'string' || !tok.text) continue;
        expanded.push(...splitKanjiReading(tok.text, tok.reading));
      }
      const joined = expanded.map((t) => t.text).join('');
      return joined === list[idx] ? expanded : plainTokens(list[idx]);
    });
  } catch {
    return list.map(plainTokens);
  }
}

module.exports = {
  kataToHira,
  splitKanjiReading,
  tokenizeBatch,
};
