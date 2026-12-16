'use strict';

// Pruebas de la generación local de tarjetas (lib/cards.js).
// Uso: node test/cards.test.js   (o npm test)

const assert = require('assert');
const {
  alignPairs,
  matchPatterns,
  selectCards,
  cardsToTsv,
  formatTime,
} = require('../lib/cards');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// Cues de juguete, una cada 40 s para respetar la distancia mínima entre
// tarjetas. Cada JP trae su EN encima en el mismo rango.
const JP_LINES = [
  '♪〜歌が流れる〜', // ruido: se filtra
  '行くぞ。', // demasiado corta: se filtra
  '雨が降ったら、試合は中止になるかもしれない。', // たら + かもしれない
  '窓を開けてあるから、部屋は涼しいよ。', // てある
  '部屋の電気がつけてある。', // てある (2ª)
  '明日までにレポートを書かなければならない。', // なければならない
  '彼は毎日泳ぐようになった。', // ようになる
  '急がないと、電車に乗り遅れてしまう。', // てしまう
  '友達に駅まで送ってもらった。', // てもらう
  'この本は読みやすいし、面白い。', // やすい
  '今日は天気がいいから、公園を散歩しましょう。', // sin patrón (relleno)
  '彼女は料理が上手で、みんなに人気がある。', // sin patrón (relleno)
  'もう予約してあるから大丈夫。', // てある (3ª: el tope por patrón la deja fuera)
];
const EN_LINES = [
  'Music plays.',
  "Let's go.",
  'If it rains, the game might be cancelled.',
  'I left the window open, so the room is cool.',
  'The room light is on.',
  'I have to write the report by tomorrow.',
  'He got into the habit of swimming every day.',
  "If I don't hurry, I'll miss the train.",
  'My friend gave me a ride to the station.',
  'This book is easy to read and fun.',
  "The weather is nice, let's walk in the park.",
  "She's a great cook and everyone likes her.",
  "I've already booked it, so it's fine.",
];

function cue(i, text) {
  const start = i * 40000 + 1000;
  return { start, end: start + 3000, text };
}
const jpCues = JP_LINES.map((t, i) => cue(i, t));
const enCues = EN_LINES.map((t, i) => cue(i, t));

ok('alignPairs empareja cada JP con su EN por solape', () => {
  const pairs = alignPairs(jpCues, enCues);
  assert.strictEqual(pairs.length, JP_LINES.length);
  assert.strictEqual(pairs[2].en, 'If it rains, the game might be cancelled.');
});

ok('matchPatterns detecta los patrones de la lista', () => {
  const names = matchPatterns('窓を開けてあるから').map((p) => p.slug);
  assert.ok(names.includes('te-aru'));
  const names2 = matchPatterns('書かなければならない').map((p) => p.slug);
  assert.ok(names2.includes('nakereba'));
});

const pairs = alignPairs(jpCues, enCues);
const cards = selectCards(pairs, 10);

ok('selectCards devuelve 10 tarjetas ordenadas por tiempo', () => {
  assert.strictEqual(cards.length, 10);
  const starts = cards.map((c) => c.start);
  assert.deepStrictEqual(starts, [...starts].sort((a, b) => a - b));
});

ok('selectCards filtra ruido y líneas cortas', () => {
  assert.ok(!cards.some((c) => c.jp.includes('♪')));
  assert.ok(!cards.some((c) => c.jp === '行くぞ。'));
});

ok('selectCards prioriza la gramática representativa', () => {
  const all = cards.map((c) => c.jp).join('|');
  assert.ok(all.includes('降ったら'));
  assert.ok(all.includes('書かなければならない'));
  assert.ok(all.includes('ようになった'));
  assert.ok(all.includes('送ってもらった'));
});

ok('selectCards aplica el tope de 2 por patrón', () => {
  const teAru = cards.filter((c) => c.slugs.includes('te-aru'));
  assert.strictEqual(teAru.length, 2);
  assert.ok(!cards.some((c) => c.jp === 'もう予約してあるから大丈夫。'));
});

ok('cardsToTsv trae la cabecera de Anki y una fila por tarjeta', () => {
  const tsv = cardsToTsv(cards);
  assert.ok(tsv.startsWith('#separator:tab'));
  assert.ok(tsv.includes('#columns:Japonés\tInglés\tTiempo\tGramática'));
  const rows = tsv.trim().split('\n').slice(4);
  assert.strictEqual(rows.length, cards.length);
  assert.ok(rows[0].split('\t').length === 5);
  assert.ok(rows.every((r) => r.split('\t')[4].includes('dual_subs')));
});

ok('formatTime formatea m:ss y h:mm:ss', () => {
  assert.strictEqual(formatTime(65000), '01:05');
  assert.strictEqual(formatTime(3723000), '1:02:03');
});

console.log(`\n${passed} pruebas pasaron.`);
console.log('\n--- TSV de ejemplo ---\n');
console.log(cardsToTsv(cards));
