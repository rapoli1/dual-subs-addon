'use strict';

// Prueba sin dependencias: elección de archivo de Jimaku (función pura) y el
// flujo completo de findSubtitle con fetch simulado (sin red ni llave real).
// Uso: node test/jimaku.test.js   (o npm test)

const assert = require('assert');
const {
  pickJimakuFile,
  pickOsV3Sub,
  pickOsQueryMatch,
  buildFribbIndex,
  jimakuEnabled,
  findSubtitle,
  getAnilistId,
  getTitles,
  getSeasonOffset,
  getKitsuInfo,
  getAnilistInfo,
} = require('../lib/sources');
const handler = require('../lib/handler');

let passed = 0;
async function ok(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- pickJimakuFile ---------------------------------------------------------

const NETFLIX_SRT = {
  name: '生徒会にも穴はある!.S01E10.こまろとラーメン.WEBRip.Netflix.ja[cc].srt',
  url: 'https://jimaku.cc/files/netflix10.srt',
  size: 50000,
};
const ABEMA_SRT = {
  name: '生徒会にも穴はある！.S01E10.「こまろとラーメン」.WEBRip.ABEMA.ja[cc].srt',
  url: 'https://jimaku.cc/files/abema10.srt',
  size: 45000,
};
const FANSUB_ASS = {
  name: '[Studio GreenTea&LoliHouse] Seitokai ni mo Ana wa Aru - 10 [WebRip 1080p HEVC-10bit AAC ASSx2][JPN].ass',
  url: 'https://jimaku.cc/files/loli10.ass',
  size: 60000,
};
const FANSUB_SRT = {
  name: '[SomeGroup] Seitokai ni mo Ana wa Aru! - S01E10 [1080p].srt',
  url: 'https://jimaku.cc/files/group10.srt',
  size: 40000,
};
const MISTAKES_SRT = {
  name: '[Judas] Nama-Anaru - S01E10 (Has Mistakes).srt',
  url: 'https://jimaku.cc/files/judas10.srt',
  size: 40000,
};
const MISTAKES_ASS = {
  name: '[Judas] Nama-Anaru - S01E10 (Has Mistakes).ass',
  url: 'https://jimaku.cc/files/judas10.ass',
  size: 40000,
};
const WRONG_EP_SRT = {
  name: '生徒会にも穴はある!.S01E09.こまろと動物園.WEBRip.Netflix.ja[cc].srt',
  url: 'https://jimaku.cc/files/netflix09.srt',
  size: 50000,
};
const NOT_A_SUB = { name: 'notas.txt', url: 'https://jimaku.cc/files/notas.txt', size: 100 };

(async () => {
  await ok('pickJimakuFile prefiere el rip CC de Netflix en .srt', () => {
    const pick = pickJimakuFile(
      [FANSUB_ASS, MISTAKES_SRT, ABEMA_SRT, NETFLIX_SRT, WRONG_EP_SRT, NOT_A_SUB],
      1,
      10
    );
    assert.strictEqual(pick.url, NETFLIX_SRT.url);
  });

  await ok('pickJimakuFile prefiere .srt fansub limpio sobre .ass fansub', () => {
    const pick = pickJimakuFile([FANSUB_ASS, FANSUB_SRT], 1, 10);
    assert.strictEqual(pick.url, FANSUB_SRT.url);
  });

  await ok('pickJimakuFile evita "Has Mistakes" incluso si es Netflix ja[cc] .srt', () => {
    const mistakesNetflix = {
      name: 'Show.S01E10.WEBRip.Netflix.ja[cc] (Has Mistakes).srt',
      url: 'https://jimaku.cc/files/mistakes-nf.srt',
      size: 90000,
    };
    const pick = pickJimakuFile([MISTAKES_SRT, MISTAKES_ASS, mistakesNetflix, FANSUB_ASS], 1, 10);
    assert.strictEqual(pick.url, FANSUB_ASS.url);
    const pick2 = pickJimakuFile([MISTAKES_ASS, FANSUB_SRT], 1, 10);
    assert.strictEqual(pick2.url, FANSUB_SRT.url);
  });

  await ok('pickJimakuFile descarta S01 cuando pedimos temporada 2 y acepta 5.srt', () => {
    assert.strictEqual(pickJimakuFile([NETFLIX_SRT], 2, 10), null);
    const singleDigit = { name: '5.srt', url: 'https://jimaku.cc/files/5.srt', size: 12000 };
    const pick = pickJimakuFile([singleDigit], 1, 5);
    assert.strictEqual(pick && pick.url, singleDigit.url);
  });

  await ok('pickJimakuFile usa "Has Mistakes" si es lo único que hay', () => {
    const pick = pickJimakuFile([MISTAKES_ASS, MISTAKES_SRT], 1, 10);
    assert.strictEqual(pick.url, MISTAKES_SRT.url);
  });

  await ok('pickJimakuFile ignora otros episodios y archivos no subtítulo', () => {
    assert.strictEqual(pickJimakuFile([WRONG_EP_SRT, NOT_A_SUB], 1, 10), null);
    assert.strictEqual(pickJimakuFile([], 1, 10), null);
    assert.strictEqual(pickJimakuFile(null, 1, 10), null);
  });

  // --- findSubtitle con fetch simulado --------------------------------------

  const JP_SRT = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    'こまろとラーメン。',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,000',
    'いただきます！',
    '',
  ].join('\n');

  function fakeRes({ status = 200, json = null, text = null } = {}) {
    const bodyText = text !== null ? text : JSON.stringify(json);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => bodyText,
      json: async () => (json !== null ? json : JSON.parse(bodyText)),
      arrayBuffer: async () => new TextEncoder().encode(bodyText).buffer,
    };
  }

  const KK_ROOT_HTML =
    '<a href="/dirlist.php?dir=subtitles%2Fjapanese%2FZzz%20Unrelated%2F">Zzz Unrelated</a>';

  function installFetchStub({ jimakuStatus = 200 } = {}) {
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, headers: opts.headers || {} });
      if (u.startsWith('https://v3-cinemeta.strem.io/meta/series/')) {
        const name = u.includes('tt0000001')
          ? 'Some Other Show'
          : 'Even the Student Council Has Its Holes!';
        return fakeRes({ json: { meta: { name } } });
      }
      if (u === 'https://graphql.anilist.co') {
        const other = String(opts.body || '').includes('Some Other Show');
        return fakeRes({
          json: {
            data: {
              Media: {
                id: other ? 999999 : 191656,
                title: {
                  romaji: 'Seitokai ni mo Ana wa Aru!',
                  english: 'Even the Student Council Has Its Holes!',
                  native: '生徒会にも穴はある！',
                },
              },
            },
          },
        });
      }
      if (u.startsWith('https://kitsunekko.net/')) return fakeRes({ text: KK_ROOT_HTML });
      if (u.startsWith('https://jimaku.cc/api/')) {
        if (jimakuStatus !== 200) return fakeRes({ status: jimakuStatus, json: { error: 'x' } });
        if (u.includes('/entries/search')) {
          return fakeRes({
            json: [{ id: 12682, anilist_id: 191656, name: 'Seitokai ni mo Ana wa Aru!' }],
          });
        }
        if (u.includes('/entries/12682/files')) {
          return fakeRes({ json: [FANSUB_ASS, MISTAKES_SRT, NETFLIX_SRT] });
        }
        return fakeRes({ status: 404, json: { error: 'not found' } });
      }
      if (u === NETFLIX_SRT.url) return fakeRes({ text: JP_SRT });
      throw new Error(`URL no simulada: ${u}`);
    };
    return { calls, restore: () => { global.fetch = realFetch; } };
  }

  const prevJimaku = process.env.JIMAKU_API_KEY;
  const prevOs = process.env.OPENSUBTITLES_API_KEY;
  delete process.env.OPENSUBTITLES_API_KEY;
  try {
    await ok('sin JIMAKU_API_KEY, Jimaku queda deshabilitado y no se llama', async () => {
      delete process.env.JIMAKU_API_KEY;
      assert.strictEqual(jimakuEnabled(), false);
      const stub = installFetchStub();
      try {
        const found = await findSubtitle('ja', {
          type: 'series',
          imdbId: 'tt0000002',
          season: 1,
          episode: 10,
        });
        assert.strictEqual(found, null);
        assert.strictEqual(
          stub.calls.some((c) => c.url.startsWith('https://jimaku.cc/api/')),
          false
        );
      } finally {
        stub.restore();
      }
    });

    await ok('findSubtitle prioriza Jimaku sobre Kitsunekko cuando hay JIMAKU_API_KEY', async () => {
      process.env.JIMAKU_API_KEY = 'llave-de-prueba';
      const stub = installFetchStub();
      try {
        const found = await findSubtitle('ja', {
          type: 'series',
          imdbId: 'tt43650242',
          season: 1,
          episode: 10,
        });
        assert.ok(found, 'debió encontrar subtítulo');
        assert.strictEqual(found.source, 'jimaku');
        assert.strictEqual(found.cues.length, 2);
        const searchCall = stub.calls.find((c) => c.url.includes('/entries/search'));
        assert.ok(searchCall, 'debió buscar la entrada por anilist_id');
        assert.strictEqual(searchCall.headers.Authorization, 'llave-de-prueba');
        assert.strictEqual(
          stub.calls.some((c) => c.url.startsWith('https://kitsunekko.net/')),
          false,
          'no debió scrapear Kitsunekko si Jimaku ya resolvió'
        );
      } finally {
        stub.restore();
      }
    });

    await ok('Jimaku también soporta películas (type: movie)', async () => {
      process.env.JIMAKU_API_KEY = 'llave-de-prueba';
      const realFetch = global.fetch;
      const MOVIE_SRT = {
        name: 'Your.Name.WEBRip.Netflix.ja[cc].srt',
        url: 'https://jimaku.cc/files/yourname.srt',
        size: 80000,
      };
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/meta/movie/tt5311514.json')) {
          return fakeRes({ json: { meta: { name: 'Your Name.' } } });
        }
        if (u === 'https://graphql.anilist.co') {
          return fakeRes({
            json: { data: { Media: { id: 21519, title: { romaji: 'Kimi no Na wa.' } } } },
          });
        }
        if (u.includes('jimaku.cc/api/entries/search?anilist_id=21519')) {
          return fakeRes({ json: [{ id: 555, anilist_id: 21519, name: 'Kimi no Na wa.' }] });
        }
        if (u === 'https://jimaku.cc/api/entries/555/files') {
          return fakeRes({ json: [MOVIE_SRT] });
        }
        if (u === MOVIE_SRT.url) return fakeRes({ text: JP_SRT });
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        const found = await findSubtitle('ja', {
          type: 'movie',
          imdbId: 'tt5311514',
          season: null,
          episode: null,
        });
        assert.ok(found);
        assert.strictEqual(found.source, 'jimaku');
        assert.strictEqual(found.cues.length, 2);
      } finally {
        global.fetch = realFetch;
      }
    });

    await ok('un 401 de Jimaku degrada a null sin lanzar', async () => {
      const stub = installFetchStub({ jimakuStatus: 401 });
      try {
        const found = await findSubtitle('ja', {
          type: 'series',
          imdbId: 'tt0000001',
          season: 1,
          episode: 10,
        });
        assert.strictEqual(found, null);
        assert.ok(
          stub.calls.some((c) => c.url.includes('jimaku.cc/api/entries/search')),
          'debió intentar Jimaku antes de rendirse'
        );
      } finally {
        stub.restore();
      }
    });

    await ok('getAnilistId resuelve temporada 2 vía SEQUEL y no devuelve T1 si no existe T2', async () => {
      const realFetch = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/tt0000020.json')) {
          return fakeRes({ json: { meta: { name: 'Two Season Show' } } });
        }
        if (u.includes('/tt0000021.json')) {
          return fakeRes({ json: { meta: { name: 'One Season Only' } } });
        }
        if (u === 'https://graphql.anilist.co') {
          const body = String(opts.body || '');
          if (body.includes('Two Season Show')) {
            return fakeRes({
              json: {
                data: {
                  Media: {
                    id: 10001,
                    title: { romaji: 'Two Season Show' },
                    relations: {
                      edges: [
                        { relationType: 'SEQUEL', node: { id: 10002, type: 'ANIME', format: 'TV' } },
                      ],
                    },
                  },
                },
              },
            });
          }
          // One Season Only: AniList devuelve siempre el mismo id de T1 en fallback difuso.
          return fakeRes({
            json: {
              data: {
                Media: { id: 20001, title: { romaji: 'One Season Only' }, relations: { edges: [] } },
              },
            },
          });
        }
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        assert.strictEqual(await getAnilistId('series', 'tt0000020', 1), 10001);
        assert.strictEqual(await getAnilistId('series', 'tt0000020', 2), 10002);
        assert.strictEqual(await getAnilistId('series', 'tt0000021', 1), 20001);
        assert.strictEqual(await getAnilistId('series', 'tt0000021', 2), null);
      } finally {
        global.fetch = realFetch;
      }
    });

    await ok('getAnilistId reintenta AniList si falló temporalmente en getTitles', async () => {
      const realFetch = global.fetch;
      let anilistCalls = 0;
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/tt0000030.json')) {
          return fakeRes({ json: { meta: { name: 'Flaky AniList Show' } } });
        }
        if (u === 'https://graphql.anilist.co') {
          anilistCalls++;
          if (anilistCalls === 1) return fakeRes({ status: 503, text: 'busy' });
          return fakeRes({
            json: { data: { Media: { id: 30001, title: { romaji: 'Flaky AniList Show' } } } },
          });
        }
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        const titles = await getTitles('series', 'tt0000030');
        assert.deepStrictEqual(titles, ['Flaky AniList Show']);
        const id = await getAnilistId('series', 'tt0000030', 1);
        assert.strictEqual(id, 30001);
        assert.strictEqual(anilistCalls, 2);
      } finally {
        global.fetch = realFetch;
      }
    });

    await ok('pickOsQueryMatch filtra por título y episodio en búsquedas por query', () => {
      const items = [
        {
          attributes: {
            download_count: 500,
            feature_details: {
              parent_title: 'Unrelated Show',
              season_number: 1,
              episode_number: 7,
            },
            files: [{ file_id: 111 }],
          },
        },
        {
          attributes: {
            download_count: 50,
            feature_details: {
              parent_title: 'Even the Student Council Has Its Holes!',
              season_number: 1,
              episode_number: 8,
            },
            files: [{ file_id: 222 }],
          },
        },
        {
          attributes: {
            download_count: 40,
            feature_details: {
              parent_title: 'Even the Student Council Has Its Holes!',
              season_number: 1,
              episode_number: 7,
            },
            files: [{ file_id: 333 }],
          },
        },
      ];
      const fid = pickOsQueryMatch(
        items,
        ['Even the Student Council Has Its Holes!', 'Seitokai ni mo Ana wa Aru!'],
        null,
        7
      );
      assert.strictEqual(fid, 333);

      // No debe mezclar "Sailor Moon" con "Sailor Moon Crystal".
      const smOnly = pickOsQueryMatch(
        [
          {
            attributes: {
              download_count: 900,
              feature_details: {
                parent_title: 'Sailor Moon Crystal',
                season_number: 3,
                episode_number: 1,
              },
              files: [{ file_id: 999 }],
            },
          },
        ],
        ['Sailor Moon'],
        3,
        1
      );
      assert.strictEqual(smOnly, null);
    });

    await ok('Kitsu ID resuelve AniList -> Jimaku (JP) y OpenSubtitles por título (EN)', async () => {
      process.env.JIMAKU_API_KEY = 'llave-de-prueba';
      process.env.OPENSUBTITLES_API_KEY = 'os-key-prueba';
      const realFetch = global.fetch;
      const calls = [];
      const EN_SRT = '1\n00:00:01,000 --> 00:00:03,000\nKomaro and ramen.\n';
      const NETFLIX_EP7 = {
        name: '生徒会にも穴はある!.S01E07.WEBRip.Netflix.ja[cc].srt',
        url: 'https://jimaku.cc/files/netflix07.srt',
        size: 48000,
      };
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        calls.push(u);
        if (u.startsWith('https://kitsu.io/api/edge/anime/49877')) {
          return fakeRes({
            json: {
              data: {
                id: '49877',
                type: 'anime',
                attributes: {
                  canonicalTitle: 'Seitokai ni mo Ana wa Aru!',
                  titles: {
                    en: 'Even the Student Council Has Its Holes!',
                    en_jp: 'Seitokai ni mo Ana wa Aru!',
                    ja_jp: '生徒会にも穴はある！',
                  },
                },
              },
              included: [
                {
                  type: 'mappings',
                  attributes: { externalSite: 'anilist/anime', externalId: '191656' },
                },
              ],
            },
          });
        }
        if (u.startsWith('https://kitsunekko.net/')) return fakeRes({ text: KK_ROOT_HTML });
        if (u.includes('jimaku.cc/api/entries/search')) {
          return fakeRes({
            json: [{ id: 12682, anilist_id: 191656, name: 'Seitokai ni mo Ana wa Aru!' }],
          });
        }
        if (u.includes('jimaku.cc/api/entries/12682/files')) {
          return fakeRes({ json: [NETFLIX_EP7] });
        }
        if (u === NETFLIX_EP7.url) return fakeRes({ text: JP_SRT });
        if (u.startsWith('https://api.opensubtitles.com/api/v1/subtitles?')) {
          assert.ok(u.includes('query=Even+the+Student+Council'), `query esperada, llegó: ${u}`);
          assert.ok(u.includes('episode_number=7'));
          return fakeRes({
            json: {
              data: [
                {
                  attributes: {
                    download_count: 100,
                    feature_details: {
                      parent_title: 'Even the Student Council Has Its Holes!',
                      season_number: 1,
                      episode_number: 7,
                    },
                    files: [{ file_id: 777 }],
                  },
                },
              ],
            },
          });
        }
        if (u === 'https://api.opensubtitles.com/api/v1/download' && opts.method === 'POST') {
          return fakeRes({
            json: { link: 'https://dl.opensubtitles.test/ep7.srt', file_name: 'ep7.srt' },
          });
        }
        if (u === 'https://dl.opensubtitles.test/ep7.srt') return fakeRes({ text: EN_SRT });
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        const info = await getKitsuInfo('49877');
        assert.strictEqual(info.anilistId, 191656);
        const ctx = { type: 'anime', imdbId: null, kitsuId: '49877', season: null, episode: 7 };
        const [jp, en] = await Promise.all([findSubtitle('ja', ctx), findSubtitle('en', ctx)]);
        assert.strictEqual(jp && jp.source, 'jimaku');
        assert.strictEqual(jp.cues.length, 2);
        assert.strictEqual(en && en.source, 'opensubtitles');
        assert.strictEqual(en.cues[0].text, 'Komaro and ramen.');
        // Kitsu se cachea y solo se llama una vez.
        assert.strictEqual(calls.filter((c) => c.includes('kitsu.io')).length, 1);
      } finally {
        global.fetch = realFetch;
        delete process.env.OPENSUBTITLES_API_KEY;
      }
    });

    await ok('parseStremioId entiende IDs de AniList (episodio, temporada+episodio y película)', () => {
      assert.deepStrictEqual(handler.parseStremioId('series', 'anilist:191656:7'), {
        imdbId: null,
        kitsuId: null,
        anilistId: '191656',
        malId: null,
        tmdbId: null,
        season: null,
        episode: 7,
      });
      assert.deepStrictEqual(handler.parseStremioId('anime', 'anilist:191656:2:7'), {
        imdbId: null,
        kitsuId: null,
        anilistId: '191656',
        malId: null,
        tmdbId: null,
        season: 2,
        episode: 7,
      });
      assert.deepStrictEqual(handler.parseStremioId('movie', 'anilist:191656'), {
        imdbId: null,
        kitsuId: null,
        anilistId: '191656',
        malId: null,
        tmdbId: null,
        season: null,
        episode: null,
      });
      // Los formatos previos no cambian.
      assert.deepStrictEqual(handler.parseStremioId('series', 'kitsu:49877:7'), {
        imdbId: null,
        kitsuId: '49877',
        anilistId: null,
        malId: null,
        tmdbId: null,
        season: null,
        episode: 7,
      });
      assert.deepStrictEqual(handler.parseStremioId('series', 'tt43650242:1:7'), {
        imdbId: 'tt43650242',
        kitsuId: null,
        anilistId: null,
        malId: null,
        tmdbId: null,
        season: 1,
        episode: 7,
      });
    });

    await ok('AniList ID resuelve Jimaku directo (JP) y EN vía IMDb de Fribb', async () => {
      process.env.JIMAKU_API_KEY = 'llave-de-prueba';
      delete process.env.OPENSUBTITLES_API_KEY;
      const realFetch = global.fetch;
      const calls = [];
      const DIRECT_EP7 = {
        name: 'Anilist Direct Show.S01E07.WEBRip.Netflix.ja[cc].srt',
        url: 'https://jimaku.cc/files/direct07.srt',
        size: 48000,
      };
      const EN_SRT = '1\n00:00:01,000 --> 00:00:03,000\nKomaro and ramen.\n';
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        calls.push(u);
        if (u.startsWith('https://cdn.jsdelivr.net/gh/Fribb/anime-lists')) {
          return fakeRes({
            json: [
              {
                anilist_id: 177777,
                kitsu_id: 77777,
                imdb_id: ['tt7777777'],
                season: { tmdb: 1, tvdb: 1 },
              },
            ],
          });
        }
        if (u === 'https://v3-cinemeta.strem.io/meta/series/tt7777777.json') {
          return fakeRes({ json: { meta: { name: 'Anilist Direct Show' } } });
        }
        if (u === 'https://graphql.anilist.co') {
          return fakeRes({
            json: {
              data: {
                Media: {
                  id: 177777,
                  title: {
                    romaji: 'Anilist Direct Show',
                    english: 'Anilist Direct Show',
                    native: 'アニリスト',
                  },
                  synonyms: [],
                },
              },
            },
          });
        }
        if (u.startsWith('https://kitsunekko.net/')) return fakeRes({ text: KK_ROOT_HTML });
        if (u.includes('jimaku.cc/api/entries/search')) {
          return fakeRes({
            json: [{ id: 777, anilist_id: 177777, name: 'Anilist Direct Show' }],
          });
        }
        if (u.includes('jimaku.cc/api/entries/777/files')) {
          return fakeRes({ json: [DIRECT_EP7] });
        }
        if (u === DIRECT_EP7.url) return fakeRes({ text: JP_SRT });
        if (u.includes('opensubtitles-v3.strem.io/subtitles/series/tt7777777%3A1%3A7.json')) {
          return fakeRes({
            json: {
              subtitles: [
                {
                  lang: 'eng',
                  url: 'https://subs.test/anilist-en.srt',
                  subtitleFileName: 'AnilistDirectShow.S01E07.WEBRip.NF.en.srt',
                  SubEncoding: 'UTF-8',
                },
              ],
            },
          });
        }
        if (u === 'https://subs.test/anilist-en.srt') return fakeRes({ text: EN_SRT });
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        const info = await getAnilistInfo(177777, 'anime');
        assert.ok(info, 'getAnilistInfo debió resolver vía Fribb');
        assert.strictEqual(info.anilistId, 177777);
        assert.strictEqual(info.imdbId, 'tt7777777');
        assert.strictEqual(info.kitsuId, '77777');
        assert.strictEqual(info.season, 1);
        assert.ok(info.titles.includes('Anilist Direct Show'));

        const ctx = {
          type: 'series',
          imdbId: null,
          kitsuId: null,
          anilistId: '177777',
          season: 1,
          episode: 7,
        };
        const [jp, en] = await Promise.all([findSubtitle('ja', ctx), findSubtitle('en', ctx)]);
        assert.strictEqual(jp && jp.source, 'jimaku');
        assert.strictEqual(jp.cues.length, 2);
        assert.strictEqual(en && en.source, 'opensubtitles-v3');
        assert.strictEqual(en.cues[0].text, 'Komaro and ramen.');
        assert.ok(
          calls.some(
            (c) => c.includes('jimaku.cc/api/entries/search') && c.includes('anilist_id=177777')
          ),
          'Jimaku debió buscarse con el AniList ID del cliente'
        );
      } finally {
        global.fetch = realFetch;
      }
    });

    await ok('getSeasonOffset suma temporadas desde Cinemeta meta.videos y cae a AniList SEQUEL si falta', async () => {
      const realFetch = global.fetch;
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/tt0000040.json')) {
          const videos = [
            ...Array.from({ length: 46 }, (_, i) => ({ season: 1, episode: i + 1 })),
            ...Array.from({ length: 43 }, (_, i) => ({ season: 2, episode: i + 1 })),
            ...Array.from({ length: 38 }, (_, i) => ({ season: 3, episode: i + 1 })),
          ];
          return fakeRes({ json: { meta: { name: 'Mock Sailor Moon', videos } } });
        }
        if (u.includes('/tt0000041.json')) {
          // Cinemeta sin videos -> cae a cadena SEQUEL de AniList.
          return fakeRes({ json: { meta: { name: 'Chain Only Anime' } } });
        }
        if (u === 'https://graphql.anilist.co') {
          const body = JSON.parse(String(opts.body || '{}'));
          const vars = body.variables || {};
          if (vars.search === 'Mock Sailor Moon') {
            return fakeRes({ json: { data: { Media: { id: 40001, title: { romaji: 'Mock Sailor Moon' } } } } });
          }
          if (vars.search === 'Chain Only Anime') {
            return fakeRes({ json: { data: { Media: { id: 41001, title: { romaji: 'Chain Only Anime' } } } } });
          }
          if (vars.id === 41001) {
            return fakeRes({
              json: {
                data: {
                  Media: {
                    id: 41001,
                    episodes: 12,
                    relations: {
                      edges: [{ relationType: 'SEQUEL', node: { id: 41002, type: 'ANIME', format: 'TV', episodes: null } }],
                    },
                  },
                },
              },
            });
          }
          if (vars.id === 41002) {
            return fakeRes({
              json: {
                data: {
                  Media: { id: 41002, episodes: null, relations: { edges: [] } },
                },
              },
            });
          }
        }
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        assert.strictEqual(await getSeasonOffset('series', 'tt0000040', 1), 0);
        assert.strictEqual(await getSeasonOffset('series', 'tt0000040', 2), 46);
        assert.strictEqual(await getSeasonOffset('series', 'tt0000040', 3), 89);
        assert.strictEqual(await getSeasonOffset('series', 'tt0000041', 2), 12);
        // Si T2 tiene episodes: null en AniList, T3 aborta y devuelve 0 sin adivinar.
        assert.strictEqual(await getSeasonOffset('series', 'tt0000041', 3), 0);
      } finally {
        global.fetch = realFetch;
      }
    });

    await ok('buildFribbIndex mapea imdb_id, kitsu_id, anilist_id, mal_id y themoviedb_id', () => {
      const idx = buildFribbIndex([
        {
          anilist_id: 191656,
          kitsu_id: 49877,
          mal_id: 61578,
          themoviedb_id: { tv: 283938 },
          imdb_id: ['tt43650242'],
          season: { tmdb: 1, tvdb: 1 },
        },
        {
          anilist_id: 740,
          kitsu_id: 1002,
          imdb_id: 'tt0103369',
          season: { tmdb: 2 },
        },
      ]);
      assert.deepStrictEqual(idx.byKitsu.get('49877'), {
        anilistId: 191656,
        imdbId: 'tt43650242',
        season: 1,
      });
      assert.strictEqual(idx.byMal.get('61578').anilistId, 191656);
      assert.strictEqual(idx.byMal.get('61578').imdbId, 'tt43650242');
      assert.strictEqual(idx.byTmdb.get('283938')[0].anilistId, 191656);
      assert.strictEqual(idx.byTmdb.get('283938')[0].imdbId, 'tt43650242');
      assert.strictEqual(idx.byImdb.get('tt0103369')[0].anilistId, 740);
      assert.strictEqual(idx.byImdb.get('tt0103369')[0].season, 2);
    });

    await ok('pickOsV3Sub y findSubtitle obtienen EN vía opensubtitles-v3 sin API key', async () => {
      const picked = pickOsV3Sub(
        [
          {
            lang: 'eng',
            url: 'https://subs.test/hi.srt',
            subtitleFileName: 'Show.S01E01.HI.srt',
            SubEncoding: 'UTF-8',
          },
          {
            lang: 'eng',
            url: 'https://subs.test/nf.srt',
            subtitleFileName: 'Show.S01E01.WEBRip.NF.en.srt',
            SubEncoding: 'UTF-8',
          },
        ],
        'en'
      );
      assert.strictEqual(picked.url, 'https://subs.test/nf.srt');

      const realFetch = global.fetch;
      delete process.env.OPENSUBTITLES_API_KEY;
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('opensubtitles-v3.strem.io/subtitles/series/tt9999999%3A1%3A1.json')) {
          return fakeRes({
            json: {
              subtitles: [
                {
                  lang: 'eng',
                  url: 'https://subs.test/v3-en.srt',
                  subtitleFileName: 'Show.S01E01.WEBRip.NF.en.srt',
                  SubEncoding: 'UTF-8',
                },
              ],
            },
          });
        }
        if (u === 'https://subs.test/v3-en.srt') {
          return fakeRes({ text: '1\n00:00:01,000 --> 00:00:03,000\nHello from v3!\n' });
        }
        throw new Error(`URL no simulada: ${u}`);
      };
      try {
        const found = await findSubtitle('en', {
          type: 'series',
          imdbId: 'tt9999999',
          season: 1,
          episode: 1,
        });
        assert.ok(found);
        assert.strictEqual(found.source, 'opensubtitles-v3');
        assert.strictEqual(found.cues[0].text, 'Hello from v3!');
      } finally {
        global.fetch = realFetch;
      }
    });
  } finally {
    if (prevJimaku === undefined) delete process.env.JIMAKU_API_KEY;
    else process.env.JIMAKU_API_KEY = prevJimaku;
    if (prevOs === undefined) delete process.env.OPENSUBTITLES_API_KEY;
    else process.env.OPENSUBTITLES_API_KEY = prevOs;
  }

  console.log(`\n${passed} pruebas pasaron.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
