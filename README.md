# Dual Subs JP+EN — addon casero para Nuvio/Stremio

Addon que solo sirve el recurso `subtitles` (películas y series). Cuando un título se reproduce, busca el subtítulo en japonés y el de inglés (o español), los alinea por solape de tiempos y devuelve un solo archivo SRT con el japonés arriba y el otro idioma abajo.

## Fuentes y la llave

- **Japonés de anime: Kitsunekko, sin llave.** Kitsunekko ya solo aloja subtítulos en japonés (su directorio en inglés desapareció), así que sin llave el addon sirve el japonés solo en anime, y nada en el resto.
- **Inglés/español y todo lo demás: OpenSubtitles.** Necesita una cuenta gratis de OpenSubtitles y su API key. Con cuenta gratis son 20 descargas/día; el addon cachea en memoria el archivo fusionado y las descargas para no gastar cuota de más.
- La API key va **solo** como variable de entorno `OPENSUBTITLES_API_KEY` en el hosting. Nunca en el código ni en el repo.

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

# O por id de IMDb, reutilizando las fuentes del addon:
node tools/make-cards.js --id tt22248376:1:1          # Frieren S1E1, JP+EN
node tools/make-cards.js --id tt0816692 --lang es     # película, JP+ES
node tools/make-cards.js --id tt22248376:1:1 --count 15
```

En el modo por id, el japonés de anime sale de Kitsunekko sin llave; el segundo idioma necesita `OPENSUBTITLES_API_KEY` en el entorno, igual que el addon. Son tarjetas de texto: el audio de la línea y la captura de escena no salen de los subtítulos (eso necesita el archivo de video).

## Desplegar en Vercel (Hobby)

1. Entra a [vercel.com](https://vercel.com) con tu cuenta y elige **Add New → Project**.
2. Importa el repo de GitHub `dual-subs-addon`. Vercel detecta solo la estructura: la función vive en `api/index.js` y `vercel.json` reescribe todo el tráfico hacia ella. No hay que configurar build ni dependencias (el proyecto no usa ninguna).
3. (Opcional, recomendado) En **Settings → Environment Variables** agrega `OPENSUBTITLES_API_KEY` con tu API key de OpenSubtitles. Sin ella el addon funciona, pero solo entrega japonés de anime.
4. Deploy. La URL queda como `https://<tu-proyecto>.vercel.app`.

## Instalar en Nuvio

En Nuvio (o Stremio), ve a Addons → instalar por URL y pega:

```
https://<tu-proyecto>.vercel.app/manifest.json
```

Al reproducir un título, en la lista de subtítulos aparecen dos opciones del addon: dual JP+EN y dual JP+ES.

## Cómo está hecho

- `api/index.js` — entrada serverless de Vercel.
- `lib/handler.js` — rutas del protocolo Stremio (`/manifest.json`, `/subtitles/...`, `/file/...`), CORS abierto y caché del resultado fusionado.
- `lib/sources.js` — búsqueda de títulos (Cinemeta, con AniList como extra para el título en romaji), Kitsunekko (listados HTML, zips incluidos) y OpenSubtitles.
- `lib/subs.js` — parsers SRT/VTT/ASS, lector ZIP mínimo, decodificación UTF-8/Shift-JIS y la fusión por solape de tiempos.
- Sin dependencias de npm: solo la librería estándar de Node ≥ 18.

## Notas

- El caché es en memoria de la instancia serverless: sobrevive entre reproducciones cercanas, no para siempre. Es suficiente para cuidar la cuota diaria.
- El emparejamiento de episodios en Kitsunekko es heurístico (patrones `S01E05`, `- 05`, `[05]`, etc.). Si una carpeta usa otro esquema, ese episodio puede no encontrarse.
