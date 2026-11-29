// LoEntrego · API — panel de sistema (solo el técnico o la cuenta de sistema)
//  La API corre como el usuario "loentrego", sin permisos de administrador del servidor: lee lo que puede
//  (recursos, servicios, certificados, respaldos) y lo que exige root (recargar Nginx, desbloquear IPs en
//  fail2ban) se hace por SSH. El mantenimiento de cada sitio se prende/apaga con un archivo .on.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const tls = require('node:tls');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { uno, todos, tx } = require('../db');
const sesion = require('../sesion');
const { falla, texto, re } = require('../http');
const { featureCollection, GEOM } = require('./admin');

const RAIZ = process.env.RAIZ_LOENTREGO || '/srv/loentrego';
const DOMINIO = process.env.DOMINIO || 'loentrego.com';
const SITIOS = { web: DOMINIO, app: `app.${DOMINIO}`, admin: `admin.${DOMINIO}` };
const ejecutar = (cmd, args, ms = 4000) => new Promise((ok) => execFile(cmd, args, { timeout: ms }, (e, out) => ok(e ? null : String(out).trim())));

// ---------- Recursos: muestras en memoria (cada 5 s la última hora, cada 30 min las últimas 24 h) ----------
let antCpu = os.cpus().map((c) => c.times);
let antRed = null;
function leerRed() {
  try {
    const l = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).filter((x) => x.trim() && !x.trim().startsWith('lo:'));
    return l.reduce((a, x) => { const p = x.split(':')[1].trim().split(/\s+/).map(Number); return { rx: a.rx + p[0], tx: a.tx + p[8] }; }, { rx: 0, tx: 0 });
  } catch { return { rx: 0, tx: 0 }; }
}
function muestra() {
  const ahora = os.cpus().map((c) => c.times);
  let ocup = 0, total = 0;
  ahora.forEach((t, i) => { const a = antCpu[i] || t; const d = (k) => t[k] - a[k]; const tot = d('user') + d('nice') + d('sys') + d('idle') + d('irq'); total += tot; ocup += tot - d('idle'); });
  antCpu = ahora;
  const red = leerRed(); const dr = antRed ? { rx: (red.rx - antRed.rx) / 1024 / 5, tx: (red.tx - antRed.tx) / 1024 / 5 } : { rx: 0, tx: 0 };
  antRed = red;
  return { t: new Date().toISOString(), cpu: total ? Math.round((ocup / total) * 1000) / 10 : 0, ram: Math.round((1 - os.freemem() / os.totalmem()) * 1000) / 10, rx: Math.max(0, Math.round(dr.rx)), tx: Math.max(0, Math.round(dr.tx)) };
}
const serie5m = [], serie24h = [];
let cont = 0;
setInterval(() => {
  const m = muestra();
  serie5m.push(m); if (serie5m.length > 720) serie5m.shift();      // 1 hora
  if (++cont % 360 === 1) { serie24h.push(m); if (serie24h.length > 48) serie24h.shift(); }
}, 5000).unref();

// ---------- Utilidades ----------
const marca = (sitio) => path.join(RAIZ, 'mantenimiento', `${sitio}.on`);
const enMantenimiento = (sitio) => fs.existsSync(marca(sitio));
function venceCertificado(host) {
  return new Promise((ok) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 4000 }, () => { const c = s.getPeerCertificate(); s.end(); ok(c && c.valid_to ? new Date(c.valid_to).toISOString() : null); });
    s.on('error', () => ok(null)); s.on('timeout', () => { s.destroy(); ok(null); });
  });
}
async function servicio(id, unidad, nombre, nota, version) {
  const activo = (await ejecutar('systemctl', ['is-active', unidad])) === 'active';
  const desde = await ejecutar('systemctl', ['show', unidad, '-p', 'ActiveEnterTimestamp', '--value']);
  return { id, nombre, version, activo, desde: desde ? new Date(desde).toISOString() : null, nota };
}
function respaldos() {
  const dir = path.join(RAIZ, 'respaldos');
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.dump')).map((f) => { const st = fs.statSync(path.join(dir, f)); return { id: f, fecha: st.mtime.toISOString(), bytes: st.size, segundos: null, ok: st.size > 0 }; })
      .sort((a, b) => b.fecha.localeCompare(a.fecha));
  } catch { return []; }
}
// Estados de canal: la página de mantenimiento usa ok/warn/fail; la base, palabras en español
const A_PANEL = { operativo: 'ok', intermitente: 'warn', mantenimiento: 'warn', caido: 'fail' };
const A_BASE = { ok: 'operativo', warn: 'intermitente', fail: 'caido' };

