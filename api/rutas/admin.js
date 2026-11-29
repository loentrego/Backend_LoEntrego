// LoEntrego · API — panel admin: repartidores, comercios, territorio y solicitudes de "Únete"
'use strict';
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla, re, texto, digitos } = require('../http');

// GeoJSON de una tabla de territorio
const featureCollection = (filas) => ({
  type: 'FeatureCollection',
  features: filas.map(({ geometria, ...p }) => ({ type: 'Feature', id: p.id, properties: p, geometry: geometria })),
});
const GEOM = (col) => `ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${col}), 4326)), 3)`;

module.exports = [
  // ---------- Repartidores ----------
  ['GET', /^\/api\/admin\/repartidores$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { repartidores: await todos(
      `SELECT u.id, u.nombre, u.usuario, u.celular, u.correo, u.estado, u.creado, r.documento, r.prefijo,
              r.contacto_emergencia_nombre, r.contacto_emergencia_celular,
              coalesce(v.entregas, 0)::int AS entregas, coalesce(v.no_entregas, 0)::int AS no_entregas, coalesce(v.activos, 0)::int AS activos,
              (SELECT coalesce(json_agg(json_build_object('id', z.id, 'nombre', z.nombre) ORDER BY z.nombre), '[]') FROM zonas z WHERE z.repartidor_id = u.id) AS zonas
         FROM repartidores r JOIN usuarios u ON u.id = r.usuario_id LEFT JOIN v_repartidores v ON v.repartidor_id = u.id
        ORDER BY u.nombre`) };
  }],
  // Estado de un repartidor o un comercio (activo, pausado, retirado). La base pide que un repartidor con zonas
  // primero las pase a otro, y que un admin con comercios los reasigne.
  ['PATCH', /^\/api\/admin\/cuentas\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if (!['activo', 'pausado', 'retirado'].includes(cuerpo.estado)) throw falla(422, 'Estado no válido');
    const r = await tx(u.id, ip, (c) => c.query(`UPDATE usuarios SET estado = $2 WHERE id = $1 AND rol IN ('comercio', 'repartidor')`, [params[0], cuerpo.estado]));
    if (!r.rowCount) throw falla(404, 'No existe esa cuenta');
    return { ok: true };
  }],

  // ---------- Comercios ----------
  ['GET', /^\/api\/admin\/comercios$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { comercios: await todos(
      `SELECT v.comercio_id AS id, v.nombre, v.tipo, v.estado, v.admin_id, v.admin, v.logistica, v.pedidos::int, v.entregados::int,
              v.ultimo_pedido, v.recaudo, c.direccion, c.detalle, z.nombre AS zona, u.celular, u.correo, u.usuario, u.creado
         FROM v_comercios v JOIN comercios c ON c.id = v.comercio_id JOIN usuarios u ON u.id = c.id LEFT JOIN zonas z ON z.id = c.zona_id
        ORDER BY v.nombre`) };
  }],
  ['PATCH', /^\/api\/admin\/comercios\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if (!cuerpo.admin_id) throw falla(422, 'Elige el admin');
    await tx(u.id, ip, (c) => c.query('UPDATE comercios SET admin_id = $2 WHERE id = $1', [params[0], cuerpo.admin_id]));
    return { ok: true };
  }],
  ['GET', /^\/api\/admin\/admins$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { admins: await todos(`SELECT u.id, u.nombre, l.nombre AS logistica FROM usuarios u JOIN logisticas l ON l.id = u.logistica_id WHERE u.rol = 'admin' AND u.estado = 'activo' ORDER BY u.nombre`) };
  }],

  // ---------- Territorio: áreas (solo lectura para el admin) y zonas ----------
  ['GET', /^\/api\/admin\/areas$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return featureCollection(await todos(
      `SELECT id, nombre, tarifa::float AS tarifa, activa, ST_AsGeoJSON(contorno, 6)::json AS geometria FROM areas ORDER BY id`));
  }],
  ['GET', /^\/api\/admin\/zonas$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return featureCollection(await todos(
      `SELECT id, nombre, area_id, repartidor_id, activa, ST_AsGeoJSON(contorno, 6)::json AS geometria FROM zonas ORDER BY id`));
  }],
  // Guarda TODAS las zonas que tiene el mapa: crea, cambia y borra las que ya no están.
  // Activar o desactivar solo lo puede hacer el técnico (lo frena la base); borrar una zona con comercios, tampoco.
  ['PUT', /^\/api\/admin\/zonas$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const feats = Array.isArray(cuerpo.features) ? cuerpo.features : null;
    if (!feats || feats.length > 500) throw falla(422, 'Se espera un FeatureCollection de zonas');
    const zonas = feats.map((f) => {
      const p = f.properties || {};
      const id = Number(p.id ?? f.id);
      const nombre = texto(p.nombre, 2, 40);
      if (!Number.isInteger(id) || id < 1 || !nombre || !p.repartidor_id || !Number.isInteger(Number(p.area_id))) throw falla(422, `Zona incompleta: ${p.nombre || id}`);
      if (!f.geometry || !['Polygon', 'MultiPolygon'].includes(f.geometry.type)) throw falla(422, `La zona ${nombre} no tiene contorno`);
      return { id, nombre, area: Number(p.area_id), rep: String(p.repartidor_id), activa: p.activa !== false, geo: JSON.stringify(f.geometry) };
    });
    await tx(u.id, ip, async (c) => {
      for (const z of zonas) {
        await c.query(
          `INSERT INTO zonas (id, nombre, area_id, repartidor_id, activa, contorno) VALUES ($1, $2, $3, $4, $5, ${GEOM('$6')})
           ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, area_id = EXCLUDED.area_id, repartidor_id = EXCLUDED.repartidor_id,
             activa = EXCLUDED.activa, contorno = EXCLUDED.contorno
           WHERE (zonas.nombre, zonas.area_id, zonas.repartidor_id, zonas.activa, zonas.contorno)
                 IS DISTINCT FROM (EXCLUDED.nombre, EXCLUDED.area_id, EXCLUDED.repartidor_id, EXCLUDED.activa, EXCLUDED.contorno)`,
          [z.id, z.nombre, z.area, z.rep, z.activa, z.geo]);
      }
      await c.query('DELETE FROM zonas WHERE NOT (id = ANY($1::int[]))', [zonas.map((z) => z.id)]);
      await c.query(`SELECT setval(pg_get_serial_sequence('zonas', 'id'), greatest(1, (SELECT coalesce(max(id), 0) FROM zonas)))`);
    });
    return { ok: true, zonas: zonas.length };
  }],

  // ---------- Solicitudes del formulario "Únete" ----------
  ['GET', /^\/api\/admin\/solicitudes$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const estado = url.searchParams.get('estado');
    return { solicitudes: await todos(
      `SELECT id, comercio, ubicacion, celular, pedidos_diarios, mensaje, estado, creado FROM solicitudes_comercio
        WHERE ($1::estado_solicitud IS NULL OR estado = $1::estado_solicitud) ORDER BY creado DESC LIMIT 200`,
      [['nueva', 'contactada', 'por_registrar', 'aceptada', 'descartada'].includes(estado) ? estado : null]) };
  }],
  ['PATCH', /^\/api\/admin\/solicitudes\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if (!['nueva', 'contactada', 'por_registrar', 'aceptada', 'descartada'].includes(cuerpo.estado)) throw falla(422, 'Estado no válido');
    await tx(u.id, ip, (c) => c.query('UPDATE solicitudes_comercio SET estado = $2 WHERE id = $1', [params[0], cuerpo.estado]));
    return { ok: true };
  }],
  // Público (web): enviar el formulario "Únete"
  ['POST', /^\/api\/publico\/solicitudes$/, async ({ cuerpo, ip }) => {
    if (cuerpo.sitio_web) return { estado: 201, cuerpo: { ok: true } };   // trampa para robots: campo oculto
    const campos = {};
    const comercio = texto(cuerpo.comercio, 2, 80); if (!comercio) campos.comercio = 'Escribe el nombre del comercio';
    const ubicacion = texto(cuerpo.ubicacion, 2, 120); if (!ubicacion) campos.ubicacion = 'Escribe dónde estás';
    const celular = digitos(cuerpo.celular); if (!re.celular.test(celular)) campos.celular = '10 dígitos y empieza por 3';
    const pd = cuerpo.pedidos_diarios === '' || cuerpo.pedidos_diarios == null ? null : Number(cuerpo.pedidos_diarios);
    if (pd !== null && (!Number.isInteger(pd) || pd < 0 || pd > 100000)) campos.pedidos_diarios = 'Escribe un número';
    const mensaje = texto(cuerpo.mensaje, 0, 500);
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    const reciente = await uno(`SELECT count(*)::int AS n FROM solicitudes_comercio WHERE ip = $1 AND creado > now() - interval '1 hour'`, [ip]);
    if (reciente.n >= 5) throw falla(429, 'Ya recibimos tus datos. Te contactamos pronto.');
    await tx(null, ip, (c) => c.query(
      'INSERT INTO solicitudes_comercio (comercio, ubicacion, celular, pedidos_diarios, mensaje, ip) VALUES ($1, $2, $3, $4, $5, $6)',
      [comercio, ubicacion, celular, pd, mensaje || null, ip]));
    return { estado: 201, cuerpo: { ok: true } };
  }],
];
module.exports.featureCollection = featureCollection;
module.exports.GEOM = GEOM;
