// LoEntrego · API — enlaces de registro y creación de cuentas
//  · Un admin crea enlaces de comercio y repartidor; el técnico (o la cuenta de sistema) crea los de admin.
//  · El enlace lleva un token al azar; en la base solo queda su hash. Sirve una vez y vence en 24 h.
//  · Al usarse, se crea la cuenta y el enlace se borra.
'use strict';
const crypto = require('node:crypto');
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla, re, texto, digitos } = require('../http');
const { sugerirPrefijo } = require('../../guias/codigos');
const geo = require('../geo');

const BASE_APP = (process.env.BASE_APP || 'https://app.loentrego.com').replace(/\/$/, '');
const urlDe = (rol, token) => `${BASE_APP}/registro/${rol}/?t=${token}`;

async function crearEnlace(quien, ip, { rol, nota, logistica_id }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const e = await tx(quien.id, ip, (c) => c.query(
    `INSERT INTO enlaces_registro (creado_por, rol, logistica_id, nota, token_hash)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, rol, nota, vence, creado`,
    [quien.id, rol, logistica_id || null, nota || null, sesion.hash(token)]));
  return { ...e.rows[0], url: urlDe(rol, token) };
}

const enlacePorToken = (token) => uno(
  `SELECT e.*, u.nombre AS creado_por_nombre FROM enlaces_registro e JOIN usuarios u ON u.id = e.creado_por
    WHERE e.token_hash = $1 AND e.vence > now()`, [sesion.hash(String(token))]);

// Revisa los datos comunes del formulario; devuelve { datos, campos } (campos = errores por campo)
function revisarComunes(b, minClave, esPersona = true) {
  const campos = {};
  const nombre = texto(b.nombre, 2, 80);
  if (!nombre) campos.nombre = esPersona ? 'Escribe nombre y apellido' : 'Escribe el nombre del comercio';
  else if (esPersona && nombre.split(' ').length < 2) campos.nombre = 'Escribe nombre y apellido';
  const celular = digitos(b.celular);
  if (!re.celular.test(celular)) campos.celular = '10 dígitos y empieza por 3';
  const correo = String(b.correo || '').trim().toLowerCase();
  if (!re.correo.test(correo) || correo.length > 120) campos.correo = 'Revisa el correo';
  const usuario = String(b.usuario || '').trim().toLowerCase();
  if (!re.usuario.test(usuario)) campos.usuario = 'De 4 a 40: minúsculas, números, punto o guion';
  const password = String(b.password || '');
  if (password.length < minClave || password.length > 200) campos.password = `Mínimo ${minClave} caracteres`;
  if (!b.acepta_datos) campos.datos = 'Necesitamos tu autorización';
  return { datos: { nombre, celular, correo, usuario, password }, campos };
}

