// =====================================================================
//  LoEntrego · API
//  Node 22 sin framework (node:http) + PostgreSQL (pg). Escucha solo en 127.0.0.1:PORT;
//  Nginx la publica en /api/ de app.loentrego.com y admin.loentrego.com (mismo dominio: sin CORS).
//  Variables: DATABASE_URL (en /srv/loentrego/.env), PORT (3000), BASE_APP (https://app.loentrego.com).
// =====================================================================
'use strict';
const http = require('node:http');
const { ErrorApi, responder, leerCuerpo, ipDe } = require('./http');
const { pool } = require('./db');

const RUTAS = [
  ...require('./rutas/cuenta'),
  ...require('./rutas/registro'),
  ...require('./rutas/admin'),
  ...require('./rutas/sistema'),
  ...require('./rutas/publico'),
  ...require('./rutas/asignacion'),
  ...require('./rutas/pedidos'),
];

// Mensajes claros para los errores típicos de la base (reglas de los triggers y restricciones)
function deLaBase(e) {
  if (e.code === '23505') {                       // único repetido
    const campo = /usuario_key/.test(e.constraint) ? 'usuario' : /correo_key/.test(e.constraint) ? 'correo'
      : /documento_key/.test(e.constraint) ? 'documento' : /nombre/.test(e.constraint) ? 'nombre' : null;
    const txt = { usuario: 'Ese usuario ya existe', correo: 'Ese correo ya está registrado', documento: 'Esa cédula ya está registrada', nombre: 'Ese nombre ya existe' }[campo] || 'Ya existe un registro igual';
    return new ErrorApi(409, txt, campo ? { campos: { [campo]: txt } } : {});
  }
  if (e.code === '23503') return new ErrorApi(409, 'No se puede: hay otros registros que dependen de este');
  if (e.code === '23514' || e.code === '22P02' || e.code === '23502') return new ErrorApi(422, 'Algún dato no tiene el formato correcto');
  if (e.code === 'P0001') return new ErrorApi(409, e.message);   // RAISE EXCEPTION de las reglas de la base
  return null;
}

const servidor = http.createServer(async (req, res) => {
  const inicio = Date.now();
  const url = new URL(req.url, 'http://local');
  try {
    const coincide = RUTAS.find(([m, r]) => m === req.method && r.test(url.pathname));
    if (!coincide) {
      const existe = RUTAS.some(([, r]) => r.test(url.pathname));
      return responder(res, existe ? 405 : 404, { mensaje: existe ? 'Método no permitido' : 'No existe' });
    }
    const [, patron, fn] = coincide;
    const cuerpo = await leerCuerpo(req);
    const r = await fn({ req, res, url, cuerpo, ip: ipDe(req), params: url.pathname.match(patron).slice(1) });
    // { estado: <número>, cuerpo, cabeceras } = respuesta con código propio; cualquier otro objeto se envía tal cual
    if (r && typeof r.estado === 'number' && 'cuerpo' in r) return responder(res, r.estado, r.cuerpo, r.cabeceras);
    return responder(res, 200, r ?? { ok: true });
  } catch (e) {
    const err = e instanceof ErrorApi ? e : deLaBase(e);
    if (err) return responder(res, err.estado, { mensaje: err.message, ...err.extra });
    console.error(new Date().toISOString(), req.method, url.pathname, e);
    return responder(res, 500, { mensaje: 'Error interno. Ya quedó registrado.' });
  } finally {
    if (process.env.NODE_ENV !== 'production') console.log(req.method, url.pathname, res.statusCode, Date.now() - inicio + 'ms');
  }
});

const PORT = Number(process.env.PORT || 3000);
servidor.listen(PORT, '127.0.0.1', () => console.log(`API de LoEntrego en 127.0.0.1:${PORT}`));
const apagar = () => servidor.close(() => pool.end().finally(() => process.exit(0)));
process.on('SIGTERM', apagar);
process.on('SIGINT', apagar);
