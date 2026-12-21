'use strict';

// Pruebas de la generación local de tarjetas (lib/cards.js).
// Uso: node test/cards.test.js   (o npm test)

const assert = require('assert');
const {
  DUAL_SUBS_MODEL,
  DUAL_SUBS_VOCAB_MODEL,
  alignPairs,
  pairsFromDualSrt,
  matchPatterns,
  findPatternSpan,
  renderHighlightedRuby,
  selectCards,
  cardsToTsv,
  buildAnkiConnectNotes,
  formatTime,
} = require('../lib/cards');
const {
  splitKanjiReading,
  romajiToHiragana,
  extractCharacterGlossary,
  fixContextualReadings,
  tokenizeBatch,
} = require('../lib/furigana');
const { parseJishoEntry, selectVocabCards } = require('../lib/vocab');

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

ok('matchPatterns no confunde ものになる ni みたい con のに/たい', () => {
  assert.ok(!matchPatterns('長いものになるんだろうね').some((p) => p.slug === 'noni'));
  assert.ok(!matchPatterns('クソみたいな思い出しかない').some((p) => p.slug === 'tai'));
  assert.ok(matchPatterns('よかったのに').some((p) => p.slug === 'noni'));
  assert.ok(matchPatterns('放り込んでおいてくれた').some((p) => p.slug === 'te-oku'));
});

ok('matchPatterns evita falsos solapes en なければならない y てもらった, y cubre formas con で', () => {
  const slugsObl = matchPatterns('明日までにレポートを書かなければならない。').map((p) => p.slug);
  assert.deepStrictEqual(slugsObl, ['nakereba']);

  const slugsFav = matchPatterns('友達に駅まで送ってもらった。').map((p) => p.slug);
  assert.deepStrictEqual(slugsFav, ['te-morau']);

  assert.ok(matchPatterns('この本を読んでしまった。').some((p) => p.slug === 'te-shimau'));
  assert.ok(matchPatterns('先生が本を読んでくれた。').some((p) => p.slug === 'te-morau'));
  assert.ok(matchPatterns('君にも読んでほしい。').some((p) => p.slug === 'te-hoshii'));
  assert.ok(matchPatterns('手紙を読んでから返事を書く。').some((p) => p.slug === 'te-kara'));
  assert.ok(matchPatterns('ここで飲んではいけない。').some((p) => p.slug === 'tewa-ikenai'));
  assert.ok(matchPatterns('何度読んでも分からない。').some((p) => p.slug === 'temo'));
  assert.ok(matchPatterns('君ならきっとできる。').some((p) => p.slug === 'nara'));
});

ok('alignPairs quita la etiqueta de hablante del JP', () => {
  const jp = [{ start: 0, end: 3000, text: '（フリーレン）街なかだと見えにくいね' }];
  const en = [{ start: 0, end: 3000, text: 'Hard to see in town.' }];
  assert.strictEqual(alignPairs(jp, en)[0].jp, '街なかだと見えにくいね');
});

ok('selectCards reparte las tarjetas a lo largo del episodio', () => {
  // Gramática pesada concentrada al inicio y una línea con patrón por
  // tramo después: sin reparto, las 10 saldrían de los primeros minutos.
  const mk = (min, jp) => ({ start: min * 60000, end: min * 60000 + 3000, jp, en: 'x' });
  const many = [];
  for (let i = 0; i < 10; i++) many.push(mk(i, `窓を開けてあるから涼しい${i}よ。`));
  for (let i = 1; i <= 9; i++) many.push(mk(i * 3, `雨が降ったら試合${i}は中止になる。`));
  const spread = selectCards(many, 10);
  assert.ok(spread[spread.length - 1].start >= 20 * 60000);
});

ok('alignPairs corrige automáticamente un desfase constante de 2.5 s', () => {
  const jpShifted = Array.from({ length: 20 }, (_, i) => ({
    start: 10000 + i * 6000,
    end: 12000 + i * 6000,
    text: `窓を開けてあるから涼しい${i}よ。`,
  }));
  const enShifted = Array.from({ length: 20 }, (_, i) => ({
    start: 12500 + i * 6000,
    end: 14500 + i * 6000,
    text: `Translation ${i}`,
  }));
  const aligned = alignPairs(jpShifted, enShifted);
  assert.strictEqual(aligned.length, 20);
  assert.strictEqual(aligned[0].en, 'Translation 0');
  assert.strictEqual(aligned[19].en, 'Translation 19');
});

