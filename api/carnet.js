// LoEntrego · API — código del repartidor (su "carnet" en la app)
//  · La app del repartidor muestra un código de barras con su cédula + un código de 6 dígitos que cambia
//    cada 30 segundos (el mismo método de las apps de verificación: TOTP, RFC 6238, con HMAC-SHA1).
//  · El secreto de cada repartidor está en repartidores.carnet_secreto; solo se le entrega a él (su app
//    calcula el código sin internet). El comercio y la bodega escanean o digitan: aquí se verifica.
//  · Se acepta el código de hace hasta 1 minuto y el siguiente, por si el reloj del celular va un poco corrido.
'use strict';
const crypto = require('node:crypto');
const { uno } = require('./db');
const { falla } = require('./http');

const PASO = 30, DIGITOS = 6;

/** Código de 6 dígitos para un secreto (Buffer) en un momento dado (ms). */
function codigo(secreto, ms = Date.now()) {
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(Math.floor(ms / 1000 / PASO)));
  const h = crypto.createHmac('sha1', secreto).update(contador).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITOS).padStart(DIGITOS, '0');
}

/**
 * Lee lo escaneado o digitado: la cédula seguida del código de 6 dígitos (con o sin espacios o guiones).
 * soloCedula: la bodega (un admin que ve al repartidor) puede escribir solo la cédula si el celular no prende.
 */
async function verificar(texto, { soloCedula = false } = {}) {
  const d = String(texto || '').replace(/\D/g, '');
  let documento = d, cod = null;
  if (d.length >= 12) { documento = d.slice(0, -DIGITOS); cod = d.slice(-DIGITOS); }
  if (!/^[0-9]{6,10}$/.test(documento)) throw falla(422, 'Escanea el código del repartidor o escribe su cédula y el código de 6 dígitos');
  const r = await uno(
    `SELECT u.id, u.nombre, u.celular, u.estado, r.documento, r.carnet_secreto
       FROM repartidores r JOIN usuarios u ON u.id = r.usuario_id WHERE r.documento = $1`, [documento]);
  if (!r) throw falla(404, 'No hay un repartidor con esa cédula');
  if (r.estado !== 'activo') throw falla(409, `${r.nombre} no está activo`);
  if (cod === null) {
    if (!soloCedula) throw falla(422, 'Falta el código de 6 dígitos que muestra la app del repartidor');
  } else {
    const ahora = Date.now();
    const ok = [-2, -1, 0, 1].some((k) => crypto.timingSafeEqual(Buffer.from(codigo(r.carnet_secreto, ahora + k * PASO * 1000)), Buffer.from(cod)));
    if (!ok) throw falla(422, 'El código ya cambió o no es válido. Pídele al repartidor que lo muestre de nuevo');
  }
  return { id: r.id, nombre: r.nombre, celular: r.celular, documento: r.documento };
}

module.exports = { codigo, verificar, PASO, DIGITOS };
