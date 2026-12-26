// Pruebas del motor de asignación de recogidas: node --test api/asignador.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { proponer } = require('./asignador');

const REGLAS = { max_pedidos: 20, max_comercios: 5, solo_su_zona: false, peso_zona: 4, peso_historial: 3, peso_cercania: 3, peso_carga: 3 };
const P = (lat, lon) => ({ lat, lon });
// Norte (Usaquén ~4.70), centro (Chapinero ~4.64), sur (Kennedy ~4.62,-74.15)
const paradas = [
  { comercio_id: 'n1', nombre: 'Norte 1', localidad_id: 'usaquen', upz_id: 'u1', punto: P(4.700, -74.040), pedidos: ['a', 'b', 'c'] },
  { comercio_id: 'n2', nombre: 'Norte 2', localidad_id: 'usaquen', upz_id: 'u1', punto: P(4.705, -74.045), pedidos: ['d', 'e'] },
  { comercio_id: 'n3', nombre: 'Norte 3', localidad_id: 'usaquen', upz_id: 'u2', punto: P(4.710, -74.035), pedidos: ['f'] },
  { comercio_id: 'c1', nombre: 'Centro 1', localidad_id: 'chapinero', upz_id: 'c97', punto: P(4.640, -74.065), pedidos: ['g', 'h', 'i', 'j'] },
  { comercio_id: 'c2', nombre: 'Centro 2', localidad_id: 'chapinero', upz_id: 'c97', punto: P(4.645, -74.062), pedidos: ['k'] },
  { comercio_id: 's1', nombre: 'Sur 1', localidad_id: 'kennedy', upz_id: 'k80', punto: P(4.620, -74.150), pedidos: ['l', 'm'] },
  { comercio_id: 's2', nombre: 'Sur 2', localidad_id: 'kennedy', upz_id: 'k80', punto: P(4.625, -74.155), pedidos: ['n', 'o', 'p'] },
  { comercio_id: 's3', nombre: 'Sur 3', localidad_id: 'kennedy', upz_id: 'k81', punto: P(4.615, -74.145), pedidos: ['q'] },
];
const equipo = [
  { id: 'ana', nombre: 'Ana', zonas: ['usaquen'] },
  { id: 'beto', nombre: 'Beto', zonas: [] },
  { id: 'caro', nombre: 'Caro', zonas: ['kennedy'] },
];

test('cada zona va con quien la tiene; lo demás, a quien conoce el comercio', () => {
  const historial = { beto: { comercio: { c1: 8, c2: 3 }, upz: { c97: 11 }, minutos: 35 } };
  const r = proponer({ equipo, paradas, historial, reglas: REGLAS });
  const de = (id) => r.por_repartidor.find((x) => x.id === id).paradas.map((p) => p.comercio_id).sort();
  assert.deepStrictEqual(de('ana'), ['n1', 'n2', 'n3']);
  assert.deepStrictEqual(de('caro'), ['s1', 's2', 's3']);
  assert.deepStrictEqual(de('beto'), ['c1', 'c2']);
  assert.strictEqual(r.resumen.sin_asignar, 0);
  const c1 = r.por_repartidor.find((x) => x.id === 'beto').paradas.find((p) => p.comercio_id === 'c1');
  assert.ok(c1.razones.some((t) => /8 veces/.test(t)), c1.razones.join(' / '));
});

test('sin zonas ni historial, arma recorridos por cercanía y reparte la carga', () => {
  const sinZonas = equipo.map((e) => ({ ...e, zonas: [] }));
  const r = proponer({ equipo: sinZonas, paradas, reglas: REGLAS });
  const grupo = (cid) => r.por_repartidor.find((x) => x.paradas.some((p) => p.comercio_id === cid)).id;
  assert.strictEqual(grupo('s1'), grupo('s2'));          // las del sur juntas
  assert.strictEqual(grupo('n1'), grupo('n2'));          // las del norte juntas
  assert.notStrictEqual(grupo('s1'), grupo('n1'));       // norte y sur no le tocan al mismo
  const cargas = r.por_repartidor.map((x) => x.pedidos);
  assert.ok(Math.max(...cargas) <= 10, `cargas ${cargas}`);
});