ok('cardsToTsv trae la cabecera de Anki (5 columnas), español y etiqueta de episodio', () => {
  const tsv = cardsToTsv(cards);
  assert.ok(tsv.startsWith('#separator:tab'));
  assert.ok(tsv.includes('#columns:Japonés\tInglés\tTiempo\tGramática\tEtiquetas'));
  const rows = tsv.trim().split('\n').slice(4);
  assert.strictEqual(rows.length, cards.length);
  assert.ok(rows[0].split('\t').length === 5);
  assert.ok(rows.every((r) => r.split('\t')[4].includes('dual_subs')));
  const tsvEs = cardsToTsv(cards, { lang: 'es', extraTags: ['Frieren: S01E01'] });
  assert.ok(tsvEs.includes('#columns:Japonés\tEspañol\tTiempo\tGramática\tEtiquetas'));
  const esRows = tsvEs.trim().split('\n').slice(4);
  assert.ok(esRows.every((r) => r.split('\t')[4].includes('frieren_s01e01')));
});

ok('buildAnkiConnectNotes arma notas Basic con metadatos HTML escapados y tags', () => {
  const notes = buildAnkiConnectNotes(cards.slice(0, 2), {
    deck: 'Anime JP',
    extraTags: ['Frieren S01E01'],
  });
  assert.strictEqual(notes.length, 2);
  assert.strictEqual(notes[0].deckName, 'Anime JP');
  assert.strictEqual(notes[0].modelName, 'Basic');
  assert.strictEqual(notes[0].options.allowDuplicate, false);
  assert.strictEqual(notes[0].fields.Front, cards[0].jp);
  assert.ok(notes[0].fields.Back.includes(cards[0].en));
  assert.ok(notes[0].fields.Back.includes('<small>'));
  assert.ok(notes[0].tags.includes('dual_subs'));
  assert.ok(notes[0].tags.includes('frieren_s01e01'));
});

ok('pairsFromDualSrt extrae pares JP+EN de un SRT dual ya fusionado', () => {
  const dualCues = [
    { start: 1000, end: 3000, text: "If it rains, it's cancelled.\n雨が降ったら中止になる。" },
    { start: 3000, end: 4000, text: 'Only English line' },
    { start: 5000, end: 7000, text: '窓を開けてあるよ。\nI left the window open.' },
  ];
  const extracted = pairsFromDualSrt(dualCues);
  assert.strictEqual(extracted.length, 2);
  assert.strictEqual(extracted[0].jp, '雨が降ったら中止になる。');
  assert.strictEqual(extracted[0].en, "If it rains, it's cancelled.");
  assert.strictEqual(extracted[1].jp, '窓を開けてあるよ。');
  assert.strictEqual(extracted[1].en, 'I left the window open.');
});

ok('formatTime formatea m:ss y h:mm:ss', () => {
  assert.strictEqual(formatTime(65000), '01:05');
  assert.strictEqual(formatTime(3723000), '1:02:03');
});

ok('splitKanjiReading recorta okurigana inicial, final e interno sin desalinear', () => {
  assert.deepStrictEqual(splitKanjiReading('減らさ', 'へらさ'), [
    { text: '減', reading: 'へ' },
    { text: 'らさ', reading: null },
  ]);
  assert.deepStrictEqual(splitKanjiReading('お願い', 'おねがい'), [
    { text: 'お', reading: null },
    { text: '願', reading: 'ねが' },
    { text: 'い', reading: null },
  ]);
  assert.deepStrictEqual(splitKanjiReading('取り出す', 'とりだす'), [
    { text: '取', reading: 'と' },
    { text: 'り', reading: null },
    { text: '出', reading: 'だ' },
    { text: 'す', reading: null },
  ]);
  assert.deepStrictEqual(splitKanjiReading('ひらがな', 'ひらがな'), [
    { text: 'ひらがな', reading: null },
  ]);
});

ok('renderHighlightedRuby combina <ruby> y <span class="target"> en conjugaciones completas', () => {
  const html1 = renderHighlightedRuby(
    'こんなの減らされちゃうよ',
    [
      { text: 'こんなの', reading: null },
      { text: '減', reading: 'へ' },
      { text: 'らされちゃうよ', reading: null },
    ],
    'te-shimau'
  );
  assert.strictEqual(
    html1,
    'こんなの<ruby>減<rt>へ</rt></ruby>らされ<span class="target">ちゃう</span>よ'
  );

  // Patrón con kanji incluido (ようと思う) y cruce de borde en token kana
  const html2 = renderHighlightedRuby(
    '日本へ行こうと思う。',
    [
      { text: '日本', reading: 'にほん' },
      { text: 'へ', reading: null },
      { text: '行', reading: 'い' },
      { text: 'こう', reading: null },
      { text: 'と', reading: null },
      { text: '思', reading: 'おも' },
      { text: 'う。', reading: null },
    ],
    'you-to-omou'
  );
  assert.strictEqual(
    html2,
    '<ruby>日本<rt>にほん</rt></ruby>へ<ruby>行<rt>い</rt></ruby>こ<span class="target">うと<ruby>思<rt>おも</rt></ruby>う</span>。'
  );

  // Grupo de captura en のに resalta solo のに
  const span = findPatternSpan('せっかく来たのに。', 'noni');
  assert.strictEqual('せっかく来たのに。'.slice(span.start, span.end), 'のに');
});

