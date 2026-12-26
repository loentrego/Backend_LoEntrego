// LoEntrego · API — asignación semiautomática de recogidas (admin)
//  1. El admin marca quién trabaja hoy y, si quiere, las zonas de cada uno (equipo_dia).
//  2. Ajusta las reglas base (reglas_asignacion): topes y cuánto pesa cada criterio.
//  3. Pide la propuesta: el motor (../asignador.js) reparte las paradas con las reglas y el historial de 30 días.
//  4. Revisa el resumen, mueve lo que quiera y confirma con POST /api/admin/despacho/asignar (el mismo de siempre).
//  Cercanía: el punto real del comercio (guardado máximo 30 días, geo.puntosComercios); si no lo hay, un punto
//  dentro de su UPZ (o localidad).
'use strict';
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla } = require('../http');
const { proponer } = require('../asignador');
const geo = require('../geo');

const HOY = 'jornada_de(now())';
const repartidoresActivos = () => todos(`SELECT u.id, u.nombre FROM usuarios u JOIN repartidores r ON r.usuario_id = u.id
  WHERE u.estado = 'activo' ORDER BY u.nombre`);
const reglas = () => uno('SELECT max_pedidos, max_comercios, solo_su_zona, peso_zona, peso_historial, peso_cercania, peso_carga FROM reglas_asignacion WHERE id = 1');
const PUNTO = `ST_PointOnSurface(coalesce(tu.contorno, tl.contorno))`;

