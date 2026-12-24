// LoEntrego · API — entrar, salir y "quién soy"
'use strict';
const { uno, q, tx } = require('../db');
const sesion = require('../sesion');
const { falla, re, texto, digitos } = require('../http');
const geo = require('../geo');

// A dónde va cada quien después de entrar (en su propio dominio)
const DESTINO = {
  admin: { sitio: 'admin', ruta: '/Pages/paneladmin.html' },
  sistema: { sitio: 'admin', ruta: '/sistema/panel.html' },
  comercio: { sitio: 'app', ruta: '/Pages/Pages-stores.html' },
  repartidor: { sitio: 'app', ruta: '/Pages/Pages-repartidor.html' },
};

const publico = (u) => ({
  id: u.id, usuario: u.usuario, nombre: u.nombre, rol: u.rol, correo: u.correo, celular: u.celular,
  logistica_id: u.logistica_id, puede_liquidar: u.puede_liquidar, acceso_sistema: u.acceso_sistema, vence: u.vence,
});

module.exports = [
  // GET /api/salud — para comprobar que la API y la base responden (no muestra datos)
  ['GET', /^\/api\/salud$/, async () => { await uno('SELECT 1'); return { ok: true, hora: new Date().toISOString() }; }],

  // POST /api/login  { usuario, password, sitio: 'admin' | 'app' }
  ['POST', /^\/api\/login$/, async ({ cuerpo, ip, req }) => {
    const usuario = String(cuerpo.usuario || '').trim().toLowerCase();
    const clave = String(cuerpo.password || '');
    if (!usuario || !clave || clave.length > 200) throw falla(400, 'Escribe tu usuario y tu contraseña');
    // Frena la fuerza bruta: 5 fallos del mismo usuario o 20 de la misma IP en 15 minutos
    const f = await uno(
      `SELECT count(*) FILTER (WHERE usuario = $1) AS por_usuario, count(*) FILTER (WHERE ip = $2) AS por_ip
         FROM intentos_ingreso WHERE NOT exitoso AND ocurrido > now() - interval '15 minutes'`, [usuario, ip]);
    if (Number(f.por_usuario) >= 5 || Number(f.por_ip) >= 20) throw falla(429, 'Demasiados intentos. Espera 15 minutos.');
    const u = await uno(
      `SELECT id, usuario, nombre, rol, estado, correo, celular, logistica_id, puede_liquidar, acceso_sistema
         FROM usuarios WHERE usuario = $1 AND clave_hash = crypt($2, clave_hash)`, [usuario, clave]);
    const ok = !!u && u.estado !== 'retirado';
    await q('INSERT INTO intentos_ingreso (usuario, exitoso, ip) VALUES ($1, $2, $3)', [usuario, ok, ip]);
    if (!ok) throw falla(401, 'Usuario o contraseña incorrectos');
    // Quien tiene acceso de sistema (el técnico) entra directo al panel de sistema; los demás, al de su rol
    const destino = u.acceso_sistema ? DESTINO.sistema : DESTINO[u.rol];
    const sitio = cuerpo.sitio === 'app' ? 'app' : 'admin';
    if (destino.sitio !== sitio) {
      throw falla(403, sitio === 'admin' ? 'Esta cuenta entra por la app: app.loentrego.com' : 'Esta cuenta entra por el panel: admin.loentrego.com');
    }
    const s = await sesion.crear(u.id, req, ip);
    return { estado: 200, cuerpo: { ...publico({ ...u, vence: s.vence }), destino: destino.ruta }, cabeceras: { 'Set-Cookie': sesion.cookie(s.token, s.vence, !!u.acceso_sistema) } };   // el técnico, en su propia cookie
  }],

  // POST /api/salir
  ['POST', /^\/api\/salir$/, async ({ req }) => {
    await sesion.cerrar(req);
    return { estado: 200, cuerpo: { ok: true }, cabeceras: { 'Set-Cookie': sesion.cookie(null, null, sesion.delSistema(req)) } };
  }],

  // GET /api/yo
  ['GET', /^\/api\/yo$/, async ({ req }) => {
    const u = await sesion.exigir(req);
    // El comercio también ve dónde se le recoge
    const c = u.rol === 'comercio' ? await uno('SELECT direccion, detalle, guia_version, guia_columnas FROM comercios WHERE id = $1', [u.id]) : null;
    return { ...publico(u), ...c };
  }],

  // PATCH /api/yo  { celular?, correo?, direccion?, municipio?, detalle?, guia_version?, guia_columnas? } — mis datos y cómo imprimo.
  //  El comercio también cambia dónde se le recoge: se vuelve a ubicar (área, localidad y UPZ).
  //  Los pedidos que ya creó conservan su tarifa; solo cambia dónde los recogen.
  ['PATCH', /^\/api\/yo$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio', 'repartidor');
    const usu = {}, com = {}, campos = {};
    if ('celular' in cuerpo) {
      const v = digitos(cuerpo.celular);
      if (re.celular.test(v)) usu.celular = v; else campos.celular = 'Celular de 10 dígitos que empiece por 3';
    }
    if ('correo' in cuerpo) {
      const v = String(cuerpo.correo || '').trim().toLowerCase();
      if (re.correo.test(v) && v.length <= 120) usu.correo = v; else campos.correo = 'Escribe un correo válido';
    }
    if (u.rol === 'comercio' && 'detalle' in cuerpo) {
      const v = String(cuerpo.detalle ?? '').trim();
      if (v.length <= 200) com.detalle = v || null; else campos.detalle = 'Máximo 200 caracteres';
    }
    // Cómo imprime sus guías (Mi cuenta → Guías e impresión)
    if (u.rol === 'comercio' && 'guia_version' in cuerpo) {
      if (['tinta', 'color'].includes(cuerpo.guia_version)) com.guia_version = cuerpo.guia_version; else campos.guia_version = 'Elige blanco y negro o color';
    }
    if (u.rol === 'comercio' && 'guia_columnas' in cuerpo) {
      const n = Number(cuerpo.guia_columnas);
      if (n === 1 || n === 2) com.guia_columnas = n; else campos.guia_columnas = 'Elige 1 o 2 columnas';
    }
    if (u.rol === 'comercio' && 'direccion' in cuerpo) {
      const v = texto(cuerpo.direccion, 5, 120);
      if (!v) campos.direccion = 'Escribe la dirección de recogida (5 a 120 caracteres)';
      else {
        const municipio = texto(cuerpo.municipio, 0, 40);
        const lugar = await geo.ubicarEnArea(await geo.ubicar(v, municipio));
        Object.assign(com, { direccion: (municipio ? `${v}, ${municipio}` : v).slice(0, 120), area_id: lugar.area.id, localidad_id: lugar.localidad_id, upz_id: lugar.upz_id });
      }
    }
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    const set = (o, desde) => Object.keys(o).map((k, i) => `${k} = $${i + desde}`).join(', ');
    await tx(u.id, ip, async (c) => {
      if (Object.keys(usu).length) await c.query(`UPDATE usuarios SET ${set(usu, 2)} WHERE id = $1`, [u.id, ...Object.values(usu)]);
      if (Object.keys(com).length) await c.query(`UPDATE comercios SET ${set(com, 2)} WHERE id = $1`, [u.id, ...Object.values(com)]);
    });
    const yo = await uno('SELECT celular, correo FROM usuarios WHERE id = $1', [u.id]);
    const c = u.rol === 'comercio' ? await uno('SELECT direccion, detalle, guia_version, guia_columnas FROM comercios WHERE id = $1', [u.id]) : null;
    return { ...publico({ ...u, ...yo }), ...c };
  }],

  // POST /api/yo/clave  { actual, nueva }  — cambiar mi contraseña (cierra mis otras sesiones)
  ['POST', /^\/api\/yo\/clave$/, async ({ req, cuerpo }) => {
    const u = await sesion.exigir(req);
    const nueva = String(cuerpo.nueva || '');
    if (nueva.length < 10 || !/[A-Za-z]/.test(nueva) || !/\d/.test(nueva)) throw falla(422, 'La nueva contraseña debe tener mínimo 10 caracteres, con letras y números');
    await tx(u.id, null, async (c) => {
      const r = await c.query(`UPDATE usuarios SET clave_hash = crypt($2, gen_salt('bf', 12)) WHERE id = $1 AND clave_hash = crypt($3, clave_hash)`, [u.id, nueva, String(cuerpo.actual || '')]);
      if (!r.rowCount) throw falla(422, 'La contraseña actual no es correcta');
      await c.query('UPDATE sesiones SET revocado_en = now() WHERE usuario_id = $1 AND id <> $2 AND revocado_en IS NULL', [u.id, u.sesion_id]);
    });
    return { ok: true };
  }],
];
