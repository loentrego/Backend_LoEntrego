// LoEntrego · API — pedidos
//  Cadena de custodia (cada paso lo confirma quien recibe, escaneando el código del repartidor):
//    comercio → recogido · bodega → en_bodega · bodega → en_reparto · repartidor → entregado o devolucion
//    (novedad: suma un reintento) · bodega recibe las devoluciones → en_bodega (vuelven a enrutarse).
//  Comercio:   cotiza y crea pedidos, ve los suyos, cancela los que no se han recogido y entrega al repartidor.
//  Repartidor: ve su código y sus pedidos por fase; entrega o reporta la novedad (y la deshace si aparece el cliente).
//              En la fase de entrega (sin recogidas pendientes) escanea la guía de cada paquete en bodega: el pedido
//              queda a su nombre y en reparto, y los entrega en el orden en que los escaneó.
//  Bodega:     un admin escanea al repartidor y con un toque recibe, entrega o recibe devoluciones.
//  Admin:      reparte las recogidas del día (despacho por localidad o UPZ), ve todos los pedidos y los libera (soporte).
//              Las entregas ya no las asigna nadie: se las toma el repartidor escaneando.
//  Las reglas de fondo (orden de estados, qué se puede editar, comercio activo) las impone la base.
'use strict';
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla, re, texto, digitos } = require('../http');
const geo = require('../geo');
const carnet = require('../carnet');
const { generarGuias, generarHojas } = require('../../guias/etiqueta-pdf');
const fotos = require('../fotos');

const MOTIVOS = ['no_contesta', 'ausente', 'direccion_errada', 'rechazado', 'reprogramado', 'no_se_pudo_recoger', 'otro'];
// Lo que ven las pantallas de un pedido (sin coordenadas: no existen)
const CAMPOS = `
  p.id, p.codigo, s.codigo AS solicitud, p.estado, p.destinatario_nombre, p.destinatario_telefono, p.direccion, p.notas,
  p.cobro::float AS cobro, p.tarifa::float AS tarifa, p.creado, p.en_camino_en, p.cerrado_en, p.entrega_asignado_en, p.recogido_en, p.en_bodega_en, p.reintentos,
  jornada_de(p.creado)::text AS jornada, coalesce(p.fecha_entrega, jornada_de(p.creado) + 1)::text AS fecha_entrega, (jornada_de(p.creado) = jornada_de(now())) AS de_hoy,
  (p.cerrado_en IS NOT NULL AND jornada_de(p.cerrado_en) = jornada_de(now())) AS cerrado_hoy, jornada_de(now())::text AS hoy,
  p.localidad_id, tl.nombre AS localidad, p.upz_id, tu.nombre AS upz,
  c.localidad_id AS comercio_localidad_id, c.upz_id AS comercio_upz_id,
  p.comercio_id, uc.nombre AS comercio, c.direccion AS comercio_direccion, c.detalle AS comercio_detalle, uc.celular AS comercio_celular,
  p.repartidor_recoge_id, ur.nombre AS repartidor_recoge, p.repartidor_entrega_id, ue.nombre AS repartidor_entrega, ue.celular AS repartidor_entrega_celular,
  (SELECT json_build_object('motivo', ev.motivo, 'nota', ev.nota, 'ocurrido', ev.ocurrido)
     FROM pedido_eventos ev WHERE ev.pedido_id = p.id ORDER BY ev.ocurrido DESC LIMIT 1) AS novedad,
  (SELECT count(*)::int FROM pedido_eventos ev WHERE ev.pedido_id = p.id) AS novedades,
  ep.metodo_pago, ep.efectivo_recibido::float AS efectivo_recibido, (ep.foto_lugar IS NOT NULL) AS foto_lugar, (ep.foto_persona IS NOT NULL) AS foto_persona, (ep.foto_pago IS NOT NULL) AS foto_pago`;
const DESDE = `
  FROM pedidos p JOIN comercios c ON c.id = p.comercio_id JOIN usuarios uc ON uc.id = c.id
  JOIN solicitudes s ON s.id = p.solicitud_id   -- número de solicitud: los pedidos del comercio en esa jornada
  LEFT JOIN usuarios ur ON ur.id = p.repartidor_recoge_id LEFT JOIN usuarios ue ON ue.id = p.repartidor_entrega_id
  LEFT JOIN territorios tl ON tl.id = p.localidad_id LEFT JOIN territorios tu ON tu.id = p.upz_id
  LEFT JOIN entrega_pruebas ep ON ep.pedido_id = p.id`;
// Lo vigente: lo abierto, más lo cerrado en la jornada actual (2:00 a. m. a 2:00 a. m.)
const ABIERTOS = "('por_recoger', 'recogido', 'en_bodega', 'en_reparto', 'devolucion')";
const VIGENTE = `(p.estado IN ${ABIERTOS} OR jornada_de(coalesce(p.cerrado_en, p.creado)) = jornada_de(now()))`;
// Despacho: qué está abierto para asignar en cada modo. Entrega: lo que aún no sale a reparto (la bolsa de bodega).
const ABIERTO_RECOGIDA = "estado = 'por_recoger'";
const ABIERTO_ENTREGA = "estado IN ('por_recoger', 'recogido', 'en_bodega')";
// Lo que el admin ve en el despacho de entregas (solo ver): también lo que ya va en reparto o en devolución
const VER_ENTREGA = "estado IN ('por_recoger', 'recogido', 'en_bodega', 'en_reparto', 'devolucion')";
// Guía: 10 dígitos, el último de verificación (Luhn). Un número mal digitado no abre otro pedido.
const guiaValida = (g) => /^[0-9]{10}$/.test(g) && [...g.slice(0, 9)].reverse().reduce((s, c, i) => { let d = Number(c); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } return s + d; }, 0) % 10 === (10 - Number(g[9])) % 10;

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
// Todo se mide en jornadas completas (2:00 a. m. a 2:00 a. m., Bogotá): "semana" = las últimas 7 jornadas contando la de hoy.
//  Así hoy, semana, mes… nunca parten una jornada por la mitad ni cambian según la hora a la que se consulte.
const enPeriodo = (col, per) => (PERIODOS[per] ? `jornada_de(${col}) > jornada_de(now()) - ${PERIODOS[per]}` : 'true');
const unPedido = (id) => uno(`SELECT ${CAMPOS} ${DESDE} WHERE p.id = $1`, [id]);
// Para el repartidor: además, qué parte le toca (recoger, entregar o las dos)
const unPedidoRep = (id, uid) => uno(`SELECT ${CAMPOS}, (p.repartidor_recoge_id = $2) AS me_toca_recoger, (p.repartidor_entrega_id = $2) AS me_toca_entregar ${DESDE} WHERE p.id = $1`, [id, uid]);

