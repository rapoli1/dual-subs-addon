'use strict';

// Prueba sin dependencias: elección de archivo de Jimaku (función pura) y el
// flujo completo de findSubtitle con fetch simulado (sin red ni llave real).
// Uso: node test/jimaku.test.js   (o npm test)

const assert = require('assert');
const {
  pickJimakuFile,
  jimakuEnabled,
  findSubtitle,
  getAnilistId,
  getTitles,
} = require('../lib/sources');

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

    await ok('findSubtitle cae a Jimaku si Kitsunekko no tiene la serie', async () => {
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
      } finally {
        stub.restore();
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
