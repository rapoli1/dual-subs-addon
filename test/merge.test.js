'use strict';

// Prueba sin dependencias: parsers (SRT/ASS), lector ZIP y fusión por solape.
// Uso: node test/merge.test.js   (o npm test)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const {
  parseSubtitles,
  decodeSubtitleBuffer,
  parseTimestamp,
  unzipEntries,
  estimateOffsetMs,
  alignSecondaryCues,
  mergeCues,
  cuesToSrt,
} = require('../lib/subs');
const {
  episodeScore,
  pickBestFile,
  selectKitsunekkoPick,
  kkBuildFileEntry,
  kkRankFolders,
} = require('../lib/sources');
const handler = require('../lib/handler');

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

ok('ASS parsea Dialogue tras [V4+ Styles] y convierte \\N y \\n', () => {
  const ass = [
    '[Script Info]',
    'Title: test',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,行くぞ。\\N分かった。',
    'Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\pos(10,10)}次。\\nはい。',
  ].join('\n');
  const cues = parseSubtitles(ass, 'x.ass');
  assert.strictEqual(cues.length, 2);
  assert.strictEqual(cues[0].start, 1000);
  assert.strictEqual(cues[0].end, 3500);
  assert.strictEqual(cues[0].text, '行くぞ。\n分かった。');
  assert.strictEqual(cues[1].text, '次。\nはい。');
});

ok('WebVTT MM:SS.mmm y décimas de segundo se parsean bien', () => {
  assert.strictEqual(parseTimestamp('01:23.456'), 83456);
  assert.strictEqual(parseTimestamp('00:00:01,5'), 1500);
  const vtt = 'WEBVTT\n\n00:01.500 --> 00:03.000\nHola VTT\n';
  const cues = parseSubtitles(vtt, 'x.vtt');
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].start, 1500);
  assert.strictEqual(cues[0].end, 3000);
});

