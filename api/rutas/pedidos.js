// LoEntrego · API — pedidos
//  Comercio:   cotiza y crea pedidos (la dirección se ubica con Google; tarifa, localidad y UPZ los pone el sistema),
//              ve los suyos y cancela los que aún no se han recogido.
//  Repartidor: ve lo que tiene que recoger y entregar, lo pone en camino, lo entrega o reporta una novedad.
//  Admin:      reparte el día (despacho por localidad o UPZ: quién recoge y quién entrega), ve todos los pedidos
//              y los libera (soporte). Un pedido entra sin repartidores hasta que el admin lo asigna.
//  Las reglas de fondo (orden de estados, qué se puede editar, comercio activo) las impone la base.
'use strict';
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla, re, texto, digitos } = require('../http');
const geo = require('../geo');

const MOTIVOS = ['no_contesta', 'ausente', 'direccion_errada', 'rechazado', 'reprogramado', 'no_se_pudo_recoger', 'otro'];
// Lo que ven las pantallas de un pedido (sin coordenadas: no existen)
const CAMPOS = `
  p.id, p.codigo, p.estado, p.destinatario_nombre, p.destinatario_telefono, p.direccion, p.notas,
  p.cobro::float AS cobro, p.tarifa::float AS tarifa, p.creado, p.en_camino_en, p.cerrado_en,
  p.localidad_id, tl.nombre AS localidad, p.upz_id, tu.nombre AS upz,
  c.localidad_id AS comercio_localidad_id, c.upz_id AS comercio_upz_id,
  p.comercio_id, uc.nombre AS comercio, c.direccion AS comercio_direccion, c.detalle AS comercio_detalle, uc.celular AS comercio_celular,
  p.repartidor_recoge_id, ur.nombre AS repartidor_recoge, p.repartidor_entrega_id, ue.nombre AS repartidor_entrega, ue.celular AS repartidor_entrega_celular,
  (SELECT json_build_object('motivo', ev.motivo, 'nota', ev.nota, 'ocurrido', ev.ocurrido)
     FROM pedido_eventos ev WHERE ev.pedido_id = p.id ORDER BY ev.ocurrido DESC LIMIT 1) AS novedad,
  (SELECT count(*)::int FROM pedido_eventos ev WHERE ev.pedido_id = p.id) AS novedades`;
const DESDE = `
  FROM pedidos p JOIN comercios c ON c.id = p.comercio_id JOIN usuarios uc ON uc.id = c.id
  LEFT JOIN usuarios ur ON ur.id = p.repartidor_recoge_id LEFT JOIN usuarios ue ON ue.id = p.repartidor_entrega_id
  LEFT JOIN territorios tl ON tl.id = p.localidad_id LEFT JOIN territorios tu ON tu.id = p.upz_id`;
// Lo vigente: lo abierto, más lo cerrado en la jornada actual (2:00 a. m. a 2:00 a. m.)
const VIGENTE = `(p.estado IN ('por_recoger', 'en_camino') OR jornada_de(coalesce(p.cerrado_en, p.creado)) = jornada_de(now()))`;

// Despacho: modo (recogida | entrega) y la columna del territorio que toca (del comercio o del destino)
function despachoDe(url) {
  const modo = url.searchParams.get('modo') === 'recogida' ? 'recogida' : 'entrega';
  const capa = url.searchParams.get('capa') === 'upz' ? 'upz' : 'localidad';
  return { modo, capa, col: `${modo === 'recogida' ? 'c' : 'p'}.${capa === 'upz' ? 'upz_id' : 'localidad_id'}` };
}


