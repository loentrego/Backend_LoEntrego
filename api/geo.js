// LoEntrego · API — ubicar una dirección con Google Geocoding y saber en qué área, localidad y UPZ cae
//  · La llave vive solo en el servidor (/srv/loentrego/.env → GOOGLE_GEOCODING_KEY), restringida a la IP del VPS.
//  · Las coordenadas se usan en el momento para saber el área, la localidad/UPZ y la tarifa. Las de los clientes no se
//    guardan; la del comercio (punto de recogida) se guarda máximo 30 días para armar recorridos (puntosComercios).
//    El repartidor navega con la dirección escrita. Por eso no hace falta el número exacto de la puerta: basta con
//    que Google ubique la calle, el cruce o el barrio. Solo se rechaza cuando lo único que encuentra es la ciudad entera.
//  · Antes de buscar se ordena la dirección (abreviaturas, "#", Sur/Este) y, si el primer intento no es exacto, se
//    prueban esas variantes y se queda con el mejor resultado.
//  · GEOCODING_URL permite apuntar a un simulador en las pruebas (nunca en producción).
'use strict';
const { uno, todos, q } = require('./db');
const { falla } = require('./http');

const URL_GEO = process.env.GEOCODING_URL || 'https://maps.googleapis.com/maps/api/geocode/json';