ok('buildAnkiConnectNotes arma notas Dual Subs JP con resaltado, furigana y nota gramatical', () => {
  const sample = {
    ...cards.find((c) => c.slugs.includes('nakereba')),
    tokens: [
      { text: '明日', reading: 'あした' },
      { text: 'までにレポートを', reading: null },
      { text: '書', reading: 'か' },
      { text: 'かなければならない。', reading: null },
    ],
  };
  const notes = buildAnkiConnectNotes([sample], {
    deck: 'Dual Subs::Test',
    model: DUAL_SUBS_MODEL.modelName,
    extraTags: ['ep01'],
  });
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].modelName, 'Dual Subs JP');
  assert.ok(notes[0].fields.Sentence.includes('<ruby>明日<rt>あした</rt></ruby>'));
  assert.ok(notes[0].fields.Sentence.includes('<span class="target">なければならない</span>'));
  assert.strictEqual(notes[0].fields.Grammar, '〜なければならない (obligación)');
  assert.ok(notes[0].fields.GrammarNote.includes('Obligación'));
  assert.strictEqual(notes[0].fields.Translation, sample.en);
  assert.ok(notes[0].fields.Time.length >= 4);
});

ok('romajiToHiragana y extractCharacterGlossary infieren lecturas de personajes de AniList', () => {
  assert.strictEqual(romajiToHiragana('Mizunoe'), 'みずのえ');
  assert.strictEqual(romajiToHiragana('Kotobuki'), 'ことぶき');
  assert.strictEqual(romajiToHiragana('Honma'), 'ほんま');
  assert.strictEqual(romajiToHiragana('Chloe'), null);

  const glossary = extractCharacterGlossary([
    { name: { native: '水之江梅', last: 'Mizunoe', first: 'Ume' } },
    { name: { native: '水之江松', last: 'Mizunoe', first: 'Shou' } },
    { name: { native: '古都吹寿子', last: 'Kotobuki', first: 'Hisako' } },
    { name: { native: '古都吹太賀', last: 'Kotobuki', first: 'Taiga' } },
    { name: { native: '陸奥こまろ', last: 'Michinoku', first: 'Komaro' } },
  ]);
  assert.strictEqual(glossary['水之江'], 'みずのえ');
  assert.strictEqual(glossary['古都吹'], 'ことぶき');
  assert.strictEqual(glossary['陸奥'], 'みちのく');
});

ok('fixContextualReadings distingue なに y なん, y tokenizeBatch aplica glosario de nombres', () => {
  const naniO = fixContextualReadings([
    { text: '何', reading: 'なん' },
    { text: 'を', reading: null },
  ]);
  assert.strictEqual(naniO[0].reading, 'なに');

  const nanNin = fixContextualReadings([
    { text: '何', reading: 'なん' },
    { text: '人', reading: 'にん' },
  ]);
  assert.strictEqual(nanNin[0].reading, 'なん');

  const nanDa = fixContextualReadings([
    { text: '何', reading: 'なん' },
    { text: 'だ', reading: null },
  ]);
  assert.strictEqual(nanDa[0].reading, 'なん');

  const [toks] = tokenizeBatch(['大変そうだな 水之江君'], {
    glossary: { 水之江: 'みずのえ' },
  });
  const mizu = toks.find((t) => t.text === '水之江');
  const kun = toks.find((t) => t.text === '君');
  assert.ok(mizu && mizu.reading === 'みずのえ');
  assert.ok(kun && kun.reading === 'くん');

  const juu = fixContextualReadings([
    { text: '今週', reading: 'こんしゅう' },
    { text: '中', reading: 'ちゅう' },
    { text: 'に', reading: null },
  ]);
  assert.strictEqual(juu[1].reading, 'じゅう');
});

ok('selectCards descarta sub-cláusulas partidas que cruzan traducciones JP↔EN', () => {
  const broken = [
    { start: 10000, end: 13000, jp: '火災報知器 作動させて', en: 'smoking in the bathroom.' },
    { start: 50000, end: 53000, jp: 'トイレでタバコ吸って', en: 'She set off the fire alarm,' },
    { start: 90000, end: 93000, jp: '何かの始まりを予感させる 胸の高鳴りは', en: 'My heart is racing.' },
    { start: 130000, end: 133000, jp: '古都吹は 水之江がもらうことになった', en: 'It was decided Mizunoe gets Kotobuki.' },
  ];
  const res = selectCards(broken, 10);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].jp, '古都吹は 水之江がもらうことになった');
});

