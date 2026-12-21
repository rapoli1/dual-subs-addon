# Dual Subs JP+EN — addon casero para Nuvio/Stremio

Addon que solo sirve el recurso `subtitles` (películas, series y anime, tanto por ID de IMDb `tt…` como de Kitsu `kitsu:…`). Cuando un título se reproduce, busca el subtítulo en japonés y el de inglés (o español), los alinea por solape de tiempos y devuelve un solo archivo SRT con el otro idioma arriba y el japonés abajo.

## Fuentes y las llaves

- **Japonés:** **Jimaku** (si hay `JIMAKU_API_KEY`; series, anime y películas) → **Kitsunekko** (sin llave) → **OpenSubtitles v3** (sin llave) → **OpenSubtitles API** (si hay `OPENSUBTITLES_API_KEY`).
- **Inglés / español:** **OpenSubtitles v3** (addon público de Stremio, gratis y sin cuota diaria de 20/día) → **OpenSubtitles API** como respaldo (incluye búsqueda por título cuando Kitsu no enlaza IMDb).

- **Jimaku ([jimaku.cc](https://jimaku.cc)):** repositorio de subtítulos japoneses indexado por `anilist_id` (con rips `ja[cc]` de Netflix JP / ABEMA muy bien sincronizados con WebRips). Necesita `JIMAKU_API_KEY` (gratis en [jimaku.cc/account](https://jimaku.cc/account)). Sin la variable, se salta en silencio.
  - Prefiere `.srt` sobre `.ass`, rips de streaming (`Netflix`/`ABEMA`/`ja[cc]`) sobre fansub, y evita archivos marcados `"Has Mistakes"` si hay alternativa limpia.
- **Kitsunekko (sin llave):** respaldo ideal para anime clásico o series que no estén en Jimaku.
- **Mapeos automáticos:** usa `Fribb/anime-lists` (sin llave, cargado en modo *lazy*) para enlazar IMDb ↔ AniList ↔ Kitsu, y opcionalmente `TMDB_API_KEY` si Cinemeta no tiene ficha para un IMDb ID.
- **Estilo visual de la traducción:** por defecto el segundo idioma (EN/ES) va en cursiva (`<i>…</i>`) para diferenciarlo del japonés. Puedes cambiarlo con `DUAL_SUBS_STYLE` (`italic`, `color` para gris suave + cursiva, o `plain` sin etiquetas).
- Las variables de entorno van **solo** en el hosting. Nunca en el código ni en el repo:

| Variable | Para qué | Obligatoria |
|---|---|---|
| `JIMAKU_API_KEY` | Japonés de anime (series y películas) vía Jimaku como fuente principal | Recomendada |
| `OPENSUBTITLES_API_KEY` | Respaldo de OpenSubtitles API y búsqueda por título para Kitsu | Opcional |
| `OPENSUBTITLES_USERNAME` + `OPENSUBTITLES_PASSWORD` | Login de OpenSubtitles API: cuota completa de 20 descargas/día | Opcional |
| `TMDB_API_KEY` | Respaldo automático de títulos si Cinemeta devuelve vacío | Opcional |
| `DUAL_SUBS_STYLE` | Estilo de la línea secundaria en `.srt`: `italic` (default), `color` o `plain` | Opcional |

Limitación de fondo: los subtítulos JP y EN se producen por separado, así que a veces no dicen exactamente lo mismo. Es el mismo límite que tiene Dual Subs.

## Correr local

```bash
node server.js          # puerto 7000 (o $PORT)
npm test                # pruebas de parsers y de la fusión con fixtures
```

Manifest local: `http://localhost:7000/manifest.json`

## Tarjetas de Anki (local)

`tools/make-cards.js` genera **~10 tarjetas por episodio** desde los subtítulos: empareja cada línea japonesa con su traducción por solape de tiempos y elige las de gramática más representativa para N4–N3 (〜てある, 〜なければならない, condicionales, pasiva, causativa, etc.), con tope de 2 por patrón y repartidas a lo largo del episodio. Salida: un TSV que Anki importa directo (Archivo → Importar), con la línea JP al frente, la traducción atrás, el minuto del episodio y el patrón gramatical como nota y etiqueta.

```bash
# Desde dos archivos de subtítulos que ya tengas:
node tools/make-cards.js --jp frieren-jp.srt --en frieren-en.srt

# O por id de IMDb o Kitsu, reutilizando las fuentes del addon:
node tools/make-cards.js --id tt22248376:1:1          # Frieren S1E1, JP+EN
node tools/make-cards.js --id kitsu:49877:7           # anime por Kitsu ID, JP+EN
node tools/make-cards.js --id tt0816692 --lang es     # película, JP+ES
node tools/make-cards.js --id tt22248376:1:1 --count 15
node tools/make-cards.js --id tt22248376:1:1 --tag frieren_s01e01

# O enviar directo a Anki vía AnkiConnect (crea el tipo de nota "Dual Subs JP" con furigana y resaltado):
node tools/make-cards.js --id tt22248376:1:1 --anki --deck "Dual Subs::Frieren"
node tools/make-cards.js --id kitsu:49877:1 --addon https://<tu-proyecto>.vercel.app --anki --deck "Dual Subs::Seitokai"

# Modo vocabulario (palabras clave N4–N3 vía Jisho/JMdict, resaltadas en su frase del episodio):
node tools/make-cards.js --mode vocab --id kitsu:49877:1 --addon https://<tu-proyecto>.vercel.app --anki --deck "Dual Subs::Seitokai::Vocabulario"
```

Por defecto añade automáticamente una etiqueta de episodio (derivada del título o del nombre de archivo) junto con `dual_subs` y los patrones gramaticales, y corrige desfases constantes entre las dos pistas antes de emparejar. Con `--anki` crea/actualiza el tipo de nota **`Dual Subs JP`** (gramática, resaltado naranja y furigana visible desde el frente) o **`Dual Subs Vocab`** (`--mode vocab`, resaltado azul con furigana solo en el reverso, forma diccionario, lectura JMdict, nivel JLPT y definición) — ambos con letra japonesa grande `36px` y furigana nativo en macOS (enriquecido con glosario de personajes de AniList) — e inserta las notas directo vía AnkiConnect (complemento `2055492159`, omitiendo duplicadas). Usa `--model Basic` si prefieres el modelo básico o `--no-furigana` para texto sin `<ruby>`. Son tarjetas de texto: el audio de la línea y la captura de escena no salen de los subtítulos (eso necesita el archivo de video).

## Desplegar en Vercel (Hobby)

1. Entra a [vercel.com](https://vercel.com) con tu cuenta y elige **Add New → Project**.
2. Importa el repo de GitHub `dual-subs-addon`. Vercel detecta solo la estructura: la función vive en `api/index.js` y `vercel.json` reescribe todo el tráfico hacia ella. No hay que configurar build ni dependencias (el proyecto no usa ninguna).
3. (Opcional, recomendado) En **Settings → Environment Variables** agrega `OPENSUBTITLES_API_KEY` con tu API key de OpenSubtitles (y opcionalmente `OPENSUBTITLES_USERNAME` + `OPENSUBTITLES_PASSWORD` para habilitar los 20/día vía `/login`). Sin ella el addon funciona, pero solo entrega japonés de anime. Si quieres japonés de series en emisión, agrega también `JIMAKU_API_KEY` con tu llave gratuita de jimaku.cc.
4. Deploy. La URL queda como `https://<tu-proyecto>.vercel.app`.

## Instalar en Nuvio

En Nuvio (o Stremio), ve a Addons → instalar por URL y pega:

```
https://<tu-proyecto>.vercel.app/manifest.json
```

Al reproducir un título aparecen dos opciones diferenciadas del addon: **English** (`dual-jp-en`, JP+EN) y **Spanish** (`dual-jp-es`, JP+ES), incluso sin configurar llaves externas (vía Kitsunekko + OpenSubtitles v3).

## Cómo está hecho

- `api/index.js` — entrada serverless de Vercel.
- `lib/handler.js` — rutas del protocolo Stremio (`/manifest.json`, `/subtitles/...`, `/file/...`), CORS abierto, caché en memoria y cabeceras `s-maxage` para el Edge CDN de Vercel.
- `lib/sources.js` — metadatos y mapeos (Cinemeta, TMDB opcional, Fribb `anime-lists`, AniList y Kitsu), Jimaku, Kitsunekko, OpenSubtitles v3 (sin cuota) y OpenSubtitles API, con timeouts cortos por fuente pensados para Vercel Hobby.
- `lib/subs.js` — parsers SRT/VTT/ASS, lector ZIP mínimo, decodificación UTF-8/UTF-16/Shift-JIS, aplanado a 1 línea por idioma, limpieza de etiquetas de hablante JP, auto-offset, anti-parpadeo y estilo visual de la traducción.
- Sin dependencias de npm: solo la librería estándar de Node ≥ 18.

## Notas

- El caché es en memoria de la instancia serverless: sobrevive entre reproducciones cercanas, no para siempre. Es suficiente para cuidar la cuota diaria.
- El emparejamiento de episodios en Kitsunekko es heurístico (patrones `S01E05`, `- 05`, `[05]`, etc.). Si una carpeta usa otro esquema, ese episodio puede no encontrarse.
- Jimaku se busca por el id de AniList que resuelve la búsqueda de títulos por nombre en AniList; si AniList confunde la serie (nombres parecidos), Jimaku puede no encontrar la entrada correcta. La herramienta de tarjetas (`tools/make-cards.js`) usa las mismas fuentes, así que con `JIMAKU_API_KEY` en el entorno también obtiene el japonés de Jimaku.
