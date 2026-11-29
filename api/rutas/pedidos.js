// LoEntrego · API — pedidos
//  Comercio:   cotiza y crea pedidos (la dirección se ubica con Google; tarifa y repartidores los pone el sistema),
//              ve los suyos y cancela los que aún no se han recogido.
//  Repartidor: ve lo que tiene que recoger y entregar, lo pone en camino, lo entrega o reporta una novedad.
//  Admin:      ve todos los pedidos, los reasigna y los libera (soporte).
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
  p.cobro::float AS cobro, p.tarifa::float AS tarifa, p.fuera_de_zona, p.creado, p.en_camino_en, p.cerrado_en,
  p.comercio_id, uc.nombre AS comercio, c.direccion AS comercio_direccion, c.detalle AS comercio_detalle, uc.celular AS comercio_celular,
  p.repartidor_recoge_id, ur.nombre AS repartidor_recoge, p.repartidor_entrega_id, ue.nombre AS repartidor_entrega, ue.celular AS repartidor_entrega_celular,
  (SELECT json_build_object('motivo', ev.motivo, 'nota', ev.nota, 'ocurrido', ev.ocurrido)
     FROM pedido_eventos ev WHERE ev.pedido_id = p.id ORDER BY ev.ocurrido DESC LIMIT 1) AS novedad,
  (SELECT count(*)::int FROM pedido_eventos ev WHERE ev.pedido_id = p.id) AS novedades`;
const DESDE = `
  FROM pedidos p JOIN comercios c ON c.id = p.comercio_id JOIN usuarios uc ON uc.id = c.id
  JOIN usuarios ur ON ur.id = p.repartidor_recoge_id JOIN usuarios ue ON ue.id = p.repartidor_entrega_id`;
// Lo vigente: lo abierto, más lo cerrado en la jornada actual (2:00 a. m. a 2:00 a. m.)
const VIGENTE = `(p.estado IN ('por_recoger', 'en_camino') OR jornada_de(coalesce(p.cerrado_en, p.creado)) = jornada_de(now()))`;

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

// Dirección → repartidor que entrega, zona y tarifa (la más alta entre el área del comercio y la del destino)
async function cotizar(comercioId, direccion, municipio) {
  const punto = await geo.ubicar(direccion, municipio);
  const zona = await geo.zonaDe(punto);
  const t = await uno('SELECT tarifa_envio($1, $2, $3)::float AS tarifa', [comercioId, punto.lat, punto.lon]);
  return { zona, tarifa: t.tarifa, formateada: punto.formateada };
}

module.exports = [
  // ================= COMERCIO =================
  ['POST', /^\/api\/comercio\/cotizar$/, async ({ req, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const direccion = texto(cuerpo.direccion, 5, 120);
    if (!direccion) throw falla(422, 'Escribe la dirección', { campos: { direccion: 'Escribe la dirección de entrega' } });
    const c = await cotizar(u.id, direccion, texto(cuerpo.municipio, 0, 40));
    return { tarifa: c.tarifa, zona: c.zona.nombre, fuera_de_zona: !c.zona.dentro, direccion_encontrada: c.formateada };
  }],
  ['GET', /^\/api\/comercio\/pedidos$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'comercio');
    return { pedidos: await todos(`SELECT ${CAMPOS} ${DESDE} WHERE p.comercio_id = $1 AND (${VIGENTE} OR p.creado > now() - interval '7 days') ORDER BY p.creado DESC LIMIT 300`, [u.id]) };
  }],
  ['POST', /^\/api\/comercio\/pedidos$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const { d, campos } = revisarDestino(cuerpo);
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    const recoge = await uno('SELECT z.repartidor_id FROM comercios c JOIN zonas z ON z.id = c.zona_id WHERE c.id = $1', [u.id]);
    if (!recoge) throw falla(409, 'Tu comercio no tiene zona asignada. Escríbenos.');
    const c = await cotizar(u.id, d.direccion, d.municipio);
    const r = await tx(u.id, ip, (cx) => cx.query(
      `INSERT INTO pedidos (comercio_id, repartidor_recoge_id, repartidor_entrega_id, destinatario_nombre, destinatario_telefono,
                            direccion, notas, cobro, tarifa, fuera_de_zona)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [u.id, recoge.repartidor_id, c.zona.repartidor_id, d.nombre, d.tel,
        (d.municipio ? `${d.direccion}, ${d.municipio}` : d.direccion).slice(0, 120), d.notas, d.cobro, c.tarifa, !c.zona.dentro]));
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
  // Soporte: cambiar quién recoge o quién entrega (mientras el pedido siga abierto)
  ['PATCH', /^\/api\/admin\/pedidos\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const cambios = {};
    if (cuerpo.repartidor_recoge_id) cambios.repartidor_recoge_id = String(cuerpo.repartidor_recoge_id);
    if (cuerpo.repartidor_entrega_id) cambios.repartidor_entrega_id = String(cuerpo.repartidor_entrega_id);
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
];