module.exports = [
  ['GET', /^\/api\/sistema\/estado$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const r = serie5m.at(-1) || muestra();
    let disco = { usado: 0, total: 0 };
    try { const s = fs.statfsSync('/'); disco = { total: s.blocks * s.bsize, usado: (s.blocks - s.bfree) * s.bsize }; } catch { /* */ }
    const [pg, servicios, certs] = await Promise.all([
      uno(`SELECT (SELECT count(*) FROM pg_stat_activity)::int AS n, current_setting('max_connections')::int AS max, split_part(version(), ' ', 2) AS version`),
      Promise.all([
        servicio('nginx', 'nginx', 'Nginx', 'Sirve los sitios y pasa /api', ''),
        servicio('api', 'loentrego-api', 'API LoEntrego', 'Puerto 3000 · systemd', `Node ${process.versions.node.split('.')[0]}`),
        servicio('postgresql', 'postgresql', 'PostgreSQL', 'Solo localhost', '16 + PostGIS'),
        servicio('redis', 'redis-server', 'Redis', 'Solo localhost', '7'),
        servicio('fail2ban', 'fail2ban', 'fail2ban', 'Bloquea IPs que insisten', ''),
      ]),
      Promise.all(Object.values(SITIOS).map(async (d) => ({ dominio: d, vence: await venceCertificado(d) }))),
    ]);
    const so = fs.existsSync('/etc/os-release') ? (fs.readFileSync('/etc/os-release', 'utf8').match(/PRETTY_NAME="([^"]+)"/) || [])[1] : os.type();
    return {
      servidor: { nombre: os.hostname(), so, vcpu: os.cpus().length, uptime_s: Math.round(os.uptime()) },
      servicios,
      sitios: Object.entries(SITIOS).map(([id, dominio]) => ({ id, dominio, http: enMantenimiento(id) ? 503 : 200, ms: null, mantenimiento: enMantenimiento(id) })),
      recursos: { cpu: r.cpu, ram_usada: os.totalmem() - os.freemem(), ram_total: os.totalmem(), disco_usado: disco.usado, disco_total: disco.total,
        carga: os.loadavg(), red_rx: r.rx, red_tx: r.tx, pg_conexiones: pg.n, pg_max: pg.max },
      respaldo: respaldos()[0] || null,
      certificados: certs,
    };
  }],
  ['GET', /^\/api\/sistema\/recursos$/, async ({ req, url }) => {
    await sesion.exigir(req, 'sistema');
    return { rango: url.searchParams.get('rango') === '24h' ? '24h' : '5m', puntos: url.searchParams.get('rango') === '24h' ? serie24h : serie5m.slice(-60) };
  }],

  // ---------- Canales de la página de mantenimiento (ajustes → canales) ----------
  ['GET', /^\/api\/sistema\/canales$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const a = await uno(`SELECT valor FROM ajustes WHERE clave = 'canales'`);
    return { canales: (a ? a.valor : []).map((c, i) => ({ canal: c.canal, estado: A_PANEL[c.estado] || 'ok', texto: c.texto, orden: i + 1 })) };
  }],
  ['PUT', /^\/api\/sistema\/canales$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    if (!Array.isArray(cuerpo.canales) || cuerpo.canales.length > 12) throw falla(422, 'Lista de canales no válida');
    const canales = [...cuerpo.canales].sort((a, b) => (a.orden || 0) - (b.orden || 0)).map((c) => ({
      canal: texto(c.canal, 1, 40), estado: A_BASE[c.estado] || 'operativo', texto: texto(c.texto, 1, 60) }));
    if (canales.some((c) => !c.canal || !c.texto)) throw falla(422, 'Cada canal necesita nombre y texto');
    await tx(u.id, ip, (c) => c.query(`UPDATE ajustes SET valor = $1::jsonb WHERE clave = 'canales'`, [JSON.stringify(canales)]));
    return { ok: true };
  }],

  // ---------- Mantenimiento por sitio (archivo .on que lee Nginx) ----------
  ['PUT', /^\/api\/sistema\/sitios\/(web|app|admin)\/mantenimiento$/, async ({ req, params, cuerpo }) => {
    await sesion.exigir(req, 'sistema');
    try {
      if (cuerpo.activo) fs.writeFileSync(marca(params[0]), `${new Date().toISOString()}\n`); else fs.rmSync(marca(params[0]), { force: true });
    } catch { throw falla(500, 'La API no tiene permiso sobre /srv/loentrego/mantenimiento (agrega el usuario loentrego al grupo despliegue)'); }
    return { ok: true, mantenimiento: enMantenimiento(params[0]) };
  }],
  ['GET', /^\/api\/sistema\/mantenimientos$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    return { mantenimientos: await todos(`SELECT m.id, m.sitios, m.inicio, m.regreso, m.mensaje, u.nombre AS creado_por FROM mantenimientos m LEFT JOIN usuarios u ON u.id = m.creado_por WHERE coalesce(m.regreso, m.inicio) > now() - interval '1 day' ORDER BY m.inicio`) };
  }],
  ['POST', /^\/api\/sistema\/mantenimientos$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const sitios = (cuerpo.sitios || []).filter((s) => ['web', 'app', 'admin'].includes(s));
    if (!sitios.length || !cuerpo.inicio) throw falla(422, 'Elige los sitios y la hora de inicio');
    const r = await tx(u.id, ip, (c) => c.query(`INSERT INTO mantenimientos (creado_por, sitios, inicio, regreso, mensaje) VALUES ($1, $2::sitio[], $3, $4, $5) RETURNING id`,
      [u.id, sitios, cuerpo.inicio, cuerpo.regreso || null, texto(cuerpo.mensaje, 0, 300) || null]));
    return r.rows[0];
  }],
  ['DELETE', /^\/api\/sistema\/mantenimientos\/([0-9a-f-]{36})$/, async ({ req, ip, params }) => {
    const u = await sesion.exigir(req, 'sistema');
    await tx(u.id, ip, (c) => c.query('DELETE FROM mantenimientos WHERE id = $1', [params[0]]));
    return { ok: true };
  }],

  // ---------- Ajustes: contacto y redes ----------
  ['GET', /^\/api\/sistema\/ajustes$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const filas = await todos(`SELECT clave, valor FROM ajustes WHERE clave IN ('correos', 'telefonos', 'redes', 'pago_entrega', 'pago_recogida')`);
    return Object.fromEntries(filas.map((f) => [f.clave, f.valor]));
  }],
  ['PUT', /^\/api\/sistema\/ajustes$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const correos = cuerpo.correos || {}, telefonos = cuerpo.telefonos || {}, redes = cuerpo.redes || {};
    for (const k of ['ventas', 'soporte', 'tecnologia', 'general']) if (!re.correo.test(String(correos[k] || ''))) throw falla(422, `Correo de ${k} no válido`);
    for (const k of ['general', 'ventas']) if (telefonos[k] && !/^\d{10}$/.test(String(telefonos[k]))) throw falla(422, `Teléfono ${k} no válido`);
    for (const k of ['instagram', 'facebook']) if (redes[k] && !/^https:\/\//.test(String(redes[k]))) throw falla(422, `El enlace de ${k} debe empezar por https://`);
    await tx(u.id, ip, async (c) => {
      await c.query(`UPDATE ajustes SET valor = $1::jsonb WHERE clave = 'correos'`, [JSON.stringify({ ventas: correos.ventas, soporte: correos.soporte, tecnologia: correos.tecnologia, general: correos.general })]);
      await c.query(`UPDATE ajustes SET valor = $1::jsonb WHERE clave = 'telefonos'`, [JSON.stringify({ general: telefonos.general || null, ventas: telefonos.ventas || null })]);
      await c.query(`UPDATE ajustes SET valor = $1::jsonb WHERE clave = 'redes'`, [JSON.stringify({ instagram: redes.instagram || null, facebook: redes.facebook || null })]);
    });
    return { ok: true };
  }],

  // ---------- Respaldos ----------
  ['GET', /^\/api\/sistema\/respaldos$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    return { respaldos: respaldos().slice(0, 14), destino: 'En el servidor (14 días) y copia cifrada con rclone si está configurada', retencion_dias: 14 };
  }],
  ['POST', /^\/api\/sistema\/respaldos$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const out = await ejecutar('bash', [path.join(RAIZ, 'respaldo.sh')], 300000);
    if (out === null) throw falla(500, 'El respaldo falló. Revisa /srv/loentrego/logs/respaldo.log');
    return { ok: true, detalle: out };
  }],

  // ---------- Seguridad ----------
  ['GET', /^\/api\/sistema\/seguridad$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const intentos = await todos(`SELECT usuario, host(ip) AS ip, max(ocurrido) AS cuando, count(*)::int AS veces FROM intentos_ingreso
                                   WHERE NOT exitoso AND ocurrido > now() - interval '24 hours' GROUP BY usuario, ip ORDER BY cuando DESC LIMIT 50`);
    return { intentos, bloqueadas: [], errores: [], nota: 'Las IPs bloqueadas por fail2ban y los errores de Nginx se ven por SSH (necesitan permisos de root).' };
  }],
  ['DELETE', /^\/api\/sistema\/bloqueos\/(.+)$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    throw falla(501, 'Desbloquear una IP se hace por SSH: sudo fail2ban-client unban <ip>');
  }],

  // ---------- Nginx (solo lectura desde el panel; los cambios por SSH) ----------
  ['GET', /^\/api\/sistema\/nginx$/, async ({ req }) => {
    await sesion.exigir(req, 'sistema');
    const leer = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
    const hab = new Set(leer('/etc/nginx/sites-enabled'));
    return { archivos: leer('/etc/nginx/sites-available').map((archivo) => {
      let contenido = '';
      try { contenido = fs.readFileSync(path.join('/etc/nginx/sites-available', archivo), 'utf8'); } catch { /* */ }
      const dominios = [...new Set([...contenido.matchAll(/server_name\s+([^;]+);/g)].flatMap((m) => m[1].trim().split(/\s+/)))];
      return { archivo, habilitado: hab.has(archivo), aplicado: true, dominios, contenido };
    }) };
  }],
  ['PUT', /^\/api\/sistema\/nginx\/(.+)$/, async ({ req }) => { await sesion.exigir(req, 'sistema'); throw falla(501, 'Los sitios de Nginx se cambian por SSH (necesita root).'); }],
  ['POST', /^\/api\/sistema\/nginx\/(probar|aplicar)$/, async ({ req }) => { await sesion.exigir(req, 'sistema'); throw falla(501, 'Probar y recargar Nginx se hace por SSH: sudo nginx -t && sudo systemctl reload nginx'); }],

  // ---------- Áreas (el técnico las edita en el mapa de sistema) ----------
  ['PUT', /^\/api\/sistema\/areas$/, async ({ req, ip, cuerpo }) => {
    const u = await sesion.exigir(req, 'sistema');
    const feats = Array.isArray(cuerpo.features) ? cuerpo.features : null;
    if (!feats || !feats.length || feats.length > 100) throw falla(422, 'Se espera un FeatureCollection con al menos un área');
    const areas = feats.map((f) => {
      const p = f.properties || {};
      const id = Number(p.id ?? f.id), nombre = texto(p.nombre, 2, 40), tarifa = Number(p.tarifa);
      if (!Number.isInteger(id) || id < 1 || !nombre || !(tarifa >= 0)) throw falla(422, `Área incompleta: ${p.nombre || id}`);
      if (!f.geometry || !['Polygon', 'MultiPolygon'].includes(f.geometry.type)) throw falla(422, `El área ${nombre} no tiene contorno`);
      return { id, nombre, tarifa, activa: p.activa !== false, geo: JSON.stringify(f.geometry) };
    });
    await tx(u.id, ip, async (c) => {
      for (const a of areas) {
        await c.query(
          `INSERT INTO areas (id, nombre, tarifa, activa, contorno) VALUES ($1, $2, $3, $4, ${GEOM('$5')})
           ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, tarifa = EXCLUDED.tarifa, activa = EXCLUDED.activa, contorno = EXCLUDED.contorno
           WHERE (areas.nombre, areas.tarifa, areas.activa, areas.contorno) IS DISTINCT FROM (EXCLUDED.nombre, EXCLUDED.tarifa, EXCLUDED.activa, EXCLUDED.contorno)`,
          [a.id, a.nombre, a.tarifa, a.activa, a.geo]);
      }
      await c.query('DELETE FROM areas WHERE NOT (id = ANY($1::int[]))', [areas.map((a) => a.id)]);
      await c.query(`SELECT setval(pg_get_serial_sequence('areas', 'id'), (SELECT max(id) FROM areas))`);
    });
    return { ok: true, areas: areas.length };
  }],
];
module.exports.featureCollection = featureCollection;