test('respeta los topes y "solo su zona", y dice por qué no asignó', () => {
  const r = proponer({ equipo: [equipo[0]], paradas, reglas: { ...REGLAS, solo_su_zona: true } });
  assert.deepStrictEqual(r.por_repartidor[0].paradas.map((p) => p.comercio_id).sort(), ['n1', 'n2', 'n3']);
  assert.strictEqual(r.sin_asignar.length, 5);
  assert.ok(r.sin_asignar.every((p) => /solo su zona/.test(p.razon)));
  const t = proponer({ equipo: [{ id: 'x', nombre: 'X', zonas: [] }], paradas, reglas: { ...REGLAS, max_comercios: 2 } });
  assert.strictEqual(t.por_repartidor[0].paradas.length, 2);
  assert.ok(t.sin_asignar.every((p) => /tope/.test(p.razon)));
});

test('un comercio que ya tiene quién lo recoja hoy sigue con él', () => {
  const ps = paradas.map((p) => (p.comercio_id === 's1' ? { ...p, fijo: 'ana' } : p));
  const r = proponer({ equipo, paradas: ps, reglas: REGLAS });
  const s1 = r.por_repartidor.find((x) => x.id === 'ana').paradas.find((p) => p.comercio_id === 's1');
  assert.ok(s1 && /Ya va a recoger/.test(s1.razones[0]));
});

test('sin equipo: nada se asigna y lo explica', () => {
  const r = proponer({ equipo: [], paradas, reglas: REGLAS });
  assert.strictEqual(r.sin_asignar.length, paradas.length);
  assert.ok(/No hay repartidores/.test(r.sin_asignar[0].razon));
});

test('topes opcionales: el tope propio de cada repartidor manda; sin topes no queda nada sin asignar', () => {
  const total = paradas.reduce((n, p) => n + p.pedidos.length, 0);
  const libres = proponer({ equipo, paradas, reglas: { ...REGLAS, max_pedidos: null, max_comercios: null } });
  assert.strictEqual(libres.sin_asignar.length, 0);
  assert.strictEqual(libres.por_repartidor.reduce((n, r) => n + r.pedidos, 0), total);
  assert.ok(libres.por_repartidor.every((r) => r.tope === null));
  const conTope = proponer({ equipo: equipo.map((r, i) => (i === 0 ? { ...r, max_paquetes: 3 } : r)), paradas, reglas: { ...REGLAS, max_pedidos: null, max_comercios: null } });
  const ana = conTope.por_repartidor[0];
  assert.strictEqual(ana.tope, 3);
  assert.ok(ana.pedidos <= 3, `llevó ${ana.pedidos}`);
});

test('quien llega a un sector se lleva todo lo de ahí (no 2 aquí y 3 allá entre varios)', () => {
  const C = { N: [4.70, -74.04], C: [4.64, -74.065], S: [4.62, -74.15] };
  const ps = []; let k = 0;
  for (const [z, n] of [['N', 7], ['C', 4], ['S', 5]]) for (let i = 0; i < n; i++) {
    ps.push({ comercio_id: z + i, nombre: z + i, punto: P(C[z][0] + (i % 3) * 0.004, C[z][1] + (i % 2) * 0.004), pedidos: Array.from({ length: 1 + (k++ % 3) }, (_, j) => z + i + j) });
  }
  const r = proponer({ equipo: equipo.map((e) => ({ ...e, zonas: [] })), paradas: ps, reglas: { solo_su_zona: false } });
  for (const z of ['N', 'C', 'S']) {
    const de = new Set(r.por_repartidor.filter((x) => x.paradas.some((p) => p.comercio_id.startsWith(z))).map((x) => x.id));
    assert.strictEqual(de.size, 1, `el sector ${z} quedó partido`);
  }
  assert.strictEqual(r.resumen.sin_asignar, 0);
});