// ---------- Ordenar la dirección (formato colombiano) ----------
const VIAS = [
  [/\b(?:avenida\s+carrera|av\.?\s*(?:cra|kra|kr|carrera)|ak)\.?(?=[\s\d])/gi, 'Avenida Carrera'],
  [/\b(?:avenida\s+calle|av\.?\s*(?:cll|cl|calle)|ac)\.?(?=[\s\d])/gi, 'Avenida Calle'],
  [/\b(?:calle|clle|cll|cl)\.?(?=[\s\d])/gi, 'Calle'],
  [/\b(?:carrera|carr|krr|kra|cra|kr|cr|k)\.?(?=[\s\d])/gi, 'Carrera'],
  [/\b(?:diagonal|diag|dg)\.?(?=[\s\d])/gi, 'Diagonal'],
  [/\b(?:transversal|transv|trans|tv|tr)\.?(?=[\s\d])/gi, 'Transversal'],
  [/\b(?:avenida|av)\.?(?=[\s\d])/gi, 'Avenida'],
];
function normalizar(dir) {
  let s = String(dir || '').replace(/\s+/g, ' ').trim();
  for (const [re, txt] of VIAS) s = s.replace(re, txt);
  s = s.replace(/\b(Calle|Carrera|Diagonal|Transversal|Avenida(?: Calle| Carrera)?)(?=\d)/g, '$1 ');   // "Cra13" → "Carrera 13"
  s = s.replace(/\b(?:n[uú]mero|nro|num|no|n[°ºo])\.?\s*(?=\d)/gi, '# ')   // "No. 45", "Nro 45", "N° 45" → "# 45"
    .replace(/\s*#\s*/g, ' # ')
    .replace(/(\d+[a-z]?)\s*[-–]\s*(\d+)/gi, '$1-$2')                      // "45 - 20" → "45-20"
    .replace(/\bsur\b/gi, 'Sur').replace(/\beste\b/gi, 'Este').replace(/\bbis\b/gi, 'Bis')
    .replace(/\s+/g, ' ').trim();
  return s;
}
// El "Sur"/"Este" se escribe a veces junto a la vía ("Calle 45 Sur # 3-20") y a veces al final ("Calle 45 # 3-20 Sur").
// Google entiende mejor una u otra según la zona: se prueban las dos.
function variantes(dir) {
  const n = normalizar(dir), out = [String(dir || '').trim(), n];
  const alFinal = n.match(/^(.*?\d+[a-z]?(?:\s+Bis)?)\s+(Sur|Este)\s+#\s+(.+)$/i);
  if (alFinal) out.push(`${alFinal[1]} # ${alFinal[3]} ${alFinal[2]}`);
  const junto = n.match(/^(.*?\d+[a-z]?(?:\s+Bis)?)\s+#\s+(.+?)\s+(Sur|Este)$/i);
  if (junto) out.push(`${junto[1]} ${junto[3]} # ${junto[2]}`);
  return [...new Set(out.filter(Boolean))];
}

// ---------- Qué tan cerca llegó Google ----------
// 3 = la puerta (o la cuadra calculada) · 2 = la calle o el cruce · 1 = el barrio o un lugar conocido · 0 = solo la ciudad
function nivel(r) {
  const t = new Set(r.types || []), tipo = r.geometry?.location_type;
  if (tipo === 'ROOFTOP' || tipo === 'RANGE_INTERPOLATED' || t.has('street_address') || t.has('premise') || t.has('subpremise')) return 3;
  if (t.has('route') || t.has('intersection')) return 2;
  if (t.has('neighborhood') || t.has('sublocality') || t.has('sublocality_level_1') || t.has('sublocality_level_2')
    || t.has('colloquial_area') || t.has('establishment') || t.has('point_of_interest')) return 1;
  return 0;
}

async function geocodificar(texto, municipio, llave) {
  const q = new URLSearchParams({
    address: [texto, municipio, 'Colombia'].filter(Boolean).join(', '),
    components: 'country:CO', region: 'co', language: 'es', key: llave,
  });
  let d;
  try {
    const r = await fetch(`${URL_GEO}?${q}`, { signal: AbortSignal.timeout(6000) });
    d = await r.json();
  } catch {
    throw falla(503, 'No pudimos ubicar la dirección en este momento. Intenta de nuevo en un minuto.');
  }
  if (d.status === 'ZERO_RESULTS') return null;
  if (d.status !== 'OK' || !d.results) {
    console.error(new Date().toISOString(), 'Geocoding respondió', d.status, d.error_message || '');   // nunca se registra la llave
    throw falla(503, 'No pudimos ubicar la dirección en este momento. Intenta de nuevo en un minuto.');
  }
  return d.results[0] || null;
}

// Dirección escrita → { lat, lon, formateada, nivel }. Si no se puede ubicar, error 422 con el campo marcado.
async function ubicar(direccion, municipio, campo = 'direccion') {
  const llave = process.env.GOOGLE_GEOCODING_KEY;
  if (!llave) throw falla(503, 'La ubicación de direcciones no está configurada en el servidor');
  let mejor = null, nMejor = -1;
  for (const v of variantes(direccion)) {
    const r = await geocodificar(v, municipio, llave);
    if (!r) continue;
    const n = nivel(r);
    if (n > nMejor) { mejor = r; nMejor = n; }
    if (n === 3) break;   // exacta: no hace falta probar más
  }
  if (!mejor || nMejor < 1) {
    throw falla(422, 'No encontramos esa dirección', { campos: { [campo]: 'No encontramos esa dirección. Revisa la calle y el número (ej. Calle 45 Sur # 3-20).' } });
  }
  return { lat: mejor.geometry.location.lat, lon: mejor.geometry.location.lng, formateada: mejor.formatted_address, nivel: nMejor };
}

// Punto → área activa (con su tarifa) y la localidad y UPZ donde cae. Fuera de las áreas activas → error 422.
// Solo se guarda el nombre del territorio, nunca el punto.
async function ubicarEnArea(punto, campo = 'direccion') {
  const area = await uno('SELECT * FROM area_para_punto($1, $2)', [punto.lat, punto.lon]);
  if (!area) throw falla(422, 'Fuera de cobertura', { campos: { [campo]: 'Esa dirección está fuera de nuestra zona de cobertura.' } });
  const t = await uno('SELECT * FROM territorio_para_punto($1, $2)', [punto.lat, punto.lon]);
  return { area, localidad_id: t ? t.localidad_id : null, upz_id: t ? t.upz_id : null };
}

// ---------- Punto de recogida de los comercios (guardado máximo 30 días) ----------
//  Para la asignación de recogidas: distancias reales entre comercios. Se reutiliza mientras tenga menos de 30 días
//  y la dirección no haya cambiado; si no, se vuelve a consultar a Google. Lo vencido se borra.
const DIAS_UBICACION = 30;
async function puntosComercios(comercios, maxConsultas = 60) {
  const ids = [...new Set(comercios.map((c) => String(c.id)))];
  const puntos = new Map();
  if (!ids.length) return puntos;
  await q(`DELETE FROM ubicacion_comercio WHERE guardado < now() - interval '${DIAS_UBICACION} days'`);
  const guardados = await todos('SELECT comercio_id::text AS id, direccion, lat, lon FROM ubicacion_comercio WHERE comercio_id::text = ANY($1)', [ids]);
  const porId = new Map(guardados.map((g) => [g.id, g]));
  let consultas = 0;
  for (const c of comercios) {
    const id = String(c.id), g = porId.get(id);
    if (puntos.has(id)) continue;
    if (g && g.direccion === c.direccion) { puntos.set(id, { lat: g.lat, lon: g.lon }); continue; }
    if (!process.env.GOOGLE_GEOCODING_KEY || consultas >= maxConsultas) continue;   // sin llave o al límite: queda el punto de la UPZ
    consultas++;
    try {
      const p = await ubicar(c.direccion, '');
      puntos.set(id, { lat: p.lat, lon: p.lon });
      await q(`INSERT INTO ubicacion_comercio (comercio_id, direccion, lat, lon) VALUES ($1, $2, $3, $4)
        ON CONFLICT (comercio_id) DO UPDATE SET direccion = EXCLUDED.direccion, lat = EXCLUDED.lat, lon = EXCLUDED.lon, guardado = now()`, [id, c.direccion, p.lat, p.lon]);
    } catch { /* si no se puede ubicar, se usa el punto de su UPZ */ }
  }
  return puntos;
}

module.exports = { ubicar, ubicarEnArea, normalizar, variantes, nivel, puntosComercios };