// ---------- Métricas por periodo (Cuentas del admin) ----------
//  dia = la jornada de hoy (2:00 a. m. a 2:00 a. m.); los demás, hacia atrás desde ahora; historico = todo.
const PERIODOS = { dia: 1, semana: 7, mes: 30, '6m': 182, ano: 365, historico: null };
const periodoDe = (url) => (url.searchParams.get('periodo') in PERIODOS ? url.searchParams.get('periodo') : 'dia');
const enPeriodo = (col, per) => (per === 'dia' ? `jornada_de(${col}) = jornada_de(now())` : PERIODOS[per] ? `${col} >= now() - interval '${PERIODOS[per]} days'` : 'true');
const unPedido = (id) => uno(`SELECT ${CAMPOS} ${DESDE} WHERE p.id = $1`, [id]);
// Para el repartidor: además, qué parte le toca (recoger, entregar o las dos)
const unPedidoRep = (id, uid) => uno(`SELECT ${CAMPOS}, (p.repartidor_recoge_id = $2) AS me_toca_recoger, (p.repartidor_entrega_id = $2) AS me_toca_entregar ${DESDE} WHERE p.id = $1`, [id, uid]);

// Datos del destinatario que escribe el comercio
function revisarDestino(b) {
  const campos = {};
  const nombre = texto(b.destinatario_nombre, 2, 80); if (!nombre) campos.nombre = 'Escribe el nombre de quien recibe';
  const tel = digitos(b.destinatario_telefono); if (!re.celular.test(tel)) campos.telefono = 'Celular de 10 dígitos que empiece por 3';
  const direccion = texto(b.direccion, 5, 120); if (!direccion) campos.direccion = 'Escribe la dirección de entrega';
  const municipio = texto(b.municipio, 0, 40);
  const notas = texto(b.notas, 0, 300);
  const cobro = b.cobro === '' || b.cobro == null ? 0 : Number(String(b.cobro).replace(/[^\d]/g, ''));
  if (!Number.isFinite(cobro) || cobro < 0 || cobro > 20000000) campos.cobro = 'Valor no válido';
  return { d: { nombre, tel, direccion, municipio, notas: notas || null, cobro }, campos };
}

// Dirección → tarifa (la más alta entre el área del comercio y la del destino) y localidad/UPZ del destino
async function cotizar(comercioId, direccion, municipio) {
  const punto = await geo.ubicar(direccion, municipio);
  const lugar = await geo.ubicarEnArea(punto);
  const t = await uno('SELECT tarifa_envio($1, $2, $3)::float AS tarifa', [comercioId, punto.lat, punto.lon]);
  return { lugar, tarifa: t.tarifa, formateada: punto.formateada };
}

