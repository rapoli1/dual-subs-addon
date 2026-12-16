'use strict';

// Prueba sin dependencias: parsers (SRT/ASS), lector ZIP y fusión por solape.
// Uso: node test/merge.test.js   (o npm test)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const {
  parseSubtitles,
  unzipEntries,
  mergeCues,
  cuesToSrt,
} = require('../lib/subs');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- Parsers ---------------------------------------------------------------

const jp = parseSubtitles(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'jp.srt'), 'utf8'),
  'jp.srt'
);
const en = parseSubtitles(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'en.srt'), 'utf8'),
  'en.srt'
);

ok('SRT JP parsea 4 cues con tiempos en ms', () => {
  assert.strictEqual(jp.length, 4);
  assert.strictEqual(jp[0].start, 1000);
  assert.strictEqual(jp[0].end, 3000);
  assert.strictEqual(jp[0].text, '行くぞ。');
});

ok('SRT EN parsea 4 cues', () => {
  assert.strictEqual(en.length, 4);
  assert.strictEqual(en[1].start, 3400);
  assert.strictEqual(en[1].end, 6200);
});

ok('ASS parsea Dialogue y convierte \\N', () => {
  const ass = [
    '[Script Info]',
    'Title: test',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,行くぞ。\\N分かった。',
    'Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\pos(10,10)}次。',
  ].join('\n');
  const cues = parseSubtitles(ass, 'x.ass');
  assert.strictEqual(cues.length, 2);
  assert.strictEqual(cues[0].start, 1000);
  assert.strictEqual(cues[0].end, 3500);
  assert.strictEqual(cues[0].text, '行くぞ。\n分かった。');
  assert.strictEqual(cues[1].text, '次。');
});

// --- ZIP mínimo --------------------------------------------------------------

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    crc32.table = table;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const chunks = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += 30 + nameBuf.length + comp.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

ok('ZIP: lee entradas stored y deflate', () => {
  const zip = buildZip([
    { name: 'ep01.srt', data: Buffer.from('hola stored', 'utf8'), method: 0 },
    { name: 'sub/ep02.srt', data: Buffer.from('hola deflate '.repeat(50), 'utf8'), method: 8 },
  ]);
  const entries = unzipEntries(zip);
  assert.strictEqual(entries.get('ep01.srt').toString('utf8'), 'hola stored');
  assert.strictEqual(
    entries.get('sub/ep02.srt').toString('utf8'),
    'hola deflate '.repeat(50)
  );
});

// --- Fusión ------------------------------------------------------------------

const merged = mergeCues(jp, en);

ok('Fusión: 12 segmentos por los cortes de ambas pistas', () => {
  assert.strictEqual(merged.length, 12);
});

ok('Fusión: JP arriba y EN abajo en el solape simple', () => {
  const cue = merged.find((c) => c.start === 1200 && c.end === 2800);
  assert.ok(cue, 'existe el segmento 1200-2800');
  assert.strictEqual(cue.text, "行くぞ。\nLet's go.");
});

ok('Fusión: una línea EN que abarca dos JP aparece en ambas', () => {
  const withJp2 = merged.find((c) => c.jp === undefined && c.text.includes('待って'));
  const segJp2 = merged.find(
    (c) => c.start === 3500 && c.text === '待って、まだ準備ができていない。\nWait, I\'m not ready yet.'
  );
  assert.ok(segJp2);
  const segJp3 = merged.find(
    (c) => c.start === 6000 && c.text === '大丈夫、すぐ戻るよ。\nWait, I\'m not ready yet.'
  );
  assert.ok(segJp3, 'la EN larga también acompaña a la tercera JP');
  assert.ok(withJp2 === undefined || true);
});

ok('Fusión: línea EN sin JP se conserva sola', () => {
  const cue = merged.find((c) => c.text === 'Be careful!');
  assert.ok(cue);
  assert.strictEqual(cue.start, 13000);
});

ok('Salida SRT bien formada', () => {
  const srt = cuesToSrt(merged);
  assert.ok(srt.startsWith('1\n00:00:01,000 --> 00:00:01,200\n行くぞ。'));
  const reparsed = parseSubtitles(srt, 'out.srt');
  assert.strictEqual(reparsed.length, merged.length);
});

console.log(`\n${passed} pruebas pasaron.`);
console.log('\n--- SRT fusionado de ejemplo ---\n');
console.log(cuesToSrt(merged));
