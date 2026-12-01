// LoEntrego · API — código del repartidor (su "carnet" en la app)
//  · La app del repartidor muestra un código de barras con un código de 6 dígitos que cambia cada 30 segundos
//    (el mismo método de las apps de verificación: TOTP, RFC 6238, con HMAC-SHA1). No lleva la cédula: es un dato
//    privado y no hace falta: el servidor busca de quién es el código entre los repartidores que pueden estar ahí.
//  · El secreto de cada repartidor está en repartidores.carnet_secreto; solo se le entrega a él (su app
//    calcula el código sin internet). El comercio y la bodega escanean o digitan: aquí se verifica.
//  · Se acepta el código de hace hasta 1 minuto y el siguiente, por si el reloj del celular va un poco corrido.
//  · Al verificar se entrega un "pase" de 20 minutos para confirmar: así el comercio o la bodega pueden revisar y
//    organizar los paquetes con calma aunque el código del celular ya haya cambiado.
'use strict';
const crypto = require('node:crypto');
const { todos } = require('./db');
const { falla } = require('./http');

const PASO = 30, DIGITOS = 6, PASE_MIN = 20;

/** Código de 6 dígitos para un secreto (Buffer) en un momento dado (ms). */
function codigo(secreto, ms = Date.now()) {
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(Math.floor(ms / 1000 / PASO)));
  const h = crypto.createHmac('sha1', secreto).update(contador).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITOS).padStart(DIGITOS, '0');
}
const coincide = (secreto, cod, ahora) =>
  [-2, -1, 0, 1].some((k) => crypto.timingSafeEqual(Buffer.from(codigo(secreto, ahora + k * PASO * 1000)), Buffer.from(cod)));

// Freno: muchos códigos fallidos seguidos desde la misma cuenta → esperar unos minutos
const fallos = new Map();
function frenar(quien) {
  const f = fallos.get(quien);
  if (f && f.n >= 10 && Date.now() - f.desde < 5 * 60000) throw falla(429, 'Demasiados códigos equivocados. Espera unos minutos y vuelve a escanear');
}
function fallo(quien) {
  const f = fallos.get(quien);
  if (!f || Date.now() - f.desde > 5 * 60000) fallos.set(quien, { n: 1, desde: Date.now() }); else f.n++;
}

// Pases: el código ya se verificó; se confirma con el pase (en memoria: si el servidor se reinicia, se vuelve a escanear)
const pases = new Map();
function emitirPase(repartidorId, quien) {
  const ahora = Date.now();
  for (const [k, p] of pases) if (p.vence < ahora) pases.delete(k);
  const token = crypto.randomBytes(16).toString('hex');
  pases.set(token, { repartidorId, quien, vence: ahora + PASE_MIN * 60000 });
  return token;
}

const SELECT = `SELECT u.id, u.nombre, u.celular, u.estado, r.documento, r.carnet_secreto
                  FROM repartidores r JOIN usuarios u ON u.id = r.usuario_id`;

/**
 * Verifica lo escaneado o digitado y devuelve el repartidor con un pase para confirmar.
 *  · 6 dígitos: el código de la app. Se busca entre los candidatos (ids) o entre todos los activos.
 *  · cédula + 6 dígitos: el formato anterior (sigue sirviendo).
 *  · soloCedula: la bodega (un admin que ve al repartidor) puede escribir la cédula si el celular no prende.
 *  · pase: confirmar sin volver a escanear (dentro de los 20 minutos, la misma cuenta).
 */
async function verificar({ codigo: texto, pase }, { quien, candidatos = null, soloCedula = false } = {}) {
  if (pase) {
    const p = pases.get(String(pase));
    if (!p || p.quien !== quien || p.vence < Date.now()) throw falla(410, 'Pasó mucho tiempo desde que escaneaste. Escanea de nuevo el código del repartidor');
    const r = (await todos(`${SELECT} WHERE u.id = $1`, [p.repartidorId]))[0];
    if (!r || r.estado !== 'activo') throw falla(409, 'Ese repartidor ya no está activo');
    return { id: r.id, nombre: r.nombre, celular: r.celular, documento: r.documento, pase: String(pase) };
  }
  frenar(quien);
  const d = String(texto || '').replace(/\D/g, '');
  const ahora = Date.now();
  let r = null;
  if (d.length >= 12) {                                   // cédula + código (formato anterior)
    const doc = d.slice(0, -DIGITOS), cod = d.slice(-DIGITOS);
    const f = (await todos(`${SELECT} WHERE r.documento = $1`, [doc]))[0];
    if (f && coincide(f.carnet_secreto, cod, ahora)) r = f;
  } else if (d.length === DIGITOS) {                      // solo el código
    const filas = candidatos
      ? (candidatos.length ? await todos(`${SELECT} WHERE u.id = ANY($1::uuid[])`, [candidatos]) : [])
      : await todos(`${SELECT} WHERE u.estado = 'activo'`);
    const hay = filas.filter((f) => coincide(f.carnet_secreto, d, ahora));
    if (hay.length > 1) throw falla(409, 'Ese código coincide con dos repartidores. Espera a que cambie (30 s) y escanea de nuevo');
    r = hay[0] || null;
  } else if (soloCedula && /^[0-9]{7,10}$/.test(d)) {    // bodega: la cédula, viendo a la persona
    r = (await todos(`${SELECT} WHERE r.documento = $1`, [d]))[0] || null;
    if (!r) { fallo(quien); throw falla(404, 'No hay un repartidor con esa cédula'); }
  } else {
    throw falla(422, `Escanea el código del repartidor o escribe los ${DIGITOS} números que muestra su app`);
  }
  if (!r) {
    fallo(quien);
    throw falla(422, candidatos
      ? 'Ese código no es válido o ese repartidor no tiene pedidos tuyos por recoger. Pídele que lo muestre de nuevo'
      : 'Ese código no es válido o ya cambió. Pídele al repartidor que lo muestre de nuevo');
  }
  if (r.estado !== 'activo') throw falla(409, `${r.nombre} no está activo`);
  fallos.delete(quien);
  return { id: r.id, nombre: r.nombre, celular: r.celular, documento: r.documento, pase: emitirPase(r.id, quien) };
}

module.exports = { codigo, verificar, PASO, DIGITOS, PASE_MIN };
