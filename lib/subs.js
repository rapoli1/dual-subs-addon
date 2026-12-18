'use strict';

const zlib = require('zlib');

// ---------------------------------------------------------------------------
// Utilidades de tiempo
// ---------------------------------------------------------------------------

function pad(n, w) {
  return String(n).padStart(w, '0');
}

function msToSrtTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(milli, 3)}`;
}

// "HH:MM:SS,mmm" / "HH:MM:SS.mmm" / "MM:SS.mmm" (VTT) / "H:MM:SS.cc" (ASS) -> ms
function parseTimestamp(str) {
  const m = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(str.trim());
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const frac = Number(m[4].padEnd(3, '0'));
  return ((h * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + frac;
}

// ---------------------------------------------------------------------------
// Limpieza de texto de cue
// ---------------------------------------------------------------------------

const BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

function cleanText(text) {
  return text
    .replace(BIDI_RE, '')
    .replace(/\{[^}]*\}/g, '') // bloques de override de ASS que se cuelan en SRT
    .replace(/<[^>]+>/g, '') // etiquetas HTML (<i>, <font>, ...)
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Parsers: SRT / VTT / ASS -> [{ start, end, text }] en ms, ordenados
// ---------------------------------------------------------------------------

const TS_LINE = /((?:\d{1,2}:)?\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[,.]\d{1,3})/;

function parseSrtLike(content) {
  const cues = [];
  const blocks = content.replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    const tsIdx = lines.findIndex((l) => TS_LINE.test(l));
    if (tsIdx === -1) continue;
    const m = TS_LINE.exec(lines[tsIdx]);
    const start = parseTimestamp(m[1]);
    const end = parseTimestamp(m[2]);
    if (start === null || end === null || end <= start) continue;
    const text = cleanText(lines.slice(tsIdx + 1).join('\n'));
    if (text) cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}

function parseAss(content) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let section = '';
  let format = null;
  const cues = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^\[.+\]$/.test(line)) {
      section = line.toLowerCase();
      continue;
    }
    // Solo el Format: y Dialogue: de [Events] (evita el Format: de [V4+ Styles]).
    if (section && section !== '[events]') continue;
    if (line.startsWith('Format:') && !format) {
      format = line.slice('Format:'.length).split(',').map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!line.startsWith('Dialogue:') || !format) continue;
    const body = line.slice('Dialogue:'.length).trim();
    // El campo Text es el último y puede contener comas: se parte solo
    // hasta completar los campos del Format.
    const parts = [];
    let rest = body;
    for (let i = 0; i < format.length - 1; i++) {
      const idx = rest.indexOf(',');
      if (idx === -1) break;
      parts.push(rest.slice(0, idx));
      rest = rest.slice(idx + 1);
    }
    parts.push(rest);
    const rec = {};
    format.forEach((f, i) => (rec[f] = parts[i]));
    const start = parseTimestamp(rec.start || '');
    const end = parseTimestamp(rec.end || '');
    if (start === null || end === null || end <= start) continue;
    const text = cleanText((rec.text || '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' '));
    if (text) cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}

function parseSubtitles(content, filenameHint = '') {
  const head = content.slice(0, 2048);
  if (
    /\[Script Info\]/i.test(head) ||
    /^Dialogue:/m.test(head) ||
    /\.(ass|ssa)$/i.test(filenameHint)
  ) {
    const cues = parseAss(content);
    if (cues.length) return cues;
  }
  return parseSrtLike(content);
}

// ---------------------------------------------------------------------------
// Decodificación de texto: UTF-16 BOM, UTF-8 y respaldo a Shift-JIS (subs JP)
// ---------------------------------------------------------------------------

function decodeSubtitleBuffer(buf) {
  if (buf.length >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(buf);
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(buf);
    }
  }
  const utf8 = new TextDecoder('utf-8').decode(buf);
  const badUtf8 = (utf8.match(/\uFFFD/g) || []).length;
  if (badUtf8 === 0) return utf8;
  try {
    const sjis = new TextDecoder('shift-jis').decode(buf);
    const badSjis = (sjis.match(/\uFFFD/g) || []).length;
    return badSjis < badUtf8 ? sjis : utf8;
  } catch {
    return utf8;
  }
}

// ---------------------------------------------------------------------------
// Lector ZIP mínimo (stored / deflate) — Kitsunekko reparte muchos .zip
// ---------------------------------------------------------------------------

function unzipEntries(buf) {
  // Busca el End Of Central Directory desde el final.
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('ZIP inválido: sin EOCD');
  const cdCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < cdCount; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    if (off + 46 + nameLen > buf.length) break;
    const nameBuf = buf.subarray(off + 46, off + 46 + nameLen);
    const name = flags & 0x0800 ? nameBuf.toString('utf8') : decodeSubtitleBuffer(nameBuf);
    off += 46 + nameLen + extraLen + commentLen;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    // Salta la cabecera local para llegar a los datos.
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;
    const data = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries.set(name, Buffer.from(data));
      else if (method === 8) entries.set(name, zlib.inflateRawSync(data));
    } catch {
      // Entrada corrupta o método no soportado: se ignora.
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Detección automática de desfase constante entre pista JP y secundaria
// ---------------------------------------------------------------------------

function shiftCues(cues, offsetMs) {
  if (!offsetMs) return cues.map((c) => ({ ...c }));
  const out = [];
  for (const c of cues) {
    const start = Math.max(0, c.start + offsetMs);
    const end = c.end + offsetMs;
    if (end > start) out.push({ start, end, text: c.text });
  }
  return out;
}

function estimateOffsetMs(primary, secondary, opts = {}) {
  const maxOffsetMs = opts.maxOffsetMs ?? 60000;
  const minOffsetMs = opts.minOffsetMs ?? 600;
  const binMs = 200;
  const n = Math.min(primary.length, secondary.length);
  if (n < 15) return 0;

  const bins = new Map();
  let j = 0;
  for (const p of primary) {
    while (j < secondary.length && secondary[j].start < p.start - maxOffsetMs) j++;
    for (let k = j; k < secondary.length && secondary[k].start <= p.start + maxOffsetMs; k++) {
      const diff = p.start - secondary[k].start;
      const b = Math.round(diff / binMs);
      bins.set(b, (bins.get(b) || 0) + 1);
    }
  }

  const windowScore = (b) =>
    (bins.get(b - 2) || 0) +
    (bins.get(b - 1) || 0) +
    (bins.get(b) || 0) +
    (bins.get(b + 1) || 0) +
    (bins.get(b + 2) || 0);
  const zeroScore = windowScore(0);

  let bestBin = 0;
  let bestScore = zeroScore;
  for (const b of bins.keys()) {
    const score = windowScore(b);
    if (score > bestScore) {
      bestScore = score;
      bestBin = b;
    }
  }

  const approxOffset = bestBin * binMs;
  if (Math.abs(approxOffset) < minOffsetMs) return 0;
  const minVotes = Math.max(10, Math.floor(n * 0.25));
  if (bestScore < minVotes || bestScore < zeroScore * 1.6) return 0;

  // Refina con la mediana de las diferencias dentro de ±600 ms del pico.
  const diffs = [];
  j = 0;
  for (const p of primary) {
    while (j < secondary.length && secondary[j].start < p.start - maxOffsetMs) j++;
    for (let k = j; k < secondary.length && secondary[k].start <= p.start + maxOffsetMs; k++) {
      const diff = p.start - secondary[k].start;
      if (Math.abs(diff - approxOffset) <= 600) diffs.push(diff);
    }
  }
  if (!diffs.length) return 0;
  diffs.sort((a, b) => a - b);
  const mid = Math.floor(diffs.length / 2);
  const median = diffs.length % 2 ? diffs[mid] : (diffs[mid - 1] + diffs[mid]) / 2;
  return Math.round(median / 10) * 10;
}

function alignSecondaryCues(primary, secondary, opts = {}) {
  const offsetMs = estimateOffsetMs(primary, secondary, opts);
  return {
    cues: offsetMs ? shiftCues(secondary, offsetMs) : secondary,
    offsetMs,
  };
}

// ---------------------------------------------------------------------------
// Fusión por solape de tiempos (JP principal + secundario debajo)
// ---------------------------------------------------------------------------

function cueAt(cues, t0, t1, idxRef) {
  // Recolecta todas las cues activas en [t0, t1) deduplicando líneas idénticas
  // (p. ej. capas duplicadas en ASS o carteles + diálogo simultáneos).
  while (idxRef.i < cues.length && cues[idxRef.i].end <= t0) idxRef.i++;
  const active = [];
  for (let j = idxRef.i; j < cues.length && cues[j].start < t1; j++) {
    if (cues[j].end > t0 && !active.includes(cues[j].text)) {
      active.push(cues[j].text);
    }
  }
  return active.join('\n');
}

function smoothSlivers(segments, minSliverMs) {
  if (!minSliverMs || minSliverMs <= 0 || segments.length < 2) return segments;
  const out = segments.map((s) => ({ ...s }));
  // Absorbe micro-segmentos de una sola pista (<= minSliverMs) en un vecino
  // contiguo que ya muestra esa misma pista junto con el segundo idioma.
  // Evita saltos verticales de 1 -> 2 -> 1 líneas sin perder texto.
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const cur = out[i];
      if (cur.jp && cur.en) continue;
      if (cur.end - cur.start > minSliverMs) continue;
      const prev = i > 0 ? out[i - 1] : null;
      const next = i + 1 < out.length ? out[i + 1] : null;
      const matches = (nb) =>
        Boolean(nb && nb.jp && nb.en && (cur.jp ? nb.jp === cur.jp : nb.en === cur.en));
      const canNext = matches(next) && cur.end === next.start;
      const canPrev = matches(prev) && prev.end === cur.start;
      if (canNext) {
        next.start = cur.start;
        out.splice(i, 1);
        changed = true;
        break;
      }
      if (canPrev) {
        prev.end = cur.end;
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

// Soporta furigana anidado dentro de la etiqueta de hablante, p. ej. （育子(いくこ)）.
const SPEAKER_TAG =
  '(?:（(?:[^（）()。！？…、!?]|\\([^()]{1,12}\\)){1,18}）|\\((?:[^()（）。！？…、!?]|（[^（）]{1,12}）){1,18}\\))';
const LEADING_SPEAKER_RE = new RegExp(`^\\s*${SPEAKER_TAG}[:：]?\\s*(?=\\S)`);
const INLINE_SPEAKER_RE = new RegExp(`([\\s\\u3000]+)${SPEAKER_TAG}[:：]?\\s*(?=\\S)`, 'g');

function stripSpeakerLabel(text) {
  let out = String(text || '').replace(BIDI_RE, '');
  let prev;
  do {
    prev = out;
    out = out.replace(LEADING_SPEAKER_RE, '');
  } while (out !== prev);
  return out.replace(INLINE_SPEAKER_RE, ' ');
}

function flattenTrack(text, stripSpeakers = false) {
  const joined = String(text || '')
    .replace(BIDI_RE, '')
    .split('\n')
    .map((l) => (stripSpeakers ? l.replace(LEADING_SPEAKER_RE, '') : l).trim())
    .filter(Boolean)
    .join(' ')
    .replace(/[ \t\u3000]{2,}/g, ' ')
    .trim();
  return (stripSpeakers ? stripSpeakerLabel(joined) : joined)
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function formatSecondaryLine(text, style = 'plain') {
  if (!text) return '';
  if (style === 'italic') return `<i>${text}</i>`;
  if (style === 'color') return `<font color="#D0D0D0"><i>${text}</i></font>`;
  return text;
}

function mergeCues(primary, secondary, opts = {}) {
  const flatten = opts.flatten !== false;
  const stripSpeakers = opts.stripSpeakers !== false;
  const secondaryStyle = opts.secondaryStyle || 'plain';
  const fmtPrimary = (t) => (flatten ? flattenTrack(t, stripSpeakers) : t);
  const fmtSecondary = (t) => (flatten ? flattenTrack(t, false) : t);

  if (!primary.length) {
    return secondary
      .map((c) => ({ start: c.start, end: c.end, text: fmtSecondary(c.text) }))
      .filter((c) => c.text);
  }
  if (!secondary.length) {
    return primary
      .map((c) => ({ start: c.start, end: c.end, text: fmtPrimary(c.text) }))
      .filter((c) => c.text);
  }
  const minSliverMs = opts.minSliverMs ?? 300;

  const bounds = new Set();
  for (const c of primary) {
    bounds.add(c.start);
    bounds.add(c.end);
  }
  for (const c of secondary) {
    bounds.add(c.start);
    bounds.add(c.end);
  }
  const sorted = [...bounds].sort((a, b) => a - b);

  const pIdx = { i: 0 };
  const sIdx = { i: 0 };
  const segments = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const t0 = sorted[i];
    const t1 = sorted[i + 1];
    if (t1 - t0 < 1) continue;
    const jp = fmtPrimary(cueAt(primary, t0, t1, pIdx));
    const en = fmtSecondary(cueAt(secondary, t0, t1, sIdx));
    if (!jp && !en) continue;
    const last = segments[segments.length - 1];
    if (last && last.jp === jp && last.en === en && last.end === t0) {
      last.end = t1;
    } else {
      segments.push({ start: t0, end: t1, jp, en });
    }
  }
  const smoothed = smoothSlivers(segments, minSliverMs);
  return smoothed.map((s) => ({
    start: s.start,
    end: s.end,
    text:
      s.jp && s.en
        ? `${s.jp}\n${formatSecondaryLine(s.en, secondaryStyle)}`
        : s.jp || s.en,
  }));
}

function cuesToSrt(cues) {
  return (
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${msToSrtTime(c.start)} --> ${msToSrtTime(c.end)}\n${c.text}\n`
      )
      .join('\n') + '\n'
  );
}

module.exports = {
  parseSubtitles,
  decodeSubtitleBuffer,
  unzipEntries,
  shiftCues,
  estimateOffsetMs,
  alignSecondaryCues,
  stripSpeakerLabel,
  flattenTrack,
  formatSecondaryLine,
  mergeCues,
  cuesToSrt,
  parseTimestamp,
  msToSrtTime,
};
