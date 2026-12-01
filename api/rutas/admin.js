// LoEntrego · API — panel admin: repartidores, comercios, áreas y solicitudes de "Únete"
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

// Guarda todas las áreas de cobertura (FeatureCollection completo): crea, cambia y borra las que ya no vienen
async function guardarAreas(u, ip, cuerpo) {
  const feats = Array.isArray(cuerpo.features) ? cuerpo.features : null;
  if (!feats || !feats.length || feats.length > 100) throw falla(422, 'Se espera un FeatureCollection con al menos un área');
  const areas = feats.map((f) => {
    const p = f.properties || {};
    const id = Number(p.id ?? f.id), nombre = texto(p.nombre, 2, 40), tarifa = Number(p.tarifa);
    if (!Number.isInteger(id) || id < 1 || !nombre || !(tarifa >= 0)) throw falla(422, `Área incompleta: ${p.nombre || id}`);
    if (!f.geometry || !['Polygon', 'MultiPolygon'].includes(f.geometry.type)) throw falla(422, `El área ${nombre} no tiene contorno`);
    return { id, nombre, tarifa, activa: p.activa !== false, geo: JSON.stringify(f.geometry) };
  });
  const ids = areas.map((x) => x.id);
  const enUso = await uno('SELECT count(*)::int AS n FROM comercios WHERE NOT (area_id = ANY($1::int[]))', [ids]);
  if (enUso.n) throw falla(409, 'No se puede borrar un área que tiene comercios. Muévelos de área primero.');
  await tx(u.id, ip, async (c) => {
    for (const x of areas) {
      await c.query(
        `INSERT INTO areas (id, nombre, tarifa, activa, contorno) VALUES ($1, $2, $3, $4, ${GEOM('$5')})
         ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, tarifa = EXCLUDED.tarifa, activa = EXCLUDED.activa, contorno = EXCLUDED.contorno
         WHERE (areas.nombre, areas.tarifa, areas.activa, areas.contorno) IS DISTINCT FROM (EXCLUDED.nombre, EXCLUDED.tarifa, EXCLUDED.activa, EXCLUDED.contorno)`,
        [x.id, x.nombre, x.tarifa, x.activa, x.geo]);
    }
    await c.query('DELETE FROM areas WHERE NOT (id = ANY($1::int[]))', [ids]);
    await c.query(`SELECT setval(pg_get_serial_sequence('areas', 'id'), (SELECT max(id) FROM areas))`);
  });
  return { ok: true, areas: areas.length };
}

module.exports = [
  // ---------- Repartidores ----------
  ['GET', /^\/api\/admin\/repartidores$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { repartidores: await todos(
      `SELECT u.id, u.nombre, u.usuario, u.celular, u.correo, u.estado, u.creado, r.documento, r.prefijo,
              r.contacto_emergencia_nombre, r.contacto_emergencia_celular,
              coalesce(v.entregas, 0)::int AS entregas, coalesce(v.no_entregas, 0)::int AS no_entregas, coalesce(v.activos, 0)::int AS activos,
              -- Velocidad: minutos promedio desde que sale en camino hasta que entrega (últimos 60 días).
              -- Al repartir en partes iguales, si sobra un pedido se lo lleva el más rápido.
              (SELECT round(avg(extract(epoch FROM p.cerrado_en - p.en_camino_en) / 60))::int FROM pedidos p
                WHERE p.repartidor_entrega_id = u.id AND p.estado = 'entregado' AND p.cerrado_en > now() - interval '60 days') AS minutos_entrega
         FROM repartidores r JOIN usuarios u ON u.id = r.usuario_id LEFT JOIN v_repartidores v ON v.repartidor_id = u.id
        ORDER BY u.nombre`) };
  }],
  // Estado de un repartidor o un comercio (activo, pausado, retirado). La base pide que un repartidor con pedidos
  // abiertos asignados primero los pase a otro, y que un admin con comercios los reasigne.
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
              v.ultimo_pedido, v.recaudo, c.direccion, c.detalle, ar.nombre AS area, tl.nombre AS localidad, tu.nombre AS upz,
              c.localidad_id, c.upz_id, u.celular, u.correo, u.usuario, u.creado
         FROM v_comercios v JOIN comercios c ON c.id = v.comercio_id JOIN usuarios u ON u.id = c.id JOIN areas ar ON ar.id = c.area_id
         LEFT JOIN territorios tl ON tl.id = c.localidad_id LEFT JOIN territorios tu ON tu.id = c.upz_id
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

  // ---------- Áreas de cobertura: el admin de operación las ve y las edita en el mapa (pestaña Áreas) ----------
  ['PUT', /^\/api\/admin\/areas$/, async ({ req, ip, cuerpo }) => guardarAreas(await sesion.exigir(req, 'admin'), ip, cuerpo)],
  ['GET', /^\/api\/admin\/areas$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return featureCollection(await todos(
      `SELECT id, nombre, tarifa::float AS tarifa, activa, ST_AsGeoJSON(contorno, 6)::json AS geometria FROM areas ORDER BY id`));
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
module.exports.guardarAreas = guardarAreas;
