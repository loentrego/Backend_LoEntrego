// LoEntrego · API — motor de la asignación semiautomática de recogidas (función pura: no toca la base)
//
//  Entrada: el equipo del día (con sus zonas preferidas), las paradas por asignar (un comercio con sus pedidos por
//  recoger), lo que cada repartidor ya lleva, su historial de 30 días y las reglas del admin.
//  Salida: una propuesta por repartidor con el porqué de cada parada, y lo que no se pudo asignar (y por qué).
//
//  Cada parada se le da al repartidor con mejor puntaje. El puntaje suma cuatro criterios, cada uno de 0 a 1,
//  multiplicado por un peso interno (el admin no los toca; ver PESOS):
//   · zona:      cae en sus zonas (1), no cae (0); sin zonas elegidas cuenta neutro (0,5).
//   · historial: cuántas veces lo recogió en 30 días en ese comercio y en esa UPZ, comparado con el resto, y qué tan
//                rápido suele recoger desde que se le asigna.
//   · cercanía:  qué tan cerca queda de sus otras paradas de hoy (para armar un recorrido con sentido).
//   · carga:     cuánto le cabe todavía (reparte parejo).
//  Reglas duras (todas opcionales): tope de paquetes de cada repartidor (el suyo o, si no tiene, el general), tope de
//  paradas y, si el admin lo pide, "solo su zona". Un tope vacío es sin límite.
//  Un comercio va completo a un solo repartidor (todas sus recogidas de hoy en una sola parada).
'use strict';

// Pesos internos. Primero quien conoce el comercio; luego repartir parejo (nadie con 5 mientras otro tiene 0)
// y que quede cerca de sus otras paradas; la zona solo cuenta para quien tenga zonas elegidas.
const PESOS = { historial: 5, carga: 4, cercania: 3, zona: 3 };

const R_TIERRA = 6371;
function km(a, b) {
  if (!a || !b) return null;
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R_TIERRA * Math.asin(Math.sqrt(h));
}
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

/**
 * @param {object} e
 * @param {Array<{id,nombre,zonas:string[],max_paquetes?:number|null}>} e.equipo   max_paquetes = tope propio de ese día
 * @param {Array<{comercio_id,nombre,direccion,localidad_id,localidad,upz_id,upz,punto,pedidos:string[],fijo?:string}>} e.paradas   fijo = repartidor que ya recoge ahí
 * @param {Object<string,{pedidos:number,paradas:Array<{nombre,punto}>}>} e.llevan    lo que ya tiene cada repartidor
 * @param {{comercio:Object<string,number>, upz:Object<string,number>, minutos:number|null}} e.historial[repId]
 * @param {{max_pedidos,max_comercios,solo_su_zona,peso_zona,peso_historial,peso_cercania,peso_carga}} e.reglas
 */