module.exports = [
  // ================= COMERCIO =================
  ['POST', /^\/api\/comercio\/cotizar$/, async ({ req, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const direccion = texto(cuerpo.direccion, 5, 120);
    if (!direccion) throw falla(422, 'Escribe la dirección', { campos: { direccion: 'Escribe la dirección de entrega' } });
    const c = await cotizar(u.id, direccion, texto(cuerpo.municipio, 0, 40));
    return { tarifa: c.tarifa, area: c.lugar.area.nombre, direccion_encontrada: c.formateada };
  }],
  ['GET', /^\/api\/comercio\/pedidos$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'comercio');
    return { pedidos: await todos(`SELECT ${CAMPOS} ${DESDE} WHERE p.comercio_id = $1 AND (${VIGENTE} OR p.creado > now() - interval '7 days') ORDER BY p.creado DESC LIMIT 300`, [u.id]) };
  }],
  ['POST', /^\/api\/comercio\/pedidos$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const { d, campos } = revisarDestino(cuerpo);
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    const c = await cotizar(u.id, d.direccion, d.municipio);
    // Entra sin repartidores: el admin reparte el día por localidad o UPZ
    const r = await tx(u.id, ip, (cx) => cx.query(
      `INSERT INTO pedidos (comercio_id, destinatario_nombre, destinatario_telefono, direccion, notas, cobro, tarifa, localidad_id, upz_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [u.id, d.nombre, d.tel, (d.municipio ? `${d.direccion}, ${d.municipio}` : d.direccion).slice(0, 120), d.notas, d.cobro,
        c.tarifa, c.lugar.localidad_id, c.lugar.upz_id]));
    return { estado: 201, cuerpo: await unPedido(r.rows[0].id) };
  }],
  // Cancelar: solo mientras está por recoger (la base no deja otro paso)
  ['POST', /^\/api\/comercio\/pedidos\/([0-9a-f-]{36})\/cancelar$/, async ({ req, ip, params }) => {
    const u = await sesion.exigir(req, 'comercio');
    const r = await tx(u.id, ip, (c) => c.query(`UPDATE pedidos SET estado = 'cancelado' WHERE id = $1 AND comercio_id = $2 AND estado = 'por_recoger'`, [params[0], u.id]));
    if (!r.rowCount) throw falla(409, 'Ese pedido ya no se puede cancelar: el repartidor ya lo recogió');
    return unPedido(params[0]);
  }],

  // ================= REPARTIDOR =================
  ['GET', /^\/api\/repartidor\/pedidos$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'repartidor');
    return { pedidos: await todos(
      `SELECT ${CAMPOS}, (p.repartidor_recoge_id = $1) AS me_toca_recoger, (p.repartidor_entrega_id = $1) AS me_toca_entregar
         ${DESDE}
        WHERE (p.repartidor_recoge_id = $1 OR p.repartidor_entrega_id = $1) AND ${VIGENTE}
        ORDER BY p.estado = 'por_recoger' DESC, p.creado`, [u.id]) };
  }],
  // Cambiar estado: el que recoge lo pone en camino; el que entrega lo cierra (entregado / no entregado con motivo)
  ['POST', /^\/api\/repartidor\/pedidos\/([0-9a-f-]{36})\/estado$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const p = await uno('SELECT codigo, estado, repartidor_recoge_id, repartidor_entrega_id FROM pedidos WHERE id = $1', [params[0]]);
    if (!p || (p.repartidor_recoge_id !== u.id && p.repartidor_entrega_id !== u.id)) throw falla(404, 'No tienes ese pedido');
    const nuevo = cuerpo.estado;
    if (nuevo === 'en_camino' && p.repartidor_recoge_id !== u.id) throw falla(403, 'Este pedido lo recoge otro repartidor');
    if (['entregado', 'no_entregado'].includes(nuevo) && p.repartidor_entrega_id !== u.id) throw falla(403, 'Este pedido lo entrega otro repartidor');
    if (!['en_camino', 'entregado', 'no_entregado'].includes(nuevo)) throw falla(422, 'Estado no válido');
    let motivo = null, nota = null;
    if (nuevo === 'no_entregado') {
      motivo = MOTIVOS.includes(cuerpo.motivo) ? cuerpo.motivo : null;
      nota = texto(cuerpo.nota, 0, 300) || null;
      if (!motivo) throw falla(422, 'Elige el motivo', { campos: { motivo: 'Elige por qué no se entregó' } });
      if (motivo === 'otro' && !nota) throw falla(422, 'Explica el motivo', { campos: { nota: 'Cuéntanos qué pasó' } });
    }
    await tx(u.id, ip, async (c) => {
      await c.query('UPDATE pedidos SET estado = $2 WHERE id = $1', [params[0], nuevo]);
      if (motivo) await c.query('INSERT INTO pedido_eventos (pedido_id, usuario_id, motivo, nota) VALUES ($1, $2, $3, $4)', [params[0], u.id, motivo, nota]);
    });
    return unPedidoRep(params[0], u.id);
  }],
  // Novedad sin cerrar el pedido (un intento fallido, reprogramado…): queda en el historial y el pedido sigue en camino
  ['POST', /^\/api\/repartidor\/pedidos\/([0-9a-f-]{36})\/novedad$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const p = await uno('SELECT 1 FROM pedidos WHERE id = $1 AND $2 IN (repartidor_recoge_id, repartidor_entrega_id)', [params[0], u.id]);
    if (!p) throw falla(404, 'No tienes ese pedido');
    const motivo = MOTIVOS.includes(cuerpo.motivo) ? cuerpo.motivo : null, nota = texto(cuerpo.nota, 0, 300) || null;
    if (!motivo) throw falla(422, 'Elige el motivo');
    if (motivo === 'otro' && !nota) throw falla(422, 'Explica el motivo', { campos: { nota: 'Cuéntanos qué pasó' } });
    await tx(u.id, ip, (c) => c.query('INSERT INTO pedido_eventos (pedido_id, usuario_id, motivo, nota) VALUES ($1, $2, $3, $4)', [params[0], u.id, motivo, nota]));
    return unPedidoRep(params[0], u.id);
  }],

  // ================= ADMIN =================
  ['GET', /^\/api\/admin\/pedidos$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { pedidos: await todos(`SELECT ${CAMPOS} ${DESDE} WHERE ${VIGENTE} ORDER BY p.creado DESC LIMIT 1000`) };
  }],
  // Métricas de repartidores y comercios en un periodo (todo calculado en la base)
  ['GET', /^\/api\/admin\/metricas$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const per = periodoDe(url);
    const repartidores = await todos(`
      SELECT r.usuario_id AS id,
        (SELECT count(*)::int FROM pedidos p WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado = 'entregado' AND ${enPeriodo('p.cerrado_en', per)}) AS entregados,
        (SELECT count(*)::int FROM pedidos p WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado = 'no_entregado' AND ${enPeriodo('p.cerrado_en', per)}) AS no_entregados,
        (SELECT count(*)::int FROM pedido_eventos ev WHERE ev.usuario_id = r.usuario_id AND ${enPeriodo('ev.ocurrido', per)}) AS novedades,
        (SELECT round(avg(extract(epoch FROM p.cerrado_en - p.en_camino_en) / 60))::int FROM pedidos p
           WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado = 'entregado' AND p.en_camino_en IS NOT NULL AND ${enPeriodo('p.cerrado_en', per)}) AS min_entrega,
        (SELECT round(avg(extract(epoch FROM p.en_camino_en - p.creado) / 60))::int FROM pedidos p
           WHERE p.repartidor_recoge_id = r.usuario_id AND p.en_camino_en IS NOT NULL AND ${enPeriodo('p.en_camino_en', per)}) AS min_recogida,
        -- efectividad a la primera: de lo que cerró, cuánto entregó sin ninguna novedad
        (SELECT round(100.0 * count(*) FILTER (WHERE p.estado = 'entregado' AND NOT EXISTS (SELECT 1 FROM pedido_eventos ev WHERE ev.pedido_id = p.id)) / nullif(count(*), 0))::int
           FROM pedidos p WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado IN ('entregado', 'no_entregado') AND ${enPeriodo('p.cerrado_en', per)}) AS primera_pct
      FROM repartidores r`);
    const dias = PERIODOS[per];
    const comercios = await todos(`
      SELECT c.id,
        count(p.id)::int AS pedidos,
        count(p.id) FILTER (WHERE p.estado = 'entregado')::int AS entregados,
        round(avg(p.cobro) FILTER (WHERE p.cobro > 0))::int AS cobro_prom,
        round(avg(p.tarifa))::int AS envio_prom,
        round(count(p.id)::numeric / greatest(1, ${dias ? `least(${dias}, ` : '('}(jornada_de(now()) - jornada_de(u.creado)) + 1)), 1)::float AS pedidos_dia,
        (SELECT count(*)::int FROM pedido_eventos ev JOIN pedidos q ON q.id = ev.pedido_id WHERE q.comercio_id = c.id AND ${enPeriodo('ev.ocurrido', per)}) AS novedades,
        -- % de sus pedidos cerrados que no se entregaron a la primera (no entregado o con alguna novedad)
        round(100.0 * count(p.id) FILTER (WHERE p.estado = 'no_entregado' OR (p.estado = 'entregado' AND EXISTS (SELECT 1 FROM pedido_eventos ev WHERE ev.pedido_id = p.id))) / nullif(count(p.id) FILTER (WHERE p.estado IN ('entregado', 'no_entregado')), 0))::int AS no_primera_pct,
        -- hora en que más pedidos registra (hora de Bogotá)
        (SELECT extract(hour FROM q.creado AT TIME ZONE 'America/Bogota')::int FROM pedidos q
           WHERE q.comercio_id = c.id AND q.estado <> 'cancelado' AND ${enPeriodo('q.creado', per)} GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS hora_pico
      FROM comercios c JOIN usuarios u ON u.id = c.id
      LEFT JOIN pedidos p ON p.comercio_id = c.id AND p.estado <> 'cancelado' AND ${enPeriodo('p.creado', per)}
      GROUP BY c.id, u.creado`);
    return { periodo: per, repartidores, comercios };
  }],
  // Las novedades detrás del número: las que reportó un repartidor, o las de los pedidos de un comercio
  ['GET', /^\/api\/admin\/metricas\/novedades$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const per = periodoDe(url), tipo = url.searchParams.get('tipo'), id = url.searchParams.get('id') || '';
    if (!['repartidor', 'comercio'].includes(tipo) || !/^[0-9a-f-]{36}$/.test(id)) throw falla(422, 'Falta a quién');
    const novedades = await todos(`
      SELECT ev.motivo, ev.nota, ev.ocurrido, uq.nombre AS reporta, uq.rol AS reporta_rol,
             p.codigo, p.estado, p.destinatario_nombre, p.direccion, uc.nombre AS comercio
      FROM pedido_eventos ev JOIN pedidos p ON p.id = ev.pedido_id JOIN usuarios uq ON uq.id = ev.usuario_id JOIN usuarios uc ON uc.id = p.comercio_id
      WHERE ${tipo === 'repartidor' ? 'ev.usuario_id = $1' : 'p.comercio_id = $1'} AND ${enPeriodo('ev.ocurrido', per)}
      ORDER BY ev.ocurrido DESC LIMIT 200`, [id]);
    return { novedades };
  }],
  // Pasar pedidos: los pedidos abiertos de un repartidor creados en una fecha (o un pedido por su guía)
  ['GET', /^\/api\/admin\/pedidos\/buscar$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const codigo = String(url.searchParams.get('codigo') || '').trim().toUpperCase();
    if (!/^[A-Z]{3}-[0-9]{1,7}$/.test(codigo)) throw falla(422, 'Escribe la guía, por ejemplo LOE-0001001');
    const [pre, num] = codigo.split('-');
    const p = await uno(`SELECT ${CAMPOS} ${DESDE} WHERE p.codigo = $1`, [`${pre}-${num.padStart(7, '0')}`]);
    if (!p) throw falla(404, 'No hay un pedido con esa guía');
    return p;
  }],
  // Soporte: cambiar quién recoge o quién entrega (mientras el pedido siga abierto)
  ['PATCH', /^\/api\/admin\/pedidos\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const cambios = {};   // '' o null = sin asignar
    for (const k of ['repartidor_recoge_id', 'repartidor_entrega_id']) if (k in cuerpo) cambios[k] = cuerpo[k] ? String(cuerpo[k]) : null;
    const cols = Object.keys(cambios);
    if (!cols.length) throw falla(422, 'Nada que cambiar');
    const r = await tx(u.id, ip, (c) => c.query(
      `UPDATE pedidos SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 AND estado IN ('por_recoger', 'en_camino')`,
      [params[0], ...cols.map((k) => cambios[k])]));
    if (!r.rowCount) throw falla(409, 'Ese pedido ya está cerrado');
    return unPedido(params[0]);
  }],
  // Soporte: liberar (cerrar) un pedido — cancelado, o no entregado con motivo
  ['POST', /^\/api\/admin\/pedidos\/([0-9a-f-]{36})\/estado$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const nuevo = cuerpo.estado;
    if (!['en_camino', 'entregado', 'no_entregado', 'cancelado'].includes(nuevo)) throw falla(422, 'Estado no válido');
    const motivo = MOTIVOS.includes(cuerpo.motivo) ? cuerpo.motivo : null, nota = texto(cuerpo.nota, 0, 300) || null;
    if (nuevo === 'no_entregado' && !motivo) throw falla(422, 'Elige el motivo');
    if (motivo === 'otro' && !nota) throw falla(422, 'Explica el motivo');
    await tx(u.id, ip, async (c) => {
      const r = await c.query('UPDATE pedidos SET estado = $2 WHERE id = $1', [params[0], nuevo]);
      if (!r.rowCount) throw falla(404, 'No existe ese pedido');
      if (motivo) await c.query('INSERT INTO pedido_eventos (pedido_id, usuario_id, motivo, nota) VALUES ($1, $2, $3, $4)', [params[0], u.id, motivo, nota]);
    });
    return unPedido(params[0]);
  }],

  // ================= DESPACHO DEL DÍA (admin) =================
  //  modo recogida: los pedidos por recoger, agrupados donde está el comercio. modo entrega: los pedidos
  //  abiertos, agrupados donde está el destino. capa: localidad o upz. periodo: para el calor del mapa.
  ['GET', /^\/api\/admin\/despacho$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const { modo, col } = despachoDe(url);
    const desde = { dia: "jornada_de(p.creado) = jornada_de(now())", semana: "p.creado > now() - interval '7 days'", mes: "p.creado > now() - interval '1 month'",
      semestre: "p.creado > now() - interval '6 months'", ano: "p.creado > now() - interval '1 year'", historico: 'true' }[url.searchParams.get('periodo')] || "jornada_de(p.creado) = jornada_de(now())";
    const abierto = modo === 'recogida' ? "p.estado = 'por_recoger'" : "p.estado IN ('por_recoger', 'en_camino')";
    const asignado = modo === 'recogida' ? 'p.repartidor_recoge_id' : 'p.repartidor_entrega_id';
    return { modo, conteos: await todos(
      `SELECT ${col} AS territorio_id, count(*) FILTER (WHERE ${desde})::int AS total,
              count(*) FILTER (WHERE ${abierto})::int AS abiertos,
              count(*) FILTER (WHERE ${abierto} AND ${asignado} IS NULL)::int AS sin_asignar
         FROM pedidos p JOIN comercios c ON c.id = p.comercio_id
        WHERE ${col} IS NOT NULL AND (${desde} OR ${abierto})
        GROUP BY 1`) };
  }],
  // Los pedidos abiertos de un territorio (o los que no tienen territorio, con territorio=ninguno)
  ['GET', /^\/api\/admin\/despacho\/pedidos$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const { modo, col } = despachoDe(url);
    const t = url.searchParams.get('territorio');
    const abierto = modo === 'recogida' ? "p.estado = 'por_recoger'" : "p.estado IN ('por_recoger', 'en_camino')";
    return { pedidos: await todos(
      `SELECT ${CAMPOS} ${DESDE} WHERE ${abierto} AND ${t === 'ninguno' ? `${col} IS NULL` : `${col} = $1`}
        ORDER BY ${modo === 'recogida' ? 'c.direccion' : 'p.direccion'}, p.creado`, t === 'ninguno' ? [] : [String(t || '')]) };
  }],
  // Asignar quién recoge o quién entrega, varios pedidos a la vez (null = quitar la asignación)
  ['POST', /^\/api\/admin\/despacho\/asignar$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const modo = cuerpo.modo === 'recogida' ? 'recogida' : cuerpo.modo === 'entrega' ? 'entrega' : null;
    const lista = Array.isArray(cuerpo.asignaciones) ? cuerpo.asignaciones : null;
    if (!modo || !lista || !lista.length || lista.length > 2000) throw falla(422, 'Asignaciones no válidas');
    const colRep = modo === 'recogida' ? 'repartidor_recoge_id' : 'repartidor_entrega_id';
    const abierto = modo === 'recogida' ? "estado = 'por_recoger'" : "estado IN ('por_recoger', 'en_camino')";
    const reps = [...new Set(lista.map((a) => a.repartidor_id).filter(Boolean))];
    if (reps.length) {
      const ok = await todos(`SELECT u.id FROM usuarios u JOIN repartidores r ON r.usuario_id = u.id WHERE u.id = ANY($1::uuid[]) AND u.estado = 'activo'`, [reps]);
      if (ok.length !== reps.length) throw falla(422, 'Algún repartidor no existe o no está activo');
    }
    const n = await tx(u.id, ip, async (c) => {
      let hechos = 0;
      for (const a of lista) {
        const r = await c.query(`UPDATE pedidos SET ${colRep} = $2 WHERE id = $1 AND ${abierto} AND ${colRep} IS DISTINCT FROM $2`, [String(a.pedido_id), a.repartidor_id || null]);
        hechos += r.rowCount;
      }
      return hechos;
    });
    return { ok: true, asignados: n };
  }],
];