module.exports = [
  // Equipo de hoy (si no se ha marcado, se sugiere el del último día que se marcó), reglas y zonas para elegir
  ['GET', /^\/api\/admin\/asignacion$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    const hoy = (await uno(`SELECT ${HOY}::text AS d`)).d;
    let equipo = await todos(`SELECT repartidor_id AS id, zonas, max_paquetes FROM equipo_dia WHERE jornada = ${HOY}`);
    let sugerido = false;
    if (!equipo.length) {
      const ult = await uno(`SELECT max(jornada) AS j FROM equipo_dia WHERE jornada < ${HOY}`);
      if (ult && ult.j) { equipo = await todos('SELECT repartidor_id AS id, zonas, max_paquetes FROM equipo_dia WHERE jornada = $1', [ult.j]); sugerido = true; }
    }
    const porId = new Map(equipo.map((e) => [e.id, e]));
    const reps = (await repartidoresActivos()).map((r) => ({ ...r, trabaja: porId.has(r.id), zonas: porId.get(r.id)?.zonas || [], max_paquetes: porId.get(r.id)?.max_paquetes ?? null }));
    const territorios = await todos(`SELECT id, nombre, municipio, capas FROM territorios ORDER BY municipio, nombre`);
    const pendientes = await uno(`SELECT count(*) FILTER (WHERE repartidor_recoge_id IS NULL)::int AS sin_asignar, count(*)::int AS por_recoger
      FROM pedidos WHERE estado = 'por_recoger'`);
    return { jornada: hoy, equipo_marcado: !sugerido && equipo.length > 0, sugerido, repartidores: reps, reglas: await reglas(), territorios, pendientes };
  }],

  // Guardar quién trabaja hoy: { repartidores: [{ id, zonas: [territorio_id…], max_paquetes?: número | null }] } (los que no vengan, no trabajan)
  //  zonas y max_paquetes son opcionales: vacío = cualquiera / sin tope propio
  ['PUT', /^\/api\/admin\/asignacion\/equipo$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const lista = Array.isArray(cuerpo.repartidores) ? cuerpo.repartidores : null;
    if (!lista || lista.length > 200) throw falla(422, 'Lista de repartidores no válida');
    const ids = [...new Set(lista.map((r) => String(r.id || '')))];
    if (ids.length) {
      const ok = await todos(`SELECT u.id FROM usuarios u JOIN repartidores r ON r.usuario_id = u.id WHERE u.id::text = ANY($1) AND u.estado = 'activo'`, [ids]);
      if (ok.length !== ids.length) throw falla(422, 'Algún repartidor no existe o no está activo');
    }
    const zonasPedidas = [...new Set(lista.flatMap((r) => (Array.isArray(r.zonas) ? r.zonas.map(String) : [])))];
    if (zonasPedidas.length) {
      const ok = await todos('SELECT id FROM territorios WHERE id = ANY($1)', [zonasPedidas]);
      if (ok.length !== zonasPedidas.length) throw falla(422, 'Alguna zona no existe');
    }
    const tope = (r) => {
      if (r.max_paquetes == null || r.max_paquetes === '') return null;
      const n = Number(r.max_paquetes);
      if (!Number.isInteger(n) || n < 1 || n > 500) throw falla(422, 'El máximo de paquetes va de 1 a 500 (o vacío, sin límite)');
      return n;
    };
    const topes = new Map(lista.map((r) => [String(r.id), tope(r)]));
    await tx(u.id, ip, async (c) => {
      await c.query(`DELETE FROM equipo_dia WHERE jornada = ${HOY} AND NOT (repartidor_id::text = ANY($1))`, [ids]);
      for (const r of lista) {
        const zonas = Array.isArray(r.zonas) ? [...new Set(r.zonas.map(String))].slice(0, 40) : [];
        await c.query(`INSERT INTO equipo_dia (jornada, repartidor_id, zonas, max_paquetes, creado_por) VALUES (${HOY}, $1, $2, $3, $4)
          ON CONFLICT (jornada, repartidor_id) DO UPDATE SET zonas = EXCLUDED.zonas, max_paquetes = EXCLUDED.max_paquetes`, [String(r.id), zonas, topes.get(String(r.id)), u.id]);
      }
    });
    return { ok: true, trabajan: ids.length };
  }],

  // Reglas base: topes (opcionales: null = sin límite) y «solo su zona». Los pesos son internos (asignador.js).
  ['PUT', /^\/api\/admin\/asignacion\/reglas$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const ent = (k, min, max, opcional) => {
      if (!(k in cuerpo)) return undefined;
      if (opcional && (cuerpo[k] === null || cuerpo[k] === '')) return null;
      const n = Number(cuerpo[k]);
      if (!Number.isInteger(n) || n < min || n > max) throw falla(422, `Valor no válido para ${k}`, { campos: { [k]: `Entre ${min} y ${max}` } });
      return n;
    };
    const cambios = { max_pedidos: ent('max_pedidos', 1, 500, true), max_comercios: ent('max_comercios', 1, 100, true),
      peso_zona: ent('peso_zona', 0, 5), peso_historial: ent('peso_historial', 0, 5), peso_cercania: ent('peso_cercania', 0, 5), peso_carga: ent('peso_carga', 0, 5),
      solo_su_zona: 'solo_su_zona' in cuerpo ? Boolean(cuerpo.solo_su_zona) : undefined };
    const cols = Object.keys(cambios).filter((k) => cambios[k] !== undefined);
    if (!cols.length) throw falla(422, 'Nada que cambiar');
    await tx(u.id, ip, (c) => c.query(`UPDATE reglas_asignacion SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}, actualizado = now() WHERE id = 1`, cols.map((k) => cambios[k])));
    return reglas();
  }],

  // La propuesta: { rehacer?: bool } — rehacer = también lo ya asignado que sigue por recoger
  ['POST', /^\/api\/admin\/asignacion\/propuesta$/, async ({ req, cuerpo }) => {
    await sesion.exigir(req, 'admin');
    const rehacer = Boolean(cuerpo && cuerpo.rehacer);
    const equipo = await todos(`SELECT u.id, u.nombre, e.zonas, e.max_paquetes FROM equipo_dia e JOIN usuarios u ON u.id = e.repartidor_id
      WHERE e.jornada = ${HOY} AND u.estado = 'activo' ORDER BY u.nombre`);
    if (!equipo.length) throw falla(409, 'Primero marca quién trabaja hoy');
    const paradas = (await todos(`
      SELECT p.comercio_id, uc.nombre, c.direccion, c.localidad_id, tl.nombre AS localidad, c.upz_id, tu.nombre AS upz,
             array_agg(p.id::text ORDER BY p.creado) AS pedidos,
             ST_Y(${PUNTO}) AS lat, ST_X(${PUNTO}) AS lon,
             (SELECT q.repartidor_recoge_id::text FROM pedidos q WHERE q.comercio_id = p.comercio_id AND q.estado = 'por_recoger'
                AND q.repartidor_recoge_id IS NOT NULL LIMIT 1) AS fijo
        FROM pedidos p JOIN comercios c ON c.id = p.comercio_id JOIN usuarios uc ON uc.id = c.id
        LEFT JOIN territorios tl ON tl.id = c.localidad_id LEFT JOIN territorios tu ON tu.id = c.upz_id
       WHERE p.estado = 'por_recoger' AND ($1 OR p.repartidor_recoge_id IS NULL)
       GROUP BY p.comercio_id, uc.nombre, c.direccion, c.localidad_id, tl.nombre, c.upz_id, tu.nombre, tl.contorno, tu.contorno`, [rehacer]))
      .map((p) => ({ ...p, punto: p.lat != null ? { lat: p.lat, lon: p.lon } : null, fijo: rehacer ? null : p.fijo }));
    // Lo que cada uno ya lleva (si no se rehace): pedidos por recoger asignados y sus paradas
    const llevan = {};
    if (!rehacer) {
      for (const r of await todos(`
        SELECT p.repartidor_recoge_id::text AS rep, p.comercio_id::text AS comercio_id, c.direccion, uc.nombre, count(*)::int AS n, ST_Y(${PUNTO}) AS lat, ST_X(${PUNTO}) AS lon
          FROM pedidos p JOIN comercios c ON c.id = p.comercio_id JOIN usuarios uc ON uc.id = c.id
          LEFT JOIN territorios tl ON tl.id = c.localidad_id LEFT JOIN territorios tu ON tu.id = c.upz_id
         WHERE p.estado = 'por_recoger' AND p.repartidor_recoge_id IS NOT NULL
         GROUP BY 1, 2, 3, 4, tl.contorno, tu.contorno`)) {
        const l = (llevan[r.rep] ||= { pedidos: 0, paradas: [] });
        l.pedidos += r.n; l.paradas.push({ comercio_id: r.comercio_id, direccion: r.direccion, nombre: r.nombre, punto: r.lat != null ? { lat: r.lat, lon: r.lon } : null });
      }
    }
    // Puntos reales de los comercios (de la caché de 30 días o consultando de nuevo); si falta, queda el de la UPZ
    const todasParadas = [...paradas, ...Object.values(llevan).flatMap((l) => l.paradas)];
    const reales = await geo.puntosComercios(todasParadas.map((p) => ({ id: p.comercio_id, direccion: p.direccion })));
    for (const p of todasParadas) { const r = reales.get(String(p.comercio_id)); if (r) p.punto = r; }
    // Historial de 30 días: dónde ha recogido cada uno y qué tan rápido (de asignado a recogido)
    const historial = {};
    for (const h of await todos(`
      SELECT p.repartidor_recoge_id::text AS rep, p.comercio_id::text AS comercio, c.upz_id, count(*)::int AS n
        FROM pedidos p JOIN comercios c ON c.id = p.comercio_id
       WHERE p.recogido_en > now() - interval '30 days' AND p.repartidor_recoge_id IS NOT NULL
       GROUP BY 1, 2, 3`)) {
      const x = (historial[h.rep] ||= { comercio: {}, upz: {}, minutos: null });
      x.comercio[h.comercio] = (x.comercio[h.comercio] || 0) + h.n;
      if (h.upz_id) x.upz[h.upz_id] = (x.upz[h.upz_id] || 0) + h.n;
    }
    for (const m of await todos(`
      SELECT repartidor_recoge_id::text AS rep, avg(extract(epoch FROM recogido_en - recoge_asignado_en) / 60)::float AS minutos
        FROM pedidos WHERE recogido_en > now() - interval '30 days' AND recoge_asignado_en IS NOT NULL
         AND recogido_en > recoge_asignado_en AND recogido_en - recoge_asignado_en < interval '12 hours'
       GROUP BY 1`)) (historial[m.rep] ||= { comercio: {}, upz: {}, minutos: null }).minutos = m.minutos;

    return { rehacer, ...proponer({ equipo, paradas, llevan, historial, reglas: await reglas() }) };
  }],
];
