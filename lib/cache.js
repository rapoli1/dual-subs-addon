'use strict';

// Caché en memoria con TTL y tope de entradas (evicción del más viejo).
// En Vercel vive lo que viva la instancia serverless caliente: suficiente
// para no repetir descargas de OpenSubtitles dentro de una sesión de uso.
class TTLCache {
  constructor(maxEntries = 100) {
    this.map = new Map();
    this.maxEntries = maxEntries;
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    // Refresca el orden de inserción (LRU simple).
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value, ttlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
}

module.exports = { TTLCache };
