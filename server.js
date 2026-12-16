'use strict';

// Servidor local para desarrollo/pruebas: mismo handler que en Vercel.
// Uso: node server.js  (puerto 7000 o $PORT)
const http = require('http');
const handler = require('./lib/handler');

const port = Number(process.env.PORT || 7000);
http
  .createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Error: ${err && err.message}`);
    });
  })
  .listen(port, () => {
    console.log(`Dual Subs JP+EN escuchando en http://localhost:${port}`);
    console.log(`Manifest: http://localhost:${port}/manifest.json`);
  });