// ---------- Guías en PDF ----------
//  fecha_entrega: la jornada siguiente a la de creación (la misma regla de la base).
const CAMPOS_GUIA = `p.codigo, p.estado, p.destinatario_nombre AS nombre, p.destinatario_telefono AS telefono, p.direccion, p.notas,
  p.cobro::float AS cobro, tl.nombre AS localidad, tl.municipio AS area, coalesce(p.fecha_entrega, jornada_de(p.creado) + 1)::text AS fecha_entrega`;
const DESDE_GUIA = 'FROM pedidos p LEFT JOIN territorios tl ON tl.id = p.localidad_id';
// "Soacha · Comuna 2 · Centro" → "Comuna 2 · Centro": el municipio ya va debajo en la etiqueta
// Sin localidad, el municipio sale del final de la dirección ("…, Soacha"), donde lo pone la API al crear el pedido
const paraGuia = (p) => ({ ...p, zona: String(p.localidad || '').replace(/^(Soacha|Funza) · /, ''),
  area: p.area || (/,\s*([^,]+)$/.exec(p.direccion) || [])[1] || '' });
const versionDe = (url) => (url.searchParams.get('version') === 'color' ? 'color' : 'tinta');   // tinta = blanco y negro
// 1 columna = una guía por página de 100 × 50 mm (térmica de etiquetas); 2 = hoja carta con dos columnas y líneas de corte
const columnasDe = (url) => (url.searchParams.get('columnas') === '1' ? 1 : 2);
const pdfGuias = (lista, url) => (columnasDe(url) === 1 ? generarGuias : generarHojas)(lista, { version: versionDe(url) });
const pdf = (cuerpo, nombre) => ({ estado: 200, cuerpo, cabeceras: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${nombre}"` } });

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
  // Lo del día: lo abierto (de cualquier fecha) y lo que se cerró en la jornada. Lo demás está en el historial.
  ['GET', /^\/api\/comercio\/pedidos$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'comercio');
    return { pedidos: await todos(`SELECT ${CAMPOS} ${DESDE} WHERE p.comercio_id = $1 AND ${VIGENTE} ORDER BY p.creado DESC, p.id DESC LIMIT 1000`, [u.id]) };
  }],
  // Historial: todos los pedidos (en el estado que estén), del más nuevo al más viejo, de a 30.
  //  dia: AAAA-MM-DD, solo los creados en esa jornada · ver: entregados | fallidos · buscar: nombre, dirección o guía · despues_de: id del último que ya se mostró
  ['GET', /^\/api\/comercio\/historial$/, async ({ req, url }) => {
    const u = await sesion.exigir(req, 'comercio');
    const estados = { entregados: "('entregado')", fallidos: "('no_entregado', 'cancelado')" }[url.searchParams.get('ver')];
    const params = [u.id], cond = ['p.comercio_id = $1'];
    if (estados) cond.push(`p.estado IN ${estados}`);
    const buscar = String(url.searchParams.get('buscar') || '').trim().slice(0, 60);
    if (buscar) {
      // Sin tildes ni mayúsculas; la guía se puede escribir con espacios (100 000 0008)
      const plano = (s) => `translate(lower(${s}), 'áéíóúüñ', 'aeiouun')`;
      params.push(buscar);
      const o = [`strpos(${plano("p.destinatario_nombre || ' ' || p.direccion")}, ${plano('$2::text')}) > 0`];
      if (/^[\d\s]{3,}$/.test(buscar)) { params.push(digitos(buscar)); o.push('strpos(p.codigo, $3::text) > 0'); }
      cond.push(`(${o.join(' OR ')})`);
    }
    const dia = url.searchParams.get('dia') || '';
    if (dia) {
      const f = new Date(`${dia}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || Number.isNaN(+f) || f.toISOString().slice(0, 10) !== dia) throw falla(422, 'Esa fecha no es válida');
      params.push(dia); cond.push(`jornada_de(p.creado) = $${params.length}::date`);
    }
    const desde = url.searchParams.get('despues_de') || '';
    if (/^[0-9a-f-]{36}$/.test(desde)) {
      params.push(desde);
      cond.push(`(p.creado, p.id) < (SELECT x.creado, x.id FROM pedidos x WHERE x.id = $${params.length}::uuid AND x.comercio_id = $1)`);
    }
    const filas = await todos(`SELECT ${CAMPOS} ${DESDE} WHERE ${cond.join(' AND ')} ORDER BY p.creado DESC, p.id DESC LIMIT 31`, params);
    return { pedidos: filas.slice(0, 30), hay_mas: filas.length > 30 };
  }],
  ['POST', /^\/api\/comercio\/pedidos$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const { d, campos } = revisarDestino(cuerpo);
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    // Fecha de entrega: opcional, desde mañana hasta 30 días (vacía = la jornada siguiente)
    let fecha = null;
    if (cuerpo.fecha_entrega) {
      fecha = String(cuerpo.fecha_entrega);
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(fecha) && new Date(`${fecha}T00:00:00Z`).toISOString().slice(0, 10) === fecha;
      const r = ok && await uno(`SELECT $1::date BETWEEN jornada_de(now()) + 1 AND jornada_de(now()) + 30 AS dentro`, [fecha]);
      if (!r?.dentro) throw falla(422, 'Revisa los campos marcados', { campos: { fecha_entrega: 'Elige un día entre mañana y los próximos 30 días' } });
    }
    const c = await cotizar(u.id, d.direccion, d.municipio);
    // Entra sin repartidores: el admin reparte el día por localidad o UPZ
    const r = await tx(u.id, ip, (cx) => cx.query(
      `INSERT INTO pedidos (comercio_id, destinatario_nombre, destinatario_telefono, direccion, notas, cobro, tarifa, localidad_id, upz_id, fecha_entrega)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [u.id, d.nombre, d.tel, (d.municipio ? `${d.direccion}, ${d.municipio}` : d.direccion).slice(0, 120), d.notas, d.cobro,
        c.tarifa, c.lugar.localidad_id, c.lugar.upz_id, fecha]));
    return { estado: 201, cuerpo: await unPedido(r.rows[0].id) };
  }],
  // Calendario del historial: cuántos pedidos creó en cada día del mes (mes: AAAA-MM)
  ['GET', /^\/api\/comercio\/historial\/dias$/, async ({ req, url }) => {
    const u = await sesion.exigir(req, 'comercio');
    const mes = url.searchParams.get('mes') || '';
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(mes)) throw falla(422, 'Ese mes no es válido');
    const filas = await todos(`SELECT jornada_de(p.creado)::text AS dia, count(*)::int AS n FROM pedidos p
      WHERE p.comercio_id = $1 AND p.creado >= ($2::date::timestamp AT TIME ZONE 'America/Bogota')
        AND p.creado < (($2::date + interval '1 month 1 day') AT TIME ZONE 'America/Bogota')
        AND date_trunc('month', jornada_de(p.creado)::timestamp) = $2::date GROUP BY 1`, [u.id, `${mes}-01`]);
    return { mes, dias: Object.fromEntries(filas.map((f) => [f.dia, f.n])) };
  }],
  // La guía de un pedido: etiqueta de 10 × 5 cm
  ['GET', /^\/api\/comercio\/pedidos\/([0-9a-f-]{36})\/guia$/, async ({ req, url, params }) => {
    const u = await sesion.exigir(req, 'comercio');
    const p = await uno(`SELECT ${CAMPOS_GUIA} ${DESDE_GUIA} WHERE p.id = $1 AND p.comercio_id = $2`, [params[0], u.id]);
    if (!p) throw falla(404, 'No tienes ese pedido');
    if (p.estado === 'cancelado') throw falla(409, 'Ese pedido está cancelado: no tiene guía');
    return pdf(await pdfGuias([paraGuia(p)], url), `guia-${p.codigo}.pdf`);
  }],
  // Todas las guías de la jornada en hojas carta, con líneas de corte
  ['GET', /^\/api\/comercio\/guias$/, async ({ req, url }) => {
    const u = await sesion.exigir(req, 'comercio');
    const lista = await todos(`SELECT ${CAMPOS_GUIA}, jornada_de(now())::text AS jornada ${DESDE_GUIA}
      WHERE p.comercio_id = $1 AND p.estado <> 'cancelado' AND jornada_de(p.creado) = jornada_de(now()) ORDER BY p.codigo`, [u.id]);
    if (!lista.length) throw falla(404, 'Hoy no has creado pedidos: no hay guías para descargar');
    return pdf(await pdfGuias(lista.map(paraGuia), url), `guias-${lista[0].jornada}.pdf`);
  }],
  // Editar: nombre, celular y notas de quien recibe, solo mientras está por recoger. La dirección no se edita.
  ['PATCH', /^\/api\/comercio\/pedidos\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const p = await uno('SELECT estado, direccion FROM pedidos WHERE id = $1 AND comercio_id = $2', [params[0], u.id]);
    if (!p) throw falla(404, 'No tienes ese pedido');
    if (p.estado !== 'por_recoger') throw falla(409, 'Ese pedido ya lo recogieron: ya no se puede editar');
    const cambios = {}, campos = {};
    if ('destinatario_nombre' in cuerpo) {
      const v = texto(cuerpo.destinatario_nombre, 2, 80);
      if (v) cambios.destinatario_nombre = v; else campos.nombre = 'Escribe el nombre de quien recibe';
    }
    if ('destinatario_telefono' in cuerpo) {
      const v = digitos(cuerpo.destinatario_telefono);
      if (re.celular.test(v)) cambios.destinatario_telefono = v; else campos.telefono = 'Celular de 10 dígitos que empiece por 3';
    }
    if ('notas' in cuerpo) {
      const v = String(cuerpo.notas ?? '').trim();
      if (v.length <= 300) cambios.notas = v || null; else campos.notas = 'Máximo 300 caracteres';
    }
    // La dirección no la cambia el comercio: fija la tarifa, la zona y la ruta. Si está mal, se cancela y se crea de nuevo.
    if ('direccion' in cuerpo || 'municipio' in cuerpo) throw falla(409, 'La dirección no se puede cambiar: si está mal, cancela el pedido y créalo de nuevo');
    if (Object.keys(campos).length) throw falla(422, 'Revisa los campos marcados', { campos });
    const cols = Object.keys(cambios);
    if (!cols.length) return unPedido(params[0]);
    const r = await tx(u.id, ip, (c) => c.query(
      `UPDATE pedidos SET ${cols.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND comercio_id = $2 AND estado = 'por_recoger'`,
      [params[0], u.id, ...cols.map((k) => cambios[k])]));
    if (!r.rowCount) throw falla(409, 'Ese pedido ya lo recogieron: ya no se puede editar');
    return unPedido(params[0]);
  }],
  // Cancelar: solo mientras está por recoger (la base no deja otro paso)
  ['POST', /^\/api\/comercio\/pedidos\/([0-9a-f-]{36})\/cancelar$/, async ({ req, ip, params }) => {
    const u = await sesion.exigir(req, 'comercio');
    const r = await tx(u.id, ip, (c) => c.query(`UPDATE pedidos SET estado = 'cancelado' WHERE id = $1 AND comercio_id = $2 AND estado = 'por_recoger'`, [params[0], u.id]));
    if (!r.rowCount) throw falla(409, 'Ese pedido ya no se puede cancelar: el repartidor ya lo recogió');
    return unPedido(params[0]);
  }],

  // Entregar al repartidor: el comercio escanea su código (6 dígitos que cambian; o los digita) y ve qué entregarle.
  // El código se busca solo entre los repartidores que tienen recogidas en este comercio. Queda un pase de 20 min
  // para confirmar con calma; se entregan exactamente los pedidos que el comercio vio.
  ['GET', /^\/api\/comercio\/repartidor$/, async ({ req, url }) => {
    const u = await sesion.exigir(req, 'comercio');
    const cand = (await todos(`SELECT DISTINCT repartidor_recoge_id AS id FROM pedidos
      WHERE comercio_id = $1 AND estado = 'por_recoger' AND repartidor_recoge_id IS NOT NULL`, [u.id])).map((x) => x.id);
    const r = await carnet.verificar({ codigo: url.searchParams.get('codigo'), pase: url.searchParams.get('pase') }, { quien: u.id, candidatos: cand });
    const pedidos = await todos(`SELECT p.id, p.codigo, s.codigo AS solicitud, p.destinatario_nombre, p.direccion, p.cobro::float AS cobro, tl.nombre AS localidad
      FROM pedidos p JOIN solicitudes s ON s.id = p.solicitud_id LEFT JOIN territorios tl ON tl.id = p.localidad_id
      WHERE p.comercio_id = $1 AND p.repartidor_recoge_id = $2 AND p.estado = 'por_recoger' ORDER BY p.codigo`, [u.id, r.id]);
    return { repartidor: { nombre: r.nombre }, pase: r.pase, pase_min: carnet.PASE_MIN, pedidos };
  }],
  ['POST', /^\/api\/comercio\/entregar$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'comercio');
    const r = await carnet.verificar({ codigo: cuerpo.codigo, pase: cuerpo.pase }, { quien: u.id,
      candidatos: (await todos(`SELECT DISTINCT repartidor_recoge_id AS id FROM pedidos WHERE comercio_id = $1 AND estado = 'por_recoger' AND repartidor_recoge_id IS NOT NULL`, [u.id])).map((x) => x.id) });
    const ids = Array.isArray(cuerpo.ids) ? cuerpo.ids.filter((x) => /^[0-9a-f-]{36}$/.test(x)) : null;
    const n = await tx(u.id, ip, async (c) => (await c.query(
      `UPDATE pedidos SET estado = 'recogido' WHERE comercio_id = $1 AND repartidor_recoge_id = $2 AND estado = 'por_recoger'
         ${ids ? 'AND id = ANY($3::uuid[])' : ''}`, ids ? [u.id, r.id, ids] : [u.id, r.id])).rowCount);
    if (!n) throw falla(409, `${r.nombre} ya no tiene esos pedidos por recoger`);
    return { ok: true, entregados: n, repartidor: { nombre: r.nombre } };
  }],

  // ================= REPARTIDOR =================
  // Su código: la app lo calcula sola cada 30 s con este secreto (solo se le entrega a él)
  ['GET', /^\/api\/repartidor\/carnet$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const r = await uno('SELECT documento, encode(carnet_secreto, \'hex\') AS secreto FROM repartidores WHERE usuario_id = $1', [u.id]);
    return { nombre: u.nombre, secreto: r.secreto, paso: carnet.PASO, digitos: carnet.DIGITOS };
  }],
  ['GET', /^\/api\/repartidor\/pedidos$/, async ({ req }) => {
    const u = await sesion.exigir(req, 'repartidor');
    return { pedidos: await todos(
      `SELECT ${CAMPOS}, (p.repartidor_recoge_id = $1) AS me_toca_recoger, (p.repartidor_entrega_id = $1) AS me_toca_entregar
         ${DESDE}
        WHERE (p.repartidor_recoge_id = $1 OR p.repartidor_entrega_id = $1) AND ${VIGENTE}
        ORDER BY array_position(ARRAY['en_reparto', 'devolucion', 'por_recoger', 'recogido', 'en_bodega', 'entregado', 'no_entregado', 'cancelado']::estado_pedido[], p.estado),
                 p.entrega_asignado_en NULLS LAST, p.creado`, [u.id]) };
  }],
  // Fase de entrega: escanea la guía del paquete en bodega y se lo toma (queda a su nombre y en reparto).
  //  · No se puede mientras tenga recogidas pendientes (por recoger o recogido sin llevar a bodega).
  //  · Solo pedidos en bodega sin repartidor de entrega (o ya suyos). El orden de escaneo es el orden de su ruta.
  ['POST', /^\/api\/repartidor\/tomar$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const codigo = String(cuerpo.codigo || '').replace(/\D/g, '');
    if (codigo.length !== 10) throw falla(422, 'La guía tiene 10 números, por ejemplo 100 000 0008');
    if (!guiaValida(codigo)) throw falla(422, 'Esa guía no existe: revisa el número');
    const rec = await uno(`SELECT count(*)::int AS n FROM pedidos WHERE repartidor_recoge_id = $1 AND estado IN ('por_recoger', 'recogido')`, [u.id]);
    if (rec.n) throw falla(409, `Primero termina tus recogidas: te ${rec.n === 1 ? 'falta 1 pedido' : `faltan ${rec.n} pedidos`} por recoger o llevar a bodega`);
    const p = await uno(`SELECT p.id, p.estado, p.repartidor_entrega_id, ue.nombre AS repartidor_entrega
      FROM pedidos p LEFT JOIN usuarios ue ON ue.id = p.repartidor_entrega_id WHERE p.codigo = $1`, [codigo]);
    if (!p) throw falla(404, 'No hay un pedido con esa guía');
    if (p.repartidor_entrega_id === u.id && ['en_reparto', 'devolucion'].includes(p.estado)) throw falla(409, 'Ese pedido ya está en tu ruta', { id: p.id });
    if (p.repartidor_entrega_id && p.repartidor_entrega_id !== u.id) throw falla(409, `Ese pedido ya lo tiene ${p.repartidor_entrega || 'otro repartidor'}`);
    // Un pedido con fecha de entrega programada para otro día no sale de la bodega antes de tiempo
    const prog = await uno(`SELECT (p.fecha_entrega > jornada_de(now())) AS antes, to_char(p.fecha_entrega, 'DD/MM') AS dia FROM pedidos p WHERE p.id = $1`, [p.id]);
    if (prog?.antes) throw falla(409, `Ese pedido es para entregar el ${prog.dia}: déjalo en la bodega hasta ese día`);
    if (p.estado !== 'en_bodega') {
      const txt = { por_recoger: 'todavía no lo han recogido', recogido: 'todavía no lo han recibido en bodega', entregado: 'ya fue entregado',
        no_entregado: 'ya se devolvió al comercio', cancelado: 'está cancelado' }[p.estado] || 'no está en bodega';
      throw falla(409, `Ese pedido ${txt}`);
    }
    const r = await tx(u.id, ip, (c) => c.query(
      `UPDATE pedidos SET repartidor_entrega_id = $2, estado = 'en_reparto'
        WHERE id = $1 AND estado = 'en_bodega' AND (repartidor_entrega_id IS NULL OR repartidor_entrega_id = $2)`, [p.id, u.id]));
    if (!r.rowCount) throw falla(409, 'Otro repartidor lo acaba de tomar');
    return unPedidoRep(p.id, u.id);
  }],
  // En reparto: entregado, o novedad (pasa a devolución y suma un reintento; vuelve a bodega).
  // Si el cliente aparece después, desde devolución se puede entregar (se descuenta el reintento).
  ['POST', /^\/api\/repartidor\/pedidos\/([0-9a-f-]{36})\/estado$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const p = await uno('SELECT codigo, estado, repartidor_entrega_id FROM pedidos WHERE id = $1', [params[0]]);
    if (!p || p.repartidor_entrega_id !== u.id) throw falla(404, 'No tienes ese pedido para entregar');
    const nuevo = cuerpo.estado === 'no_entregado' ? 'devolucion' : cuerpo.estado;   // la app vieja decía no_entregado
    if (!['entregado', 'devolucion'].includes(nuevo)) throw falla(422, 'Estado no válido');
    if (nuevo === 'entregado' && !['en_reparto', 'devolucion'].includes(p.estado)) throw falla(409, 'Ese pedido no está en reparto');
    if (nuevo === 'devolucion' && p.estado !== 'en_reparto') throw falla(409, 'Ese pedido no está en reparto');
    let motivo = null, nota = null, metodo = null, efectivo = null;
    if (nuevo === 'entregado') {
      // Prueba de entrega: foto del lugar y de quien recibe; si había que cobrar, foto del pago y cómo pagó
      const ep = await uno(`SELECT ep.foto_lugar, ep.foto_persona, ep.foto_pago, p.cobro::float AS cobro
        FROM pedidos p LEFT JOIN entrega_pruebas ep ON ep.pedido_id = p.id WHERE p.id = $1`, [params[0]]);
      const cobra = ep.cobro > 0;
      metodo = cobra ? (['efectivo', 'virtual'].includes(cuerpo.metodo_pago) ? cuerpo.metodo_pago : null) : 'ya_pagado';
      const faltan = [!ep.foto_lugar && 'la foto del lugar', !ep.foto_persona && 'la foto de quien recibe', cobra && !ep.foto_pago && 'la foto del pago', !metodo && 'cómo pagó'].filter(Boolean);
      if (faltan.length) throw falla(422, `Falta ${faltan.join(', ').replace(/, ([^,]*)$/, ' y $1')}`);
      // En efectivo: cuánto le dio el cliente (no puede ser menos de lo que había que cobrar)
      if (metodo === 'efectivo') {
        const rec = Number(cuerpo.efectivo_recibido);
        if (!Number.isFinite(rec) || rec <= 0) throw falla(422, 'Escribe cuánto efectivo te dio el cliente', { campos: { efectivo_recibido: 'Escribe cuánto recibiste' } });
        if (rec < ep.cobro) throw falla(422, `Falta plata: había que cobrar ${ep.cobro.toLocaleString('es-CO')}`, { campos: { efectivo_recibido: 'Es menos de lo que había que cobrar' } });
        if (rec > ep.cobro + 500000) throw falla(422, 'Revisa el valor: es mucho más de lo que había que cobrar', { campos: { efectivo_recibido: 'Revisa el valor' } });
        efectivo = Math.round(rec);
      }
    }
    if (nuevo === 'devolucion') {
      motivo = MOTIVOS.includes(cuerpo.motivo) ? cuerpo.motivo : null;
      nota = texto(cuerpo.nota, 0, 300) || null;
      if (!motivo) throw falla(422, 'Elige el motivo', { campos: { motivo: 'Elige por qué no se entregó' } });
      if (motivo === 'otro' && !nota) throw falla(422, 'Explica el motivo', { campos: { nota: 'Cuéntanos qué pasó' } });
    }
    await tx(u.id, ip, async (c) => {
      await c.query('UPDATE pedidos SET estado = $2 WHERE id = $1', [params[0], nuevo]);
      if (metodo) await c.query('UPDATE entrega_pruebas SET metodo_pago = $2, efectivo_recibido = $3, actualizado = now() WHERE pedido_id = $1', [params[0], metodo, efectivo]);
      if (motivo) await c.query('INSERT INTO pedido_eventos (pedido_id, usuario_id, motivo, nota) VALUES ($1, $2, $3, $4)', [params[0], u.id, motivo, nota]);
    });
    return unPedidoRep(params[0], u.id);
  }],
  // Prueba de entrega: sube una foto { tipo: lugar | persona | pago, imagen: 'data:image/jpeg;base64,…' }.
  //  La app la reduce antes de enviarla (unos 200 KB). Se puede volver a tomar: reemplaza la anterior.
  ['POST', /^\/api\/repartidor\/pedidos\/([0-9a-f-]{36})\/foto$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'repartidor');
    const p = await uno('SELECT estado, repartidor_entrega_id FROM pedidos WHERE id = $1', [params[0]]);
    if (!p || p.repartidor_entrega_id !== u.id) throw falla(404, 'No tienes ese pedido para entregar');
    if (!['en_reparto', 'devolucion'].includes(p.estado)) throw falla(409, 'Ese pedido no está en reparto');
    const tipo = fotos.TIPOS.includes(cuerpo.tipo) ? cuerpo.tipo : null;
    if (!tipo) throw falla(422, 'Tipo de foto no válido');
    const archivo = await fotos.guardar(params[0], tipo, cuerpo.imagen);
    const viejo = await tx(u.id, ip, async (c) => {
      const r = await c.query(`SELECT foto_${tipo} AS f FROM entrega_pruebas WHERE pedido_id = $1 FOR UPDATE`, [params[0]]);
      await c.query(`INSERT INTO entrega_pruebas (pedido_id, repartidor_id, foto_${tipo}) VALUES ($1, $2, $3)
        ON CONFLICT (pedido_id) DO UPDATE SET foto_${tipo} = EXCLUDED.foto_${tipo}, repartidor_id = EXCLUDED.repartidor_id, actualizado = now()`, [params[0], u.id, archivo]);
      return r.rows[0]?.f;
    });
    if (viejo && viejo !== archivo) fotos.borrar(viejo);
    return { ok: true, tipo };
  }],
  // Ver una foto de la entrega: el admin, el comercio dueño del pedido y el repartidor que lo entrega
  ['GET', /^\/api\/pedidos\/([0-9a-f-]{36})\/foto\/(lugar|persona|pago)$/, async ({ req, params }) => {
    const u = await sesion.exigir(req);
    const f = await uno(`SELECT ep.foto_lugar, ep.foto_persona, ep.foto_pago, p.comercio_id, p.repartidor_entrega_id
      FROM pedidos p JOIN entrega_pruebas ep ON ep.pedido_id = p.id WHERE p.id = $1`, [params[0]]);
    const puede = f && (u.rol === 'admin' || (u.rol === 'comercio' && f.comercio_id === u.id) || (u.rol === 'repartidor' && f.repartidor_entrega_id === u.id));
    const archivo = puede && f[`foto_${params[1]}`];
    if (!archivo) throw falla(404, 'No hay esa foto');
    return { estado: 200, cuerpo: await fotos.leer(archivo), cabeceras: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } };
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

  // ================= BODEGA (admin) =================
  //  Escanea al repartidor (o escribe sus 6 números, o su cédula si el celular no prende) y ve qué hay que hacer con él:
  //  recibir lo que recogió, entregarle lo que va a repartir o recibir sus devoluciones. Cada uno, un toque.
  ['GET', /^\/api\/bodega\/repartidor$/, async ({ req, url }) => {
    const u = await sesion.exigir(req, 'admin');
    const r = await carnet.verificar({ codigo: url.searchParams.get('codigo'), pase: url.searchParams.get('pase') }, { quien: u.id, soloCedula: true });
    const n = await uno(`SELECT
        count(*) FILTER (WHERE estado = 'recogido' AND repartidor_recoge_id = $1)::int AS recibir,
        count(*) FILTER (WHERE estado = 'en_bodega' AND repartidor_entrega_id = $1)::int AS entregar,
        count(*) FILTER (WHERE estado = 'devolucion' AND repartidor_entrega_id = $1)::int AS devoluciones,
        count(*) FILTER (WHERE estado IN ('por_recoger', 'recogido') AND repartidor_entrega_id = $1)::int AS por_llegar
      FROM pedidos WHERE $1 IN (repartidor_recoge_id, repartidor_entrega_id)`, [r.id]);
    return { repartidor: { id: r.id, nombre: r.nombre, celular: r.celular }, pase: r.pase, ...n };
  }],
  ['POST', /^\/api\/bodega\/(recibir|entregar|devoluciones)$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const r = await carnet.verificar({ codigo: cuerpo.codigo, pase: cuerpo.pase }, { quien: u.id, soloCedula: true });
    const q = {
      recibir: `UPDATE pedidos SET estado = 'en_bodega' WHERE estado = 'recogido' AND repartidor_recoge_id = $1`,
      entregar: `UPDATE pedidos SET estado = 'en_reparto' WHERE estado = 'en_bodega' AND repartidor_entrega_id = $1`,
      devoluciones: `UPDATE pedidos SET estado = 'en_bodega' WHERE estado = 'devolucion' AND repartidor_entrega_id = $1`,
    }[params[0]];
    const n = await tx(u.id, ip, async (c) => (await c.query(q, [r.id])).rowCount);
    if (!n) throw falla(409, 'No hay pedidos para eso con este repartidor');
    return { ok: true, n, repartidor: { nombre: r.nombre } };
  }],

  // ================= ADMIN =================
  ['GET', /^\/api\/admin\/pedidos$/, async ({ req }) => {
    await sesion.exigir(req, 'admin');
    return { pedidos: await todos(`SELECT ${CAMPOS} ${DESDE} WHERE ${VIGENTE} ORDER BY p.creado DESC LIMIT 1000`) };
  }],
  // Historial por día: cada jornada con sus solicitudes (número + comercio) y los pedidos de cada una.
  //  Por solicitud, dos booleanos para trabajar recogida y entrega por separado (y por partes):
  //  recogida_completa = ya no queda ninguno por recoger · entrega_completa = todos cerrados (entregado, no entregado o cancelado).
  //  antes_de: AAAA-MM-DD (sin incluirlo; vacío = desde hoy) · de a 7 jornadas.
  // Calendario del admin: por cada día del mes, cuántos pedidos hubo y cuántos siguen en curso
  ['GET', /^\/api\/admin\/historial\/dias$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const mes = url.searchParams.get('mes') || '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw falla(422, 'Mes no válido (AAAA-MM)');
    const filas = await todos(`SELECT s.jornada::text AS dia, count(*)::int AS pedidos,
        count(*) FILTER (WHERE p.estado NOT IN ('entregado', 'no_entregado', 'cancelado'))::int AS abiertos
      FROM pedidos p JOIN solicitudes s ON s.id = p.solicitud_id
      WHERE s.jornada >= $1::date AND s.jornada < ($1::date + interval '1 month') GROUP BY 1`, [`${mes}-01`]);
    return { dias: Object.fromEntries(filas.map((f) => [f.dia, { pedidos: f.pedidos, abiertos: f.abiertos }])) };
  }],
  ['GET', /^\/api\/admin\/historial$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const antes = url.searchParams.get('antes_de') || '';
    if (antes && !(/^\d{4}-\d{2}-\d{2}$/.test(antes) && new Date(`${antes}T00:00:00Z`).toISOString().slice(0, 10) === antes)) throw falla(422, 'Esa fecha no es válida');
    // buscar: nombre, dirección, comercio, número de solicitud o guía (sin tildes ni mayúsculas); solo trae los días con coincidencias
    const buscar = String(url.searchParams.get('buscar') || '').trim().slice(0, 60);
    const plano = (x) => `translate(lower(${x}), 'áéíóúüñ', 'aeiouun')`;
    let filtro = 'TRUE';
    const pb = [];
    if (buscar) {
      pb.push(buscar, digitos(buscar) || '-', buscar.toUpperCase().replace(/[^0-9A-Z]/g, '') || '-');
      filtro = `(strpos(${plano("p.destinatario_nombre || ' ' || p.direccion || ' ' || uc.nombre")}, ${plano('$2::text')}) > 0
        OR (length($3::text) >= 3 AND strpos(p.codigo, $3::text) > 0) OR (length($4::text) >= 3 AND strpos(s.codigo, $4::text) > 0))`;
    }
    // dia: un solo día (el que se eligió en el calendario), aunque no tenga pedidos
    const dia = url.searchParams.get('dia') || '';
    if (dia && !(/^\d{4}-\d{2}-\d{2}$/.test(dia) && new Date(`${dia}T00:00:00Z`).toISOString().slice(0, 10) === dia)) throw falla(422, 'Esa fecha no es válida');
    const dias = dia ? [dia] : (await todos(`SELECT DISTINCT s.jornada::text AS dia FROM pedidos p JOIN solicitudes s ON s.id = p.solicitud_id JOIN usuarios uc ON uc.id = p.comercio_id
      WHERE s.jornada < coalesce($1::date, jornada_de(now()) + 1) AND ${filtro} ORDER BY 1 DESC LIMIT 8`, [antes || null, ...pb])).map((d) => d.dia);
    const ver = dias.slice(0, 7);
    if (!ver.length) return { dias: [], hay_mas: false };
    const filas = await todos(`SELECT ${CAMPOS} ${DESDE} WHERE s.jornada = ANY($1::date[]) AND ${filtro.replace(/\$(\d)/g, (_, n) => '$' + n)} ORDER BY s.jornada DESC, uc.nombre, p.codigo`, [ver, ...pb]);
    const CERRADOS = ['entregado', 'no_entregado', 'cancelado'];
    const porDia = new Map(ver.map((d) => [d, new Map()]));
    for (const f of filas) {
      const sols = porDia.get(f.jornada);
      if (!sols) continue;
      if (!sols.has(f.solicitud)) sols.set(f.solicitud, { codigo: f.solicitud, comercio: f.comercio, comercio_id: f.comercio_id, pedidos: [] });
      sols.get(f.solicitud).pedidos.push(f);
    }
    return {
      hay_mas: dias.length > 7,
      dias: ver.map((dia) => {
        const solicitudes = [...porDia.get(dia).values()].map((s) => {
          const vivos = s.pedidos.filter((p) => p.estado !== 'cancelado');
          return {
            ...s,
            recogida_completa: s.pedidos.every((p) => p.estado !== 'por_recoger'),
            entrega_completa: s.pedidos.every((p) => CERRADOS.includes(p.estado)),
            recogidos: vivos.filter((p) => p.estado !== 'por_recoger').length,
            entregados: s.pedidos.filter((p) => p.estado === 'entregado').length,
            total: s.pedidos.length,
            cobro: vivos.reduce((t, p) => t + (p.cobro || 0), 0),
          };
        });
        const ps = solicitudes.flatMap((s) => s.pedidos);
        return { dia, solicitudes, pedidos: ps.length, entregados: ps.filter((p) => p.estado === 'entregado').length,
          fallidos: ps.filter((p) => ['no_entregado', 'cancelado'].includes(p.estado)).length,
          abiertos: ps.filter((p) => !CERRADOS.includes(p.estado)).length };
      }),
    };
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
        -- tiempo de recogida: desde que el admin le asigna la recogida hasta que el comercio se lo entrega
        (SELECT round(avg(extract(epoch FROM p.recogido_en - coalesce(p.recoge_asignado_en, p.creado)) / 60))::int FROM pedidos p
           WHERE p.repartidor_recoge_id = r.usuario_id AND p.recogido_en IS NOT NULL AND ${enPeriodo('p.recogido_en', per)}) AS min_recogida,
        -- efectividad a la primera: de lo que cerró, cuánto entregó sin ninguna novedad
        -- efectividad a la primera: de sus intentos (entregas + novedades que reportó), cuántos fueron entrega limpia
        (SELECT round(100.0 * (SELECT count(*) FROM pedidos p WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado = 'entregado' AND p.reintentos = 0
                                  AND NOT EXISTS (SELECT 1 FROM pedido_eventos ev WHERE ev.pedido_id = p.id) AND ${enPeriodo('p.cerrado_en', per)})
           / nullif((SELECT count(*) FROM pedidos p WHERE p.repartidor_entrega_id = r.usuario_id AND p.estado = 'entregado' AND ${enPeriodo('p.cerrado_en', per)})
                  + (SELECT count(*) FROM pedido_eventos ev WHERE ev.usuario_id = r.usuario_id AND ${enPeriodo('ev.ocurrido', per)}), 0))::int) AS primera_pct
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
        round(100.0 * count(p.id) FILTER (WHERE p.reintentos > 0 OR p.estado IN ('devolucion', 'no_entregado') OR EXISTS (SELECT 1 FROM pedido_eventos ev WHERE ev.pedido_id = p.id))
              / nullif(count(p.id) FILTER (WHERE p.estado IN ('entregado', 'devolucion', 'no_entregado') OR p.reintentos > 0), 0))::int AS no_primera_pct,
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
    const codigo = String(url.searchParams.get('codigo') || '').replace(/\D/g, '');
    if (codigo.length !== 10) throw falla(422, 'La guía tiene 10 números, por ejemplo 100 000 0008');
    if (!guiaValida(codigo)) throw falla(422, 'Esa guía no existe: revisa el número (hay un dígito equivocado)');
    const p = await uno(`SELECT ${CAMPOS} ${DESDE} WHERE p.codigo = $1`, [codigo]);
    if (!p) throw falla(404, 'No hay un pedido con esa guía');
    return p;
  }],
  // Soporte: cambiar quién recoge (mientras esté por recoger). Quién entrega no se asigna: se lo toma el repartidor escaneando.
  ['PATCH', /^\/api\/admin\/pedidos\/([0-9a-f-]{36})$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if ('repartidor_entrega_id' in cuerpo) throw falla(403, 'Las entregas no se asignan: el repartidor escanea la guía en bodega y se la toma');
    const cambios = {};   // '' o null = sin asignar
    for (const k of ['repartidor_recoge_id']) if (k in cuerpo) cambios[k] = cuerpo[k] ? String(cuerpo[k]) : null;
    const cols = Object.keys(cambios);
    if (!cols.length) throw falla(422, 'Nada que cambiar');
    // Quién recoge: solo mientras está por recoger. Quién entrega: hasta que sale a reparto.
    const regla = [cambios.repartidor_recoge_id !== undefined ? ABIERTO_RECOGIDA : null, cambios.repartidor_entrega_id !== undefined ? ABIERTO_ENTREGA : null].filter(Boolean).join(' AND ');
    const r = await tx(u.id, ip, (c) => c.query(
      `UPDATE pedidos SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 AND ${regla}`,
      [params[0], ...cols.map((k) => cambios[k])]));
    if (!r.rowCount) throw falla(409, 'Ese pedido ya avanzó: ya no se puede cambiar ese repartidor');
    return unPedido(params[0]);
  }],
  // Soporte: liberar (cerrar) un pedido — cancelado, o no entregado con motivo
  ['POST', /^\/api\/admin\/pedidos\/([0-9a-f-]{36})\/estado$/, async ({ req, ip, params, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    const nuevo = cuerpo.estado;
    if (!['recogido', 'en_bodega', 'en_reparto', 'entregado', 'devolucion', 'no_entregado', 'cancelado'].includes(nuevo)) throw falla(422, 'Estado no válido');
    const motivo = MOTIVOS.includes(cuerpo.motivo) ? cuerpo.motivo : null, nota = texto(cuerpo.nota, 0, 300) || null;
    if (['no_entregado', 'devolucion'].includes(nuevo) && !motivo) throw falla(422, 'Elige el motivo');
    if (motivo === 'otro' && !nota) throw falla(422, 'Explica el motivo');
    await tx(u.id, ip, async (c) => {
      const r = await c.query('UPDATE pedidos SET estado = $2 WHERE id = $1', [params[0], nuevo]);   // la base revisa que el paso sea válido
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
    const per = { semestre: '6m' }[url.searchParams.get('periodo')] || url.searchParams.get('periodo');
    const desde = enPeriodo('p.creado', per in PERIODOS ? per : 'dia');   // mismas jornadas completas que las métricas
    const abierto = 'p.' + (modo === 'recogida' ? ABIERTO_RECOGIDA : VER_ENTREGA);
    const asignado = modo === 'recogida' ? 'p.repartidor_recoge_id' : 'p.repartidor_entrega_id';
    return { modo, conteos: await todos(
      `SELECT ${col} AS territorio_id, count(*) FILTER (WHERE ${desde})::int AS total,
              count(*) FILTER (WHERE ${abierto})::int AS abiertos,
              count(*) FILTER (WHERE ${abierto} AND ${asignado} IS NULL)::int AS sin_asignar,
              count(*) FILTER (WHERE ${abierto} AND p.reintentos > 0)::int AS reintentos
         FROM pedidos p JOIN comercios c ON c.id = p.comercio_id
        WHERE ${col} IS NOT NULL AND (${desde} OR ${abierto})
        GROUP BY 1`) };
  }],
  // Los pedidos abiertos de un territorio (o los que no tienen territorio, con territorio=ninguno)
  ['GET', /^\/api\/admin\/despacho\/pedidos$/, async ({ req, url }) => {
    await sesion.exigir(req, 'admin');
    const { modo, col } = despachoDe(url);
    const t = url.searchParams.get('territorio');
    const abierto = 'p.' + (modo === 'recogida' ? ABIERTO_RECOGIDA : VER_ENTREGA);
    return { pedidos: await todos(
      `SELECT ${CAMPOS} ${DESDE} WHERE ${abierto} AND ${t === 'ninguno' ? `${col} IS NULL` : `${col} = $1`}
        ORDER BY ${modo === 'recogida' ? 'c.direccion' : 'p.reintentos DESC, p.direccion'}, p.creado`, t === 'ninguno' ? [] : [String(t || '')]) };
  }],
  // Asignar quién recoge, varios pedidos a la vez (las entregas se las toma el repartidor) (null = quitar la asignación)
  ['POST', /^\/api\/admin\/despacho\/asignar$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'admin');
    if (cuerpo.modo === 'entrega') throw falla(403, 'Las entregas no se asignan: el repartidor escanea la guía en bodega y se la toma');
    const modo = cuerpo.modo === 'recogida' ? 'recogida' : null;
    const lista = Array.isArray(cuerpo.asignaciones) ? cuerpo.asignaciones : null;
    if (!modo || !lista || !lista.length || lista.length > 2000) throw falla(422, 'Asignaciones no válidas');
    const colRep = modo === 'recogida' ? 'repartidor_recoge_id' : 'repartidor_entrega_id';
    const abierto = modo === 'recogida' ? ABIERTO_RECOGIDA : ABIERTO_ENTREGA;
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
