// LoEntrego · API — ubicar una dirección con Google Geocoding y saber en qué área, localidad y UPZ cae
//  · La llave vive solo en el servidor (/srv/loentrego/.env → GOOGLE_GEOCODING_KEY), restringida a la IP del VPS.
//  · Las coordenadas se usan en el momento para saber el área y la localidad/UPZ, y no se guardan en ninguna parte.
//  · GEOCODING_URL permite apuntar a un simulador en las pruebas (nunca en producción).
'use strict';
const { uno } = require('./db');
const { falla } = require('./http');

const URL_GEO = process.env.GEOCODING_URL || 'https://maps.googleapis.com/maps/api/geocode/json';
// Solo sirven resultados con número de puerta; "el centro del barrio" no basta para entregar
const PRECISOS = new Set(['ROOFTOP', 'RANGE_INTERPOLATED']);

// Dirección escrita → { lat, lon, formateada }. Si no se puede ubicar, error 422 con el campo marcado.
async function ubicar(direccion, municipio, campo = 'direccion') {
  const llave = process.env.GOOGLE_GEOCODING_KEY;
  if (!llave) throw falla(503, 'La ubicación de direcciones no está configurada en el servidor');
  const q = new URLSearchParams({
    address: [direccion, municipio, 'Colombia'].filter(Boolean).join(', '),
    components: 'country:CO', region: 'co', language: 'es', key: llave,
  });
  let d;
  try {
    const r = await fetch(`${URL_GEO}?${q}`, { signal: AbortSignal.timeout(6000) });
    d = await r.json();
  } catch {
    throw falla(503, 'No pudimos ubicar la dirección en este momento. Intenta de nuevo en un minuto.');
  }
  if (d.status === 'ZERO_RESULTS') throw falla(422, 'No encontramos esa dirección', { campos: { [campo]: 'No encontramos esa dirección. Revisa calle y número.' } });
  if (d.status !== 'OK' || !d.results || !d.results.length) {
    console.error(new Date().toISOString(), 'Geocoding respondió', d.status, d.error_message || '');   // nunca se registra la llave
    throw falla(503, 'No pudimos ubicar la dirección en este momento. Intenta de nuevo en un minuto.');
  }
  const r0 = d.results[0];
  if (!PRECISOS.has(r0.geometry.location_type)) {
    throw falla(422, 'Dirección incompleta', { campos: { [campo]: 'Escribe la dirección completa: calle, número y placa (ej. Cra 13 # 45-20).' } });
  }
  return { lat: r0.geometry.location.lat, lon: r0.geometry.location.lng, formateada: r0.formatted_address };
}

// Punto → área activa (con su tarifa) y la localidad y UPZ donde cae. Fuera de las áreas activas → error 422.
// Solo se guarda el nombre del territorio, nunca el punto.
async function ubicarEnArea(punto, campo = 'direccion') {
  const area = await uno('SELECT * FROM area_para_punto($1, $2)', [punto.lat, punto.lon]);
  if (!area) throw falla(422, 'Fuera de cobertura', { campos: { [campo]: 'Esa dirección está fuera de nuestra zona de cobertura.' } });
  const t = await uno('SELECT * FROM territorio_para_punto($1, $2)', [punto.lat, punto.lon]);
  return { area, localidad_id: t ? t.localidad_id : null, upz_id: t ? t.upz_id : null };
}

module.exports = { ubicar, ubicarEnArea };