ok('decodeSubtitleBuffer decodifica UTF-16LE con BOM', () => {
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from('行くぞ。', 'utf16le');
  const text = decodeSubtitleBuffer(Buffer.concat([bom, body]));
  assert.strictEqual(text.replace(/^\uFEFF/, ''), '行くぞ。');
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

// --- Fusión y anti-parpadeo --------------------------------------------------

const merged = mergeCues(jp, en);
const mergedRaw = mergeCues(jp, en, { minSliverMs: 0 });

ok('Fusión: sin suavizado produce 12 segmentos exactos', () => {
  assert.strictEqual(mergedRaw.length, 12);
});

ok('Fusión: anti-parpadeo absorbe micro-segmentos y deja 7 bloques limpios', () => {
  assert.strictEqual(merged.length, 7);
  assert.strictEqual(merged[0].start, 1000);
  assert.strictEqual(merged[0].end, 3000);
  assert.strictEqual(merged[0].text, "Let's go.\n行くぞ。");
});

ok('Fusión: una línea EN que abarca dos JP aparece en ambas', () => {
  const segJp2 = merged.find(
    (c) => c.start === 3400 && c.text === "Wait, I'm not ready yet.\n待って、まだ準備ができていない。"
  );
  assert.ok(segJp2);
  const segJp3 = merged.find(
    (c) => c.start === 6000 && c.text === "Wait, I'm not ready yet.\n大丈夫、すぐ戻るよ。"
  );
  assert.ok(segJp3, 'la EN larga también acompaña a la tercera JP');
});

ok('Fusión: conserva cues simultáneos de la misma pista, aplana a 1 línea por idioma y deduplica capas', () => {
  const p = [
    { start: 0, end: 5000, text: '看板' },
    { start: 1000, end: 3000, text: 'おはよう' },
    { start: 1000, end: 3000, text: 'おはよう' },
  ];
  const s = [{ start: 1000, end: 3000, text: 'Good morning' }];
  const out = mergeCues(p, s);
  const mid = out.find((c) => c.start === 1000 && c.end === 3000);
  assert.ok(mid);
  assert.strictEqual(mid.text, 'Good morning\n看板 おはよう');
});

ok('Fusión: aplana saltos internos a 2 líneas anchas y quita etiquetas de hablante JP', () => {
  const p = [
    { start: 0, end: 3000, text: '(真幸) そ… そうよね\n私 もう30だしね' },
    { start: 4000, end: 6000, text: '（フリーレン）\n王都が見えてきたね' },
    { start: 7000, end: 9000, text: '\u200E（有栖）\nうん\n（こまろ）\nえっ' },
    { start: 10000, end: 12000, text: '（本当に？）' },
    { start: 13000, end: 15000, text: '（育子(いくこ)）うさぎ！　遅刻するわよ！' },
  ];
  const s = [
    { start: 0, end: 3000, text: '(Sniff)\nRight,' },
    { start: 4000, end: 6000, text: 'The capital is in sight.' },
    { start: 7000, end: 9000, text: 'Yeah / Huh?' },
    { start: 10000, end: 12000, text: 'Really?' },
    { start: 13000, end: 15000, text: 'Usagi, you will be late!' },
  ];
  const out = mergeCues(p, s);
  assert.strictEqual(out[0].text, '(Sniff) Right,\nそ… そうよね 私 もう30だしね');
  assert.strictEqual(out[1].text, 'The capital is in sight.\n王都が見えてきたね');
  assert.strictEqual(out[2].text, 'Yeah / Huh?\nうん えっ');
  assert.strictEqual(out[3].text, 'Really?\n（本当に？）');
  assert.strictEqual(out[4].text, 'Usagi, you will be late!\nうさぎ！　遅刻するわよ！');

  const italic = mergeCues([p[1]], [s[1]], { secondaryStyle: 'italic' });
  assert.strictEqual(italic[0].text, '<i>The capital is in sight.</i>\n王都が見えてきたね');
  const colored = mergeCues([p[1]], [s[1]], { secondaryStyle: 'color' });
  assert.strictEqual(
    colored[0].text,
    '<font color="#D0D0D0"><i>The capital is in sight.</i></font>\n王都が見えてきたね'
  );
});

ok('Fusión: línea EN sin JP se conserva sola', () => {
  const cue = merged.find((c) => c.text === 'Be careful!');
  assert.ok(cue);
  assert.strictEqual(cue.start, 13000);
});

ok('Salida SRT bien formada', () => {
  const srt = cuesToSrt(merged);
  assert.ok(srt.startsWith("1\n00:00:01,000 --> 00:00:03,000\nLet's go.\n行くぞ。"));
  const reparsed = parseSubtitles(srt, 'out.srt');
  assert.strictEqual(reparsed.length, merged.length);
});

// --- Auto-offset -------------------------------------------------------------

ok('estimateOffsetMs detecta desfases de -2.4 s y +43.2 s y no toca pistas sincronizadas', () => {
  const mkCues = (shift, jitter = 0) =>
    Array.from({ length: 25 }, (_, i) => {
      const start = 60000 + i * 5500 + shift + ((i % 3) - 1) * jitter;
      return { start, end: start + 2200, text: `line ${i}` };
    });
  const baseJp = mkCues(0);
  const shiftedEn = mkCues(2400, 80); // EN va 2.4 s tarde -> requiere -2400 ms
  const off = estimateOffsetMs(baseJp, shiftedEn);
  assert.ok(Math.abs(off - -2400) <= 100, `offset detectado: ${off}`);

  // Desfase largo típico de anime clásico con intro/logo distinto (p. ej. Sailor Moon: +43.2 s).
  const earlyEn = mkCues(-43200, 80);
  const bigOff = estimateOffsetMs(baseJp, earlyEn);
  assert.ok(Math.abs(bigOff - 43200) <= 100, `offset largo detectado: ${bigOff}`);

  const syncedEn = mkCues(0, 120);
  assert.strictEqual(estimateOffsetMs(baseJp, syncedEn), 0);

  const aligned = alignSecondaryCues(baseJp, shiftedEn);
  assert.ok(Math.abs(aligned.cues[0].start - baseJp[0].start) <= 150);
});

// --- Kitsunekko: matching de episodios, packs ZIP y URLs HTML ----------------

ok('episodeScore detecta - 05, [05], 第05話, 3 dígitos y packs ZIP con temporada explícita', () => {
  assert.ok(episodeScore('[SubsPlease] Frieren - 05 [1080p].ass', 1, 5) >= 78);
  assert.ok(episodeScore('Frieren [05] WebRip.srt', 1, 5) >= 78);
  assert.ok(episodeScore('葬送のフリーレン 第05話.srt', 1, 5) >= 85);
  assert.ok(episodeScore('Sailor_Moon_001.srt', 1, 1) >= 78);
  assert.ok(episodeScore('Sailor_Moon_047.srt', null, 47) >= 78);
  assert.strictEqual(episodeScore('.timedS1E01.srt', 2, 1), -1);
  assert.strictEqual(episodeScore('Frieren (01-28).zip', 1, 5), 40);
  assert.strictEqual(episodeScore('Frieren - 02.zip', 1, 5), -1);
  assert.strictEqual(
    episodeScore('Bishoujo Senshi Sailor Moon Crystal S2 (01-13) (Webrip).zip', 2, 1),
    90
  );
  assert.strictEqual(
    episodeScore('Bishoujo Senshi Sailor Moon Crystal S1 (01-13) (Webrip).zip', 2, 1),
    -1
  );
  const picked = pickBestFile(
    [
      { name: 'Frieren - 02.zip' },
      { name: 'Frieren (01-28).zip' },
    ],
    1,
    5
  );
  assert.strictEqual(picked.name, 'Frieren (01-28).zip');
});

ok('selectKitsunekkoPick usa episodio absoluto en carpeta plana, respeta S2 explícito y carpetas por temporada', () => {
  // Sailor Moon 1992 (carpeta plana 001..200): S2E1 -> 047
  const smFiles = [{ name: 'Sailor_Moon_001.srt' }, { name: 'Sailor_Moon_047.srt' }];
  const smPick = selectKitsunekkoPick(smFiles, 'Sailor_Moon', 2, 1, 47);
  assert.strictEqual(smPick.pick.name, 'Sailor_Moon_047.srt');
  assert.strictEqual(smPick.pickEpisode, 47);

  // Sailor Moon 1992 (solo zip 1-200): S2E1 -> zip con pickEpisode=47
  const smZip = [{ name: 'Sailor Moon 1-200.zip' }];
  const smZipPick = selectKitsunekkoPick(smZip, 'Sailor_Moon', 2, 1, 47);
  assert.strictEqual(smZipPick.pick.name, 'Sailor Moon 1-200.zip');
  assert.strictEqual(smZipPick.pickEpisode, 47);

  // Crystal (carpeta plana con packs S1/S2/S3 + sueltos 01..26): S2E1 -> S2 (01-13).zip
  const crystalFiles = [
    { name: 'Bishoujo Senshi Sailor Moon Crystal S1 (01-13) (Webrip).zip' },
    { name: 'Bishoujo Senshi Sailor Moon Crystal S2 (01-13) (Webrip).zip' },
    { name: '[Kamigami] Sailor Moon Crystal - 01.ass' },
    { name: '[Kamigami] Sailor Moon Crystal - 27.ass' },
  ];
  const crPick = selectKitsunekkoPick(
    crystalFiles,
    'Bishoujo Senshi Sailor Moon Crystal',
    2,
    1,
    27
  );
  assert.strictEqual(crPick.pick.name, 'Bishoujo Senshi Sailor Moon Crystal S2 (01-13) (Webrip).zip');
  assert.strictEqual(crPick.pickEpisode, 1);

  // Carpeta ya etiquetada con temporada (Jujutsu Kaisen 2nd Season): mantiene numeración relativa
  const jjkFiles = [{ name: 'JJK - 01.srt' }, { name: 'JJK - 25.srt' }];
  const jjkPick = selectKitsunekkoPick(jjkFiles, 'Jujutsu Kaisen 2nd Season', 2, 1, 25);
  assert.strictEqual(jjkPick.pick.name, 'JJK - 01.srt');
  assert.strictEqual(jjkPick.pickEpisode, 1);
});

ok('kkBuildFileEntry decodifica entidades HTML y evita doble-encoding', () => {
  const e = kkBuildFileEntry('subtitles/japanese/Spice%20%26amp%3B%20Wolf/Ep%2001.srt');
  assert.strictEqual(e.name, 'Ep 01.srt');
  assert.ok(!e.url.includes('%2520'));
  const e2 = kkBuildFileEntry('subtitles/japanese/Spice &amp; Wolf/Ep #01.srt');
  assert.strictEqual(e2.name, 'Ep #01.srt');
  assert.ok(e2.url.includes('%2301.srt'));
  assert.ok(e2.url.includes('Spice%20%26%20Wolf'));
});

ok('kkRankFolders prioriza la carpeta de la temporada pedida, conserva S2 y descarta spin-offs por tokens', () => {
  const folders = ['Sousou no Frieren', 'Sousou no Frieren 2nd Season', 'Other Anime'];
  const s2 = kkRankFolders(folders, ['Sousou no Frieren'], 2);
  assert.strictEqual(s2[0], 'Sousou no Frieren 2nd Season');
  assert.strictEqual(s2[1], 'Sousou no Frieren');
  const s1 = kkRankFolders(folders, ['Sousou no Frieren'], 1);
  assert.strictEqual(s1[0], 'Sousou no Frieren');

  const sm = kkRankFolders(
    ['Sailor_Moon', 'Bishoujo Senshi Sailor Moon Crystal', 'Sailor Moon S2'],
    ['Sailor Moon'],
    2
  );
  assert.strictEqual(sm[0], 'Sailor Moon S2');
  assert.ok(sm.includes('Sailor_Moon'));
  assert.ok(!sm.includes('Bishoujo Senshi Sailor Moon Crystal'));
});

// --- Handler: errores sin caché, idiomas diferenciados y rewrite de Vercel ---

function callHandler(url, headers = {}, method = 'GET') {
  return new Promise((resolve) => {
    const res = {
      status: 0,
      headers: {},
      body: '',
      writeHead(s, h) {
        this.status = s;
        this.headers = h;
      },
      end(b) {
        this.body = b ? (Buffer.isBuffer(b) ? b.toString('utf8') : String(b)) : '';
        resolve(this);
      },
    };
    handler({ method, url, headers }, res);
  });
}

(async () => {
  const bad = await callHandler('/subtitles/series/%E0%A4%A.json');
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.headers['Cache-Control'], 'no-store');
  passed++;
  console.log('ok - Handler devuelve 400 sin caché ante URL malformada');

  const notFound = await callHandler('/no-existe');
  assert.strictEqual(notFound.status, 404);
  assert.strictEqual(notFound.headers['Cache-Control'], 'no-store');
  passed++;
  console.log('ok - Handler devuelve 404 sin caché');

  const manifest = await callHandler('/api/index.js?path=/manifest.json');
  assert.strictEqual(manifest.status, 200);
  assert.ok(manifest.headers['Cache-Control'].includes('s-maxage=3600'));
  const manifestJson = JSON.parse(manifest.body);
  assert.strictEqual(manifestJson.id, 'community.dualsubs.jpen.casero');
  assert.strictEqual(manifestJson.version, '1.2.2');
  assert.ok(manifestJson.idPrefixes.includes('kitsu'));
  assert.ok(manifestJson.idPrefixes.includes('anilist'));
  assert.ok(manifestJson.idPrefixes.includes('mal'));
  assert.ok(manifestJson.idPrefixes.includes('tmdb'));
  assert.ok(manifestJson.types.includes('anime'));
  passed++;
  console.log('ok - Handler resuelve rewrite de Vercel, s-maxage y declara soporte kitsu/anilist/mal/tmdb');

  assert.deepStrictEqual(handler.parseStremioId('series', 'kitsu:49877:7'), {
    imdbId: null,
    kitsuId: '49877',
    anilistId: null,
    malId: null,
    tmdbId: null,
    season: null,
    episode: 7,
  });
  assert.deepStrictEqual(handler.parseStremioId('anime', 'kitsu:49877'), {
    imdbId: null,
    kitsuId: '49877',
    anilistId: null,
    malId: null,
    tmdbId: null,
    season: null,
    episode: null,
  });
  assert.deepStrictEqual(handler.parseStremioId('series', 'mal:61578:7'), {
    imdbId: null,
    kitsuId: null,
    anilistId: null,
    malId: '61578',
    tmdbId: null,
    season: null,
    episode: 7,
  });
  assert.deepStrictEqual(handler.parseStremioId('series', 'tmdb:283938:1:7'), {
    imdbId: null,
    kitsuId: null,
    anilistId: null,
    malId: null,
    tmdbId: '283938',
    season: 1,
    episode: 7,
  });
  const kitsuSub = await callHandler('/subtitles/anime/kitsu%3A49877%3A7.json', {
    host: 'localhost:7000',
  });
  assert.strictEqual(kitsuSub.status, 200);
  const kitsuBody = JSON.parse(kitsuSub.body).subtitles;
  assert.ok(kitsuBody[0].url.includes('/file/anime/kitsu%3A49877%3A7/'));
  assert.strictEqual(kitsuBody[0].label, 'Dual EN+JP');
  assert.strictEqual(kitsuBody[1].label, 'Dual ES+JP');
  passed++;
  console.log('ok - Handler acepta /subtitles/anime/kitsu:49877:7.json, parsea Kitsu/MAL/TMDB y envía label');

  const extraSlash = await callHandler(
    '/subtitles/series/tt22248376:1:1/videoHash=abc&filename=Season%201%2F100%bad.mkv.json',
    { host: 'localhost:7000' }
  );
  assert.strictEqual(extraSlash.status, 200);
  assert.ok(Number(extraSlash.headers['Content-Length']) > 0);
  const headManifest = await callHandler('/manifest.json', { host: 'localhost:7000' }, 'HEAD');
  assert.strictEqual(headManifest.status, 200);
  assert.strictEqual(headManifest.body, '');
  assert.ok(Number(headManifest.headers['Content-Length']) > 0);
  passed++;
  console.log('ok - Handler soporta barras/% raros en :extra y peticiones HEAD con Content-Length');

  const prevKey = process.env.OPENSUBTITLES_API_KEY;
  try {
    delete process.env.OPENSUBTITLES_API_KEY;
    const noKey = await callHandler('/subtitles/series/tt22248376:1:1.json', { host: 'localhost:7000' });
    const subsNoKey = JSON.parse(noKey.body).subtitles;
    assert.deepStrictEqual(
      subsNoKey.map((s) => s.lang),
      ['eng', 'spa']
    );
    passed++;
    console.log('ok - Handler ofrece pistas eng/spa incluso sin OPENSUBTITLES_API_KEY (vía OpenSubtitles v3)');
  } finally {
    if (prevKey === undefined) delete process.env.OPENSUBTITLES_API_KEY;
    else process.env.OPENSUBTITLES_API_KEY = prevKey;
  }

  console.log(`\n${passed} pruebas pasaron.`);
})();