function proponer({ equipo, paradas, llevan = {}, historial = {}, reglas }) {
  const W = PESOS;
  const SIN = Infinity;
  const topeDe = (r) => r.max_paquetes || reglas.max_pedidos || SIN;          // el suyo, si no el general, si no sin límite
  const maxParadas = reglas.max_comercios || SIN;
  const totalPed = paradas.reduce((n, p) => n + p.pedidos.length, 0);
  const referencia = Math.max(1, Math.ceil((totalPed + Object.values(llevan).reduce((n, l) => n + (l.pedidos || 0), 0)) / Math.max(1, equipo.length)));
  const estado = new Map(equipo.map((r) => [r.id, {
    ...r, zonas: new Set(r.zonas || []), tope: topeDe(r),
    pedidos: (llevan[r.id] && llevan[r.id].pedidos) || 0,
    paradasPrevias: (llevan[r.id] && llevan[r.id].paradas) || [],
    asignadas: [],
  }]));
  // para comparar el historial entre repartidores
  const maxCom = (cid) => Math.max(0, ...equipo.map((r) => (historial[r.id] && historial[r.id].comercio[cid]) || 0));
  const maxUpz = (uid) => Math.max(0, ...equipo.map((r) => (historial[r.id] && historial[r.id].upz[uid]) || 0));
  const minutosDe = equipo.map((r) => historial[r.id] && historial[r.id].minutos).filter((m) => m != null);
  const minMin = minutosDe.length ? Math.min(...minutosDe) : null, maxMin = minutosDe.length ? Math.max(...minutosDe) : null;

  function evaluar(r, p) {
    const n = p.pedidos.length;
    const vacio = r.pedidos === 0 && !r.paradasPrevias.length && !r.asignadas.length;
    const grande = n > r.tope;   // un comercio que por sí solo pasa el tope: va completo a alguien libre
    if (r.pedidos + n > r.tope && !(grande && vacio)) return { no: grande ? `tiene ${n} pedidos (más que el tope de ${r.tope}) y nadie está libre` : `${r.nombre} llegaría a más de ${r.tope} paquetes` };
    if (r.paradasPrevias.length + r.asignadas.length + 1 > maxParadas) return { no: `${r.nombre} ya tiene ${maxParadas} paradas` };
    const enZona = r.zonas.size ? (r.zonas.has(p.localidad_id) || r.zonas.has(p.upz_id)) : null;
    if (reglas.solo_su_zona && enZona === false) return { no: `queda fuera de las zonas de ${r.nombre}` };
    const h = historial[r.id] || { comercio: {}, upz: {}, minutos: null };
    const vecesCom = h.comercio[p.comercio_id] || 0, vecesUpz = (p.upz_id && h.upz[p.upz_id]) || 0;
    const mc = maxCom(p.comercio_id), mu = p.upz_id ? maxUpz(p.upz_id) : 0;
    const rapidez = h.minutos != null && maxMin > minMin ? 1 - (h.minutos - minMin) / (maxMin - minMin) : 0.5;
    const s = {
      zona: enZona == null ? 0.5 : enZona ? 1 : 0,
      historial: (mc ? vecesCom / mc : 0) * 0.6 + (mu ? vecesUpz / mu : 0) * 0.25 + rapidez * 0.15,
      cercania: 0.5,
      // parejo: por encima de su parte justa (o de su tope) resta, así no se le carga todo al mismo
      carga: Math.max(-1, 1 - (r.pedidos + n / 2) / Math.min(r.tope, referencia)),
    };
    // cercanía: a la parada más cercana que ya tenga hoy
    let cerca = null;
    for (const q of [...r.paradasPrevias, ...r.asignadas]) {
      const d = km(p.punto, q.punto);
      if (d != null && (!cerca || d < cerca.d)) cerca = { d, nombre: q.nombre };
    }
    if (cerca) s.cercania = Math.exp(-cerca.d / 3);   // a 3 km pesa ~37 %, a 1 km ~72 %
    const total = W.zona * s.zona + W.historial * s.historial + W.cercania * s.cercania + W.carga * s.carga;
    // el porqué, en palabras (los dos criterios que más aportaron)
    const razones = [];
    if (enZona) razones.push({ peso: W.zona, txt: `Está en su zona${p.upz && r.zonas.has(p.upz_id) ? ` (${p.upz})` : p.localidad ? ` (${p.localidad})` : ''}` });
    if (vecesCom) razones.push({ peso: W.historial * (vecesCom / (mc || 1)) * 0.9, txt: `Lo recogió ${plural(vecesCom, 'vez', 'veces')} en 30 días` });
    else if (vecesUpz) razones.push({ peso: W.historial * (vecesUpz / (mu || 1)) * 0.5, txt: `Conoce la zona: ${plural(vecesUpz, 'recogida', 'recogidas')} en ${p.upz || 'esa UPZ'} este mes` });
    if (cerca && cerca.d < 2.5) razones.push({ peso: W.cercania * s.cercania, txt: `Cerca de ${cerca.nombre} (${cerca.d < 1 ? 'menos de 1' : cerca.d.toFixed(1).replace('.', ',')} km)` });
    if (!razones.length) razones.push({ peso: W.carga * s.carga, txt: r.pedidos ? 'Tenía espacio para más' : 'Estaba libre' });
    const txt = razones.sort((a, b) => b.peso - a.peso).slice(0, 2).map((x) => x.txt);
    if (grande) txt.unshift(`Pasa el tope de ${r.tope}: va completo a quien estaba libre`);
    return { total: total - (grande ? 0.01 : 0), razones: txt.slice(0, 2) };
  }

  const sinAsignar = [];
  // primero las paradas grandes (las más difíciles de acomodar), luego por zona para que salgan juntas
  const orden = [...paradas].sort((a, b) => b.pedidos.length - a.pedidos.length || String(a.upz_id || a.localidad_id).localeCompare(String(b.upz_id || b.localidad_id)));
  for (const p of orden) {
    // si ese comercio ya tiene quién lo recoja hoy (y trabaja hoy), sus pedidos nuevos van con él: una sola parada
    const fijo = p.fijo && estado.get(p.fijo);
    if (fijo) {
      fijo.asignadas.push({ ...p, razones: ['Ya va a recoger en este comercio hoy'] });
      fijo.pedidos += p.pedidos.length;
      continue;
    }
    let mejor = null; const noPor = [];
    for (const r of estado.values()) {
      const v = evaluar(r, p);
      if (v.no) { noPor.push(v.no); continue; }
      if (!mejor || v.total > mejor.v.total) mejor = { r, v };
    }
    if (!mejor) {
      const motivo = !equipo.length ? 'No hay repartidores marcados para hoy'
        : noPor.every((m) => /fuera de las zonas/.test(m)) ? 'Queda fuera de las zonas de todos (regla "solo su zona")'
        : noPor.find((m) => /tope/.test(m)) || 'Todos llegaron a su tope de pedidos o de paradas';
      sinAsignar.push({ ...p, razon: motivo }); continue;
    }
    mejor.r.asignadas.push({ ...p, razones: mejor.v.razones });
    mejor.r.pedidos += p.pedidos.length;
  }

  const porRepartidor = [...estado.values()].map((r) => ({
    id: r.id, nombre: r.nombre, zonas: [...r.zonas], tope: r.tope === SIN ? null : r.tope,
    ya_tenia: (llevan[r.id] && llevan[r.id].pedidos) || 0,
    pedidos: r.asignadas.reduce((n, p) => n + p.pedidos.length, 0),
    paradas: r.asignadas.map((p) => ({ comercio_id: p.comercio_id, nombre: p.nombre, direccion: p.direccion, localidad: p.localidad, upz: p.upz, pedidos: p.pedidos, razones: p.razones })),
  }));
  return {
    resumen: { pedidos: paradas.reduce((n, p) => n + p.pedidos.length, 0), paradas: paradas.length, repartidores: equipo.length,
      sin_asignar: sinAsignar.reduce((n, p) => n + p.pedidos.length, 0) },
    por_repartidor: porRepartidor,
    sin_asignar: sinAsignar.map((p) => ({ comercio_id: p.comercio_id, nombre: p.nombre, direccion: p.direccion, localidad: p.localidad, upz: p.upz, pedidos: p.pedidos, razon: p.razon })),
  };
}

module.exports = { proponer, km, PESOS };
