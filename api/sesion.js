// LoEntrego · API — sesiones
//  · Al entrar se crea una sesión: un token al azar va en una cookie HttpOnly y Secure (el navegador
//    la manda sola; JavaScript no la puede leer) y en la base solo se guarda su hash.
//  · Todas las sesiones se cierran a las 2:00 a. m. de Colombia (cierre_sesion en la base).
//  · Una cuenta retirada no entra; una pausada sí entra, pero no crea ni recibe pedidos (lo frena la base).
//  · El panel de sistema (el técnico) usa su propia cookie (le_sesion_sis): así, en el mismo navegador, entrar
//    con otra cuenta al panel de operación no le cambia la sesión al técnico, ni al revés.
'use strict';
const crypto = require('node:crypto');
const { uno, q } = require('./db');
const { leerCookies, falla } = require('./http');

const COOKIE = 'le_sesion';
const COOKIE_SIS = 'le_sesion_sis';
// La pide el panel de sistema: sus llamadas van a /api/sistema/… o traen la cabecera X-Panel: sistema
const delSistema = (req) => req.headers['x-panel'] === 'sistema' || String(req.url || '').startsWith('/api/sistema/');
const tokenDe = (req) => { const ck = leerCookies(req); return delSistema(req) ? ck[COOKIE_SIS] || ck[COOKIE] : ck[COOKIE]; };
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

async function crear(usuarioId, req, ip) {
  const token = crypto.randomBytes(32).toString('base64url');
  const s = await uno(
    `INSERT INTO sesiones (usuario_id, token_hash, dispositivo, ip)
     VALUES ($1, $2, left($3, 200), $4) RETURNING cierre_sesion(creado) AS vence`,
    [usuarioId, hash(token), String(req.headers['user-agent'] || ''), ip],
  );
  return { token, vence: s.vence };
}

function cookie(token, vence, sistema = false) {
  const n = sistema ? COOKIE_SIS : COOKIE;
  const base = `${n}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  return token ? `${base}; Expires=${new Date(vence).toUTCString()}` : `${n}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** Quién está pidiendo (o null). */
async function quien(req) {
  const token = tokenDe(req);
  if (!token || token.length > 100) return null;
  return uno(
    `SELECT u.id, u.usuario, u.nombre, u.rol, u.estado, u.correo, u.celular, u.logistica_id, u.puede_liquidar, u.acceso_sistema,
            s.id AS sesion_id, cierre_sesion(s.creado) AS vence
       FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id
      WHERE s.token_hash = $1 AND s.revocado_en IS NULL AND now() < cierre_sesion(s.creado) AND u.estado <> 'retirado'`,
    [hash(token)],
  );
}

/** Exige sesión y (opcional) alguno de los permisos: 'admin', 'comercio', 'repartidor', 'sistema'. */
async function exigir(req, ...permisos) {
  const u = await quien(req);
  if (!u) throw falla(401, 'Inicia sesión');
  if (!permisos.length) return u;
  const tiene = permisos.some((p) => (p === 'sistema' ? u.rol === 'sistema' || u.acceso_sistema : u.rol === p));
  if (!tiene) throw falla(403, 'No tienes permiso para esto');
  return u;
}

async function cerrar(req) {
  const token = tokenDe(req);
  if (token) await q('UPDATE sesiones SET revocado_en = now() WHERE token_hash = $1 AND revocado_en IS NULL', [hash(token)]);
}

module.exports = { crear, cookie, quien, exigir, cerrar, hash, delSistema };