ok('pairsFromDualSrt une dos líneas JP seguidas cuando el EN las agrupa en un solo cue', () => {
  const shared = [
    {
      start: 348348,
      end: 350183,
      text: "Well, well, paisen! Since you've been caught, you've gotta pay up!\nさ～て パイセン",
    },
    {
      start: 350183,
      end: 352769,
      text: "Well, well, paisen! Since you've been caught, you've gotta pay up!\nやっちゃったからには 出すものあるよね？",
    },
  ];
  const merged = pairsFromDualSrt(shared);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].jp, 'さ～て パイセン やっちゃったからには 出すものあるよね？');
  assert.ok(!matchPatterns('隠すなって もっと 見せて').some((p) => p.slug === 'temo'));
});

ok('parseJishoEntry extrae lectura, JLPT y definición, y descarta nombres propios', () => {
  const entry = parseJishoEntry('信頼', [
    {
      slug: '信頼',
      is_common: true,
      jlpt: ['jlpt-n3'],
      japanese: [{ word: '信頼', reading: 'しんらい' }],
      senses: [
        {
          english_definitions: ['reliance', 'trust', 'faith', 'confidence'],
          parts_of_speech: ['Noun', 'Suru verb - included'],
        },
      ],
    },
  ]);
  assert.strictEqual(entry.word, '信頼');
  assert.strictEqual(entry.reading, 'しんらい');
  assert.strictEqual(entry.jlpt, 'JLPT N3');
  assert.ok(entry.meaning.includes('trust'));

  const placeOnly = parseJishoEntry('東京', [
    {
      slug: '東京',
      is_common: false,
      jlpt: [],
      japanese: [{ word: '東京', reading: 'とうきょう' }],
      senses: [{ english_definitions: ['Tokyo'], parts_of_speech: ['Place'] }],
    },
  ]);
  assert.strictEqual(placeOnly, null);
});

(async () => {
  const mockDict = {
    信頼: {
      word: '信頼',
      reading: 'しんらい',
      jlptNum: 3,
      jlpt: 'JLPT N3',
      jlptSlug: 'jlpt_n3',
      isCommon: true,
      pos: 'Noun · Suru verb',
      meaning: 'reliance, trust, faith',
    },
    得意: {
      word: '得意',
      reading: 'とくい',
      jlptNum: 4,
      jlpt: 'JLPT N4',
      jlptSlug: 'jlpt_n4',
      isCommon: true,
      pos: 'Na-adj',
      meaning: "one's strong point, pride",
    },
    学生: {
      word: '学生',
      reading: 'がくせい',
      jlptNum: 5,
      jlpt: 'JLPT N5',
      jlptSlug: 'jlpt_n5',
      isCommon: true,
      pos: 'Noun',
      meaning: 'student',
    },
  };
  const vocabPairs = [
    { start: 10000, end: 13000, jp: 'だから… 信頼してやってくれ', en: 'So... trust them.' },
    { start: 50000, end: 53000, jp: '国語が得意らしいからな 水之江君', en: 'You are good at Japanese, Mizunoe.' },
    { start: 90000, end: 93000, jp: 'あの学生はとても元気だよ', en: 'That student is very energetic.' },
  ];
  const vCards = await selectVocabCards(vocabPairs, 5, {
    glossary: { 水之江: 'みずのえ' },
    lookup: async (w) => mockDict[w] || null,
  });
  assert.strictEqual(vCards.length, 2);
  assert.ok(vCards.some((c) => c.word === '信頼'));
  assert.ok(vCards.some((c) => c.word === '得意'));
  assert.ok(!vCards.some((c) => c.word === '学生')); // N5 descartado

  const notes = buildAnkiConnectNotes(vCards, {
    deck: 'Dual Subs::Test::Vocabulario',
    model: DUAL_SUBS_VOCAB_MODEL.modelName,
    extraTags: ['ep01'],
  });
  assert.strictEqual(notes[0].modelName, 'Dual Subs Vocab');
  assert.ok(notes[0].fields.Sentence.includes('<span class="target"><ruby>信頼<rt>しんらい</rt></ruby></span>'));
  assert.strictEqual(notes[0].fields.Word, '信頼');
  assert.strictEqual(notes[0].fields.Reading, 'しんらい');
  assert.ok(notes[0].tags.includes('vocab'));
  assert.ok(notes[0].tags.includes('jlpt_n3'));
  passed++;
  console.log('ok - selectVocabCards y Dual Subs Vocab resaltan la palabra objetivo, filtran N5 y nombres');
  console.log(`\n${passed} pruebas pasaron.`);
  console.log('\n--- TSV de ejemplo ---\n');
  console.log(cardsToTsv(cards));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
