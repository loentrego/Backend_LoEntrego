// LoEntrego · API — fotos de la prueba de entrega
//  Se guardan como archivos JPEG en FOTOS_DIR (por defecto /srv/loentrego/fotos), en una carpeta por mes,
//  solo legibles por el usuario de la API. En la base va solo el nombre del archivo.
'use strict';
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { falla } = require('./http');

const DIR = process.env.FOTOS_DIR || '/srv/loentrego/fotos';
const TIPOS = ['lugar', 'persona', 'pago'];
const MAX = 1.5 * 1024 * 1024;   // 1,5 MB por foto (la app las reduce a ~200 KB)

// 'data:image/jpeg;base64,…' → archivo; devuelve el nombre relativo (AAAA-MM/<pedido>-<tipo>-<azar>.jpg)
async function guardar(pedidoId, tipo, imagen) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(imagen || ''));
  if (!m) throw falla(422, 'La foto debe ser una imagen JPEG');
  const datos = Buffer.from(m[1], 'base64');
  if (datos.length < 2000) throw falla(422, 'La foto salió vacía: tómala de nuevo');
  if (datos.length > MAX) throw falla(413, 'La foto es demasiado grande');
  if (datos[0] !== 0xFF || datos[1] !== 0xD8 || datos[2] !== 0xFF) throw falla(422, 'La foto debe ser una imagen JPEG');
  const mes = new Date().toISOString().slice(0, 7);
  const nombre = `${mes}/${pedidoId}-${tipo}-${crypto.randomBytes(6).toString('hex')}.jpg`;
  await fs.mkdir(path.join(DIR, mes), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(DIR, nombre), datos, { mode: 0o600 });
  return nombre;
}
// Solo nombres que salieron de guardar(): nada de rutas que se salgan de la carpeta
const ruta = (nombre) => {
  if (!/^\d{4}-\d{2}\/[0-9a-f-]{36}-(lugar|persona|pago)-[0-9a-f]{12}\.jpg$/.test(String(nombre))) throw falla(404, 'No hay esa foto');
  return path.join(DIR, nombre);
};
async function leer(nombre) {
  try { return await fs.readFile(ruta(nombre)); } catch { throw falla(404, 'No hay esa foto'); }
}
function borrar(nombre) { try { fs.unlink(ruta(nombre)).catch(() => {}); } catch { /* nombre raro: no se toca */ } }

module.exports = { TIPOS, guardar, leer, borrar, DIR };
