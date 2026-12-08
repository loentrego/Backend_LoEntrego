// LoEntrego · API — utilidades HTTP (sin framework: solo node:http)
'use strict';

class ErrorApi extends Error {
  constructor(estado, mensaje, extra = {}) { super(mensaje); this.estado = estado; this.extra = extra; }
}
const falla = (estado, mensaje, extra) => new ErrorApi(estado, mensaje, extra);

function responder(res, estado, cuerpo, cabeceras = {}) {
  // Archivos (p. ej. el PDF de las guías): se envían tal cual; el Content-Type viene en las cabeceras
  if (Buffer.isBuffer(cuerpo)) {
    res.writeHead(estado, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': cuerpo.length, ...cabeceras });
    return res.end(cuerpo);
  }
  const texto = cuerpo === undefined ? '' : JSON.stringify(cuerpo);
  res.writeHead(estado, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...cabeceras,
  });
  res.end(texto);
}

const LIMITE = 2 * 1024 * 1024;   // 2 MB de JSON (contornos de zonas incluidos)
function leerCuerpo(req) {
  return new Promise((resolve, reject) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return resolve({});
    let n = 0; const partes = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > LIMITE) { reject(falla(413, 'El envío es demasiado grande')); req.destroy(); return; }
      partes.push(c);
    });
    req.on('end', () => {
      if (!n) return resolve({});
      if (!String(req.headers['content-type'] || '').includes('application/json')) return reject(falla(415, 'Se espera JSON'));
      try { resolve(JSON.parse(Buffer.concat(partes).toString('utf8'))); } catch { reject(falla(400, 'JSON inválido')); }
    });
    req.on('error', reject);
  });
}

function leerCookies(req) {
  const out = {};
  for (const par of String(req.headers.cookie || '').split(';')) {
    const i = par.indexOf('=');
    if (i > 0) out[par.slice(0, i).trim()] = decodeURIComponent(par.slice(i + 1).trim());
  }
  return out;
}

// IP real: Nginx la pasa en X-Real-IP / X-Forwarded-For (la API solo escucha en 127.0.0.1)
const ipDe = (req) => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || null;

// Validaciones comunes (las mismas reglas que la base)
const re = {
  celular: /^3\d{9}$/,
  correo: /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
  usuario: /^[a-z0-9._-]{4,40}$/,
  documento: /^[0-9]{6,10}$/,
};
const texto = (v, min, max) => { const t = String(v ?? '').trim().replace(/\s+/g, ' '); return t.length >= min && t.length <= max ? t : null; };
const digitos = (v) => String(v ?? '').replace(/\D/g, '');

module.exports = { ErrorApi, falla, responder, leerCuerpo, leerCookies, ipDe, re, texto, digitos };
