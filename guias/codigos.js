// =====================================================================
//  LoEntrego · Códigos de guía
//
//  ⚠️ FORMATO VIEJO. Desde la migración 3 la guía es de 10 dígitos (9 de consecutivo + 1 de
//  verificación Luhn) y la arma la base con guia_nueva(). Lo de abajo (prefijo del repartidor)
//  queda solo como referencia y para el prefijo que se guarda al registrar un repartidor.
//
//  Cada repartidor tiene un PREFIJO de 3 letras y su propio CONTADOR de
//  pedidos. El código del pedido es  PREFIJO-NNNNNNN  (3 letras + 7 dígitos),
//  por ejemplo CRE-0000001 para el primer pedido de Camilo Restrepo.
//  Se lee como Code 128 en la etiqueta.
//
//  · El número lo arma la BASE al registrar el pedido (pedido_al_crear):
//    zona por la dirección → repartidor de la zona → su contador + 1.
//    El backend no lo calcula antes, porque antes de guardar no sabe el repartidor.
//  · Si el pedido no tiene repartidor, la base usa LOE y la secuencia general.
//  · Aquí quedan: el prefijo de cada repartidor y leer/validar códigos.
//  · El código no cambia si después se intercambia el repartidor: es el
//    que ya va impreso en la guía.
//
//  Tablas (ver tecnico_loentrego/db/esquema.sql):
//    repartidores.prefijo           char(3) único, solo letras A-Z
//    repartidores.contador_pedidos  int, arranca en 0
// =====================================================================
'use strict';

const PREFIJO_GENERAL = 'LOE';            // pedidos sin repartidor
const DIGITOS = 7;
const MAXIMO = 10 ** DIGITOS - 1;          // 9.999.999 pedidos por repartidor
const RESERVADOS = new Set([PREFIJO_GENERAL]);
const FORMATO = /^[A-Z]{3}-[0-9]{7}$/;

/** 'cre', 41 → 'CRE-0000041' */
function formatear(prefijo, numero) {
  const p = String(prefijo || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(p)) throw new Error(`Prefijo inválido: "${prefijo}" (deben ser 3 letras)`);
  const n = Number(numero);
  if (!Number.isInteger(n) || n < 1 || n > MAXIMO) throw new Error(`Número fuera de rango: ${numero}`);
  return `${p}-${String(n).padStart(DIGITOS, '0')}`;
}

/** 'CRE-0000041' → { prefijo: 'CRE', numero: 41 } · null si no tiene el formato */
function leer(codigo) {
  const c = String(codigo || '').trim().toUpperCase();
  if (!FORMATO.test(c)) return null;
  return { prefijo: c.slice(0, 3), numero: Number(c.slice(4)) };
}

const esValido = (codigo) => leer(codigo) !== null;

// Solo letras A-Z, sin tildes (Ñ → N)
const letras = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ');

/**
 * Propone un prefijo a partir del nombre, sin repetir los que ya existen.
 *  'Camilo Restrepo' → CRE (inicial del nombre + 2 letras del apellido)
 *  si está usado → CAR (inicial + inicial del apellido + letra siguiente), CAM, CRS…
 *  y al final cualquier combinación libre.
 */
function sugerirPrefijo(nombre, usados = []) {
  const ocupados = new Set([...RESERVADOS, ...usados.map((u) => String(u).toUpperCase())]);
  const partes = letras(nombre).split(/\s+/).filter(Boolean);
  const [n = 'X', a = n] = [partes[0], partes[1]];
  const candidatos = [];
  const agregar = (c) => { if (c && c.length === 3 && !candidatos.includes(c)) candidatos.push(c); };
  agregar(n[0] + a.slice(0, 2));                                  // CRE
  for (let i = 1; i < a.length; i++) agregar(n[0] + a[0] + a[i]);  // CRS, CRT…
  agregar(n.slice(0, 3));                                         // CAM
  for (let i = 1; i < n.length; i++) agregar(n[0] + n[i] + a[0]); // CAR, CMR…
  for (const c of candidatos) if (!ocupados.has(c)) return c;
  // Último recurso: inicial del nombre + dos letras libres, luego cualquier combinación
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const x of n[0] + A) for (const y of A) for (const z of A) { const c = x + y + z; if (!ocupados.has(c)) return c; }
  throw new Error('No quedan prefijos libres');
}

/**
 * Le asigna un prefijo al repartidor si no tiene (por ejemplo al activarlo).
 * `db` es un cliente de `pg` (o cualquier objeto con query(text, values)).
 */
async function asignarPrefijo(db, repartidorId) {
  const { rows: [r] } = await db.query(
    `SELECT r.prefijo, u.nombre FROM repartidores r JOIN usuarios u ON u.id = r.usuario_id WHERE r.usuario_id = $1`, [repartidorId]);
  if (!r) throw new Error('Repartidor no encontrado');
  if (r.prefijo) return r.prefijo;
  const { rows } = await db.query('SELECT prefijo FROM repartidores WHERE prefijo IS NOT NULL');
  const usados = rows.map((x) => x.prefijo);
  // Si otro proceso toma el mismo prefijo al tiempo, el índice único lo rechaza y se prueba otro
  for (let intento = 0; intento < 5; intento++) {
    const prefijo = sugerirPrefijo(r.nombre, usados);
    try {
      await db.query('UPDATE repartidores SET prefijo = $2 WHERE usuario_id = $1 AND prefijo IS NULL', [repartidorId, prefijo]);
      return prefijo;
    } catch (e) {
      if (e.code !== '23505') throw e;   // 23505 = valor repetido
      usados.push(prefijo);
    }
  }
  throw new Error('No se pudo asignar un prefijo');
}

module.exports = { PREFIJO_GENERAL, DIGITOS, formatear, leer, esValido, sugerirPrefijo, asignarPrefijo };
