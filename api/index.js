'use strict';

// Entrada serverless de Vercel: vercel.json reescribe todo el tráfico a
// esta función y lib/handler.js resuelve las rutas del protocolo Stremio.
module.exports = require('../lib/handler');