module.exports = [
  // ---------- Admin: enlaces de comercio y repartidor ----------
  ['GET', /^\/api\/admin\/enlaces$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { enlaces: await todos(
      `SELECT e.id, e.rol, e.nota, e.vence, e.creado, u.nombre AS creado_por FROM enlaces_registro e JOIN usuarios u ON u.id = e.creado_por
        WHERE e.rol IN ('comercio', 'repartidor') AND e.vence > now() ORDER BY e.creado DESC`) };
  }],
  ['POST', /^\/api\/admin\/enlaces$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if (!['comercio', 'repartidor'].includes(cuerpo.rol)) throw falla(422, 'El enlace es para un comercio o un repartidor');
    return crearEnlace(u, ip, { rol: cuerpo.rol, nota: texto(cuerpo.nota, 0, 120) });
  }],
  ['DELETE', /^\/api\/admin\/enlaces\/([0-9a-f-]{36})$/, async ({ req, ip, params }) => {
    const u = await sesion.exigir(req, 'admin');
    await tx(u.id, ip, (c) => c.query(`DELETE FROM enlaces_registro WHERE id = $1 AND rol IN ('comercio', 'repartidor')`, [params[0]]));
    return { ok: true };
  }],

  // ---------- Sistema: logísticas y enlaces de admin ----------
  ['GET', /^\/api\/sistema\/admins$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const [admins, enlaces, logisticas] = await Promise.all([
      todos(`SELECT u.id, u.nombre, u.usuario, u.correo, u.celular, u.estado, u.creado, u.puede_liquidar, u.acceso_sistema, l.nombre AS logistica
               FROM usuarios u JOIN logisticas l ON l.id = u.logistica_id WHERE u.rol = 'admin' ORDER BY u.creado`),
      todos(`SELECT e.id, e.nota, e.vence, e.creado, l.nombre AS logistica FROM enlaces_registro e JOIN logisticas l ON l.id = e.logistica_id
              WHERE e.rol = 'admin' AND e.vence > now() ORDER BY e.creado DESC`),
      todos('SELECT id, nombre FROM logisticas ORDER BY id'),
    ]);
    return { admins, enlaces, logisticas };
  }],
  ['POST', /^\/api\/sistema\/admins\/enlaces$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const logistica = Number(cuerpo.logistica_id || 1);
    if (!await uno('SELECT 1 FROM logisticas WHERE id = $1', [logistica])) throw falla(422, 'Esa logística no existe');
    return crearEnlace(u, ip, { rol: 'admin', nota: texto(cuerpo.nota, 0, 120), logistica_id: logistica });
  }],
  ['DELETE', /^\/api\/sistema\/admins\/enlaces\/([0-9a-f-]{36})$/, async ({ req, ip, params }) => {
    const u = await sesion.exigir(req, 'sistema');
    await tx(u.id, ip, (c) => c.query(`DELETE FROM enlaces_registro WHERE id = $1 AND rol = 'admin'`, [params[0]]));
    return { ok: true };
  }],
  // Permisos de un admin (solo el técnico): puede liquidar / acceso de sistema / estado
  ['PATCH', /^\/api\/sistema\/admins\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const cambios = {};
    if (typeof cuerpo.puede_liquidar === 'boolean') cambios.puede_liquidar = cuerpo.puede_liquidar;
    if (typeof cuerpo.acceso_sistema === 'boolean') cambios.acceso_sistema = cuerpo.acceso_sistema;
    if (['activo', 'pausado', 'retirado'].includes(cuerpo.estado)) cambios.estado = cuerpo.estado;
    const cols = Object.keys(cambios);
    if (!cols.length) throw falla(422, 'Nada que cambiar');
    if (params[0] === u.id && (cambios.acceso_sistema === false || cambios.estado)) throw falla(422, 'No puedes quitarte tu propio acceso');
    await tx(u.id, ip, (c) => c.query(`UPDATE usuarios SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 AND rol = 'admin'`, [params[0], ...cols.map((k) => cambios[k])]));
    return { ok: true };
  }],
  ['GET', /^\/api\/sistema\/logisticas$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    return { logisticas: await todos(`SELECT l.id, l.nombre, l.creado, count(u.id)::int AS admins FROM logisticas l LEFT JOIN usuarios u ON u.logistica_id = l.id GROUP BY l.id ORDER BY l.id`) };
  }],
  ['POST', /^\/api\/sistema\/logisticas$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const nombre = texto(cuerpo.nombre, 2, 60);
    if (!nombre) throw falla(422, 'Escribe el nombre de la logística');
    const r = await tx(u.id, ip, (c) => c.query('INSERT INTO logisticas (nombre) VALUES ($1) RETURNING id, nombre, creado', [nombre]));
    return r.rows[0];
  }],

  // ---------- Público: revisar un enlace y crear la cuenta ----------
  ['GET', /^\/api\/registro\/([A-Za-z0-9_-]{20,64})$/, async ({ params }) => {
    const e = await enlacePorToken(params[0]);
    if (!e) return { estado: 410, cuerpo: { valido: false, mensaje: 'Este enlace ya se usó o venció. Pide uno nuevo a LoEntrego.' } };
    return { valido: true, rol: e.rol, vence: e.vence };
  }],
  ['POST', /^\/api\/registro\/([A-Za-z0-9_-]{20,64})$/, async ({ params, cuerpo, ip }) => {
    const e = await enlacePorToken(params[0]);
    if (!e) throw falla(410, 'Este enlace ya se usó o venció. Pide uno nuevo a LoEntrego.');
    const { datos, campos } = revisarComunes(cuerpo, e.rol === 'admin' ? 10 : 8, e.rol !== 'comercio');
    let rep = null, com = null;
    if (e.rol === 'comercio') {
      // La dirección se ubica con Google: de ahí salen su área (tarifa de origen) y su localidad y UPZ (despacho). No se guardan coordenadas.
      const tipo = ['comercio', 'ecommerce', 'sector_publico'].includes(cuerpo.tipo) ? cuerpo.tipo : null;
      if (!tipo) campos.tipo = 'Elige el tipo de comercio';
      const direccion = texto(cuerpo.direccion, 5, 120);
      if (!direccion) campos.direccion = 'Escribe la dirección de recogida (5 a 120 caracteres)';
      const municipio = texto(cuerpo.municipio, 2, 40);
      const detalle = texto(cuerpo.detalle, 0, 200);
      if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
      const lugar = await geo.ubicarEnArea(await geo.ubicar(direccion, municipio));
      com = { tipo, direccion: municipio ? `${direccion}, ${municipio}`.slice(0, 120) : direccion, detalle: detalle || null,
        area_id: lugar.area.id, localidad_id: lugar.localidad_id, upz_id: lugar.upz_id };
    } else if (e.rol === 'admin') {
      if (datos.password && !(/[A-Za-z]/.test(datos.password) && /\d/.test(datos.password))) campos.password = 'Mínimo 10 caracteres, con letras y números';
      if (!cuerpo.acepta_reserva) campos.reserva = 'Debes aceptar el compromiso de reserva';
    } else {
      const documento = digitos(cuerpo.documento);
      if (!re.documento.test(documento)) campos.documento = 'Solo números, entre 6 y 10 dígitos';
      const enombre = texto(cuerpo.contacto_emergencia_nombre, 2, 80);
      if (!enombre) campos['em-nombre'] = 'Escribe el nombre de tu contacto';
      const ecel = digitos(cuerpo.contacto_emergencia_celular);
      if (!re.celular.test(ecel) || ecel === datos.celular) campos['em-celular'] = '10 dígitos, empieza por 3 y distinto al tuyo';
      rep = { documento, enombre, ecel };
    }
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });

    // Queda a nombre de quien generó el enlace (así la auditoría dice quién lo invitó)
    const nuevo = await tx(e.creado_por, ip, async (c) => {
      const usado = await c.query('DELETE FROM enlaces_registro WHERE id = $1 RETURNING id', [e.id]);
      if (!usado.rowCount) throw falla(410, 'Este enlace ya se usó');           // dos envíos a la vez: solo uno gana
      const u = (await c.query(
        `INSERT INTO usuarios (rol, usuario, clave_hash, nombre, celular, correo, logistica_id)
         VALUES ($1, $2, crypt($3, gen_salt('bf', 12)), $4, $5, $6, $7) RETURNING id, usuario, rol`,
        [e.rol, datos.usuario, datos.password, datos.nombre, datos.celular, datos.correo, e.rol === 'admin' ? e.logistica_id : null])).rows[0];
      if (com) {
        await c.query('INSERT INTO comercios (id, admin_id, area_id, localidad_id, upz_id, tipo, direccion, detalle) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [u.id, e.creado_por, com.area_id, com.localidad_id, com.upz_id, com.tipo, com.direccion, com.detalle]);
      }
      if (rep) {
        const usados = (await c.query('SELECT prefijo FROM repartidores WHERE prefijo IS NOT NULL')).rows.map((x) => x.prefijo);
        await c.query(
          `INSERT INTO repartidores (usuario_id, documento, prefijo, contacto_emergencia_nombre, contacto_emergencia_celular)
           VALUES ($1, $2, $3, $4, $5)`, [u.id, rep.documento, sugerirPrefijo(datos.nombre, usados), rep.enombre, rep.ecel]);
      }
      return u;
    });
    return { estado: 201, cuerpo: { usuario: nuevo.usuario, rol: nuevo.rol, mensaje: 'Cuenta creada' } };
  }],
];
