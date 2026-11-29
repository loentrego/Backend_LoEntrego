// LoEntrego · API — datos públicos (sin sesión) para la web y la página de mantenimiento
//  Todo sale de la base: contacto y redes (ajustes), estado de los canales (ajustes → canales),
//  mantenimiento programado (mantenimientos) y áreas de cobertura con su tarifa (areas activas).
//  Se edita desde el panel de sistema; la web solo lo muestra.
'use strict';
const { uno, todos } = require('../db');

const A_PANEL = { operativo: 'ok', intermitente: 'warn', mantenimiento: 'warn', caido: 'fail' };

module.exports = [
  ['GET', /^\/api\/publico\/info$/, async ({ url }) => {
    const sitio = ['web', 'app', 'admin'].includes(url.searchParams.get('sitio')) ? url.searchParams.get('sitio') : 'web';
    const [ajustes, mant, areas] = await Promise.all([
      todos(`SELECT clave, valor FROM ajustes WHERE clave IN ('correos', 'telefonos', 'redes', 'canales')`),
      uno(`SELECT inicio, regreso, mensaje FROM mantenimientos
            WHERE $1::sitio = ANY(sitios) AND (regreso IS NULL OR regreso > now()) AND inicio < now() + interval '7 days'
            ORDER BY inicio LIMIT 1`, [sitio]),
      todos(`SELECT id, nombre, tarifa::float AS tarifa,
                    ST_AsGeoJSON(ST_SimplifyPreserveTopology(contorno, 0.0004), 5)::json AS geometria
               FROM areas WHERE activa ORDER BY id`),
    ]);
    const a = Object.fromEntries(ajustes.map((f) => [f.clave, f.valor]));
    return {
      estado: 200,
      cabeceras: { 'Cache-Control': 'public, max-age=60' },
      cuerpo: {
        correos: a.correos || {}, telefonos: a.telefonos || {}, redes: a.redes || {},
        canales: (a.canales || []).map((c) => ({ canal: c.canal, estado: A_PANEL[c.estado] || 'ok', texto: c.texto })),
        mantenimiento: mant || null,
        areas: areas.map(({ geometria, ...p }) => ({ ...p, geometria })),
      },
    };
  }],
];
