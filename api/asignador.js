// LoEntrego · API — motor de la asignación semiautomática de recogidas (función pura: no toca la base)
//
//  Entrada: el equipo del día (con zonas y tope propio opcionales), las paradas por asignar (un comercio con todos sus
//  pedidos por recoger), lo que cada repartidor ya lleva, su historial de 30 días y las reglas del admin.
//  Salida: una propuesta por repartidor con el porqué de cada parada, y lo que no se pudo asignar (y por qué).
//
//  Cómo reparte (recorridos completos, no migajas):
//   1. Un comercio va entero a una sola persona; si ya tiene quién lo recoja hoy, sigue con él.
//   2. Cada repartidor arranca su recorrido en un punto: lo que ya lleva hoy o, si va vacío, el comercio que mejor
//      conoce / de su zona, lejos de donde arrancan los demás (así cada uno toma una parte distinta de la ciudad).
//   3. El recorrido crece con lo más cercano a sus paradas hasta llenar su capacidad: su tope propio, si no el
//      general, y si no hay topes, su parte justa del total. Así quien llega a un sector se lleva todo lo de ahí,
//      en vez de 2 aquí y 3 allá repartidos entre varios.
//   4. Al elegir la siguiente parada pesan, en este orden: la cercanía, que ya conozca el comercio (30 días: veces
//      que fue y qué tan rápido) y su zona (solo si tiene zonas).
//   5. Sin topes, lo que sobre va a quien le quede más cerca; con topes, queda sin asignar con el motivo.
//  Reglas duras (opcionales): tope de paquetes (el suyo o el general), tope de paradas y "solo su zona".
'use strict';

const R_TIERRA = 6371;
function km(a, b) {
  if (!a || !b) return null;
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R_TIERRA * Math.asin(Math.sqrt(h));
}
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const kmTxt = (d) => (d < 1 ? 'menos de 1' : d.toFixed(1).replace('.', ',')) + ' km';

// Pesos internos al elegir la siguiente parada de un recorrido
const PESOS = { cercania: 5, historial: 3, zona: 2 };

/**
 * @param {object} e
 * @param {Array<{id,nombre,zonas:string[],max_paquetes?:number|null}>} e.equipo
 * @param {Array<{comercio_id,nombre,direccion,localidad_id,localidad,upz_id,upz,punto,pedidos:string[],fijo?:string}>} e.paradas
 * @param {Object<string,{pedidos:number,paradas:Array<{nombre,punto}>}>} e.llevan
 * @param {{comercio:Object<string,number>, upz:Object<string,number>, minutos:number|null}} e.historial[repId]
 * @param {{max_pedidos?:number|null,max_comercios?:number|null,solo_su_zona:boolean}} e.reglas
 */
function proponer({ equipo, paradas, llevan = {}, historial = {}, reglas }) {
  const SIN = Infinity;
  const totalPed = paradas.reduce((n, p) => n + p.pedidos.length, 0);
  const yaLlevan = Object.values(llevan).reduce((n, l) => n + (l.pedidos || 0), 0);
  const justa = Math.max(1, Math.ceil((totalPed + yaLlevan) / Math.max(1, equipo.length)));
  const maxParadas = reglas.max_comercios || SIN;
  const R = new Map(equipo.map((r) => {
    const duro = r.max_paquetes || reglas.max_pedidos || SIN;
    return [r.id, {
      ...r, zonas: new Set(r.zonas || []),
      duro,                                        // tope que no se pasa nunca
      cap: duro === SIN ? Math.ceil(justa * 1.3) : duro,   // capacidad a llenar (sin topes: su parte justa con holgura, para no partir un sector)
      pedidos: (llevan[r.id] && llevan[r.id].pedidos) || 0,
      previas: (llevan[r.id] && llevan[r.id].paradas) || [],
      asignadas: [],
    }];
  }));

  const maxDuro = () => Math.max(...[...R.values()].map((x) => x.duro));
  // historial comparado entre repartidores
  const maxCom = (cid) => Math.max(0, ...equipo.map((r) => (historial[r.id] && historial[r.id].comercio[cid]) || 0));
  const maxUpz = (uid) => Math.max(0, ...equipo.map((r) => (historial[r.id] && historial[r.id].upz[uid]) || 0));
  const mins = equipo.map((r) => historial[r.id] && historial[r.id].minutos).filter((m) => m != null);
  const minMin = mins.length ? Math.min(...mins) : null, maxMin = mins.length ? Math.max(...mins) : null;
  function conoce(r, p) {
    const h = historial[r.id] || { comercio: {}, upz: {}, minutos: null };
    const vc = h.comercio[p.comercio_id] || 0, vu = (p.upz_id && h.upz[p.upz_id]) || 0;
    const mc = maxCom(p.comercio_id), mu = p.upz_id ? maxUpz(p.upz_id) : 0;
    const rapidez = h.minutos != null && maxMin > minMin ? 1 - (h.minutos - minMin) / (maxMin - minMin) : 0.5;
    return { s: (mc ? vc / mc : 0) * 0.65 + (mu ? vu / mu : 0) * 0.25 + (vc || vu ? rapidez * 0.1 : 0), vc, vu };
  }
  const enZona = (r, p) => (r.zonas.size ? r.zonas.has(p.localidad_id) || r.zonas.has(p.upz_id) : null);
  const paradasDe = (r) => [...r.previas, ...r.asignadas];
  function masCerca(r, p) {
    let c = null;
    for (const q of paradasDe(r)) { const d = km(p.punto, q.punto); if (d != null && (!c || d < c.d)) c = { d, nombre: q.nombre }; }
    return c;
  }
  // ¿puede llevarla? (reglas duras); blando = respetar también la capacidad a llenar
  function noPuede(r, p, blando) {
    const n = p.pedidos.length, vacio = !r.pedidos && !paradasDe(r).length;
    const limite = blando ? r.cap : r.duro;
    // un comercio más grande que todos los topes va completo a quien esté libre (nunca se parte)
    if (r.pedidos + n > limite && !(n > maxDuro() && vacio)) return `${r.nombre} llegaría a más de ${limite} paquetes`;
    if (blando && n > r.cap && r.duro < SIN && n <= maxDuro()) return `${r.nombre} no alcanza (máx. ${r.duro})`;
    if (paradasDe(r).length + 1 > maxParadas) return `${r.nombre} ya tiene ${maxParadas} paradas`;
    if (reglas.solo_su_zona && enZona(r, p) === false) return `queda fuera de las zonas de ${r.nombre}`;
    return null;
  }
  function razonesDe(r, p, extra) {
    const out = [];
    if (extra) out.push(extra);
    const c = masCerca(r, p); if (c && c.d < 3 && !extra) out.push(`Cerca de ${c.nombre} (${kmTxt(c.d)})`);
    const k = conoce(r, p);
    if (k.vc) out.push(`Lo recogió ${plural(k.vc, 'vez', 'veces')} en 30 días`);
    else if (k.vu) out.push(`Conoce la zona: ${plural(k.vu, 'recogida', 'recogidas')} en ${p.upz || 'esa UPZ'}`);
    if (enZona(r, p)) out.push(`Está en su zona${p.upz && r.zonas.has(p.upz_id) ? ` (${p.upz})` : p.localidad ? ` (${p.localidad})` : ''}`);
    if (p.pedidos.length > r.duro) out.unshift(`Más grande que todos los topes: va completo a quien estaba libre`);
    return out.slice(0, 2).length ? out.slice(0, 2) : ['Tenía espacio en su recorrido'];
  }
  const dar = (r, p, razones) => { r.asignadas.push({ ...p, razones }); r.pedidos += p.pedidos.length; };

  let quedan = [...paradas];
  // 1. si el comercio ya tiene quién lo recoja hoy (y trabaja hoy), sigue con él
  quedan = quedan.filter((p) => { const f = p.fijo && R.get(p.fijo); if (f) { dar(f, p, ['Ya va a recoger en este comercio hoy']); return false; } return true; });

  // 2. punto de arranque de quien va vacío: lo que mejor conoce / su zona, lejos de donde arrancan los demás
  const arranques = [...R.values()].filter((r) => paradasDe(r).length).flatMap((r) => paradasDe(r).map((q) => q.punto)).filter(Boolean);
  const vacios = [...R.values()].filter((r) => !paradasDe(r).length)
    .sort((a, b) => (b.zonas.size - a.zonas.size) || ((historial[b.id] ? 1 : 0) - (historial[a.id] ? 1 : 0)));
  for (const r of vacios) {
    let mejor = null;
    for (const p of quedan) {
      if (noPuede(r, p, true)) continue;
      const lejos = arranques.length ? Math.min(...arranques.map((a) => km(a, p.punto) ?? 0)) : 0;
      const z = enZona(r, p);
      const s = conoce(r, p).s * 3 + (z ? 2 : 0) + Math.min(lejos, 15) / 5 + (p.pedidos.length / Math.max(1, r.cap)) * 0.5;
      if (!mejor || s > mejor.s) mejor = { p, s };
    }
    if (!mejor) continue;
    dar(r, mejor.p, razonesDe(r, mejor.p, conoce(r, mejor.p).vc || enZona(r, mejor.p) ? null : 'Empieza aquí su recorrido'));
    quedan = quedan.filter((x) => x !== mejor.p);
    if (mejor.p.punto) arranques.push(mejor.p.punto);
  }

  // 3. crecer cada recorrido con lo más cercano hasta llenar su capacidad
  const puntaje = (r, p) => {
    const c = masCerca(r, p), z = enZona(r, p);
    const cerca = c ? Math.exp(-c.d / 2) : 0.2;   // a 1 km ~0,6 · a 2 km ~0,37 · a 5 km ~0,08
    const llena = Math.min(1, (r.pedidos + p.pedidos.length) / r.cap) * 0.3;   // preferir completar al que ya está cerca de llenarse
    return PESOS.cercania * cerca + PESOS.historial * conoce(r, p).s + PESOS.zona * (z == null ? 0 : z ? 1 : -0.5) + llena;
  };
  const crecer = (blando) => {
    for (;;) {
      let mejor = null;
      for (const p of quedan) for (const r of R.values()) {
        if (noPuede(r, p, blando)) continue;
        const s = puntaje(r, p);
        if (!mejor || s > mejor.s) mejor = { r, p, s };
      }
      if (!mejor) return;
      dar(mejor.r, mejor.p, razonesDe(mejor.r, mejor.p));
      quedan = quedan.filter((x) => x !== mejor.p);
    }
  };
  crecer(true);    // llenar capacidades
  crecer(false);   // lo que sobre: a quien le quede más cerca, sin pasar los topes duros

  const sinAsignar = quedan.map((p) => {
    const noPor = [...R.values()].map((r) => noPuede(r, p, false)).filter(Boolean);
    const razon = !equipo.length ? 'No hay repartidores marcados para hoy'
      : noPor.length && noPor.every((m) => /fuera de las zonas/.test(m)) ? 'Queda fuera de las zonas de todos (regla "solo su zona")'
      : p.pedidos.length > Math.max(...[...R.values()].map((r) => r.duro)) ? `Tiene ${p.pedidos.length} pedidos (más que el tope) y nadie está libre`
      : 'Todos llegaron a su tope de paquetes o de paradas';
    return { ...p, razon };
  });

  return {
    resumen: { pedidos: totalPed, paradas: paradas.length, repartidores: equipo.length, sin_asignar: sinAsignar.reduce((n, p) => n + p.pedidos.length, 0) },
    por_repartidor: [...R.values()].map((r) => ({
      id: r.id, nombre: r.nombre, zonas: [...r.zonas], tope: r.duro === SIN ? null : r.duro,
      ya_tenia: (llevan[r.id] && llevan[r.id].pedidos) || 0,
      pedidos: r.asignadas.reduce((n, p) => n + p.pedidos.length, 0),
      paradas: r.asignadas.map((p) => ({ comercio_id: p.comercio_id, nombre: p.nombre, direccion: p.direccion, localidad: p.localidad, upz: p.upz, pedidos: p.pedidos, razones: p.razones })),
    })),
    sin_asignar: sinAsignar.map((p) => ({ comercio_id: p.comercio_id, nombre: p.nombre, direccion: p.direccion, localidad: p.localidad, upz: p.upz, pedidos: p.pedidos, razon: p.razon })),
  };
}

module.exports = { proponer, km, PESOS };
