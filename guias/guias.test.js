// Pruebas del generador de guías:  npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatear, leer, esValido, sugerirPrefijo, siguienteCodigo } = require('./codigos');
const { generarGuias } = require('./etiqueta-pdf');
const { anchos } = require('./code128');

test('formato del código: 3 letras + 7 dígitos', () => {
  assert.equal(formatear('cre', 42), 'CRE-0000042');
  assert.equal(formatear('LOE', 9999999), 'LOE-9999999');
  assert.throws(() => formatear('CR', 1));
  assert.throws(() => formatear('CRE', 0));
  assert.throws(() => formatear('CRE', 10000000));
  assert.deepEqual(leer('cre-0000042'), { prefijo: 'CRE', numero: 42 });
  assert.equal(esValido('LE-1040'), false);
});

test('prefijo sugerido a partir del nombre, sin repetir', () => {
  assert.equal(sugerirPrefijo('Camilo Restrepo'), 'CRE');
  assert.equal(sugerirPrefijo('Camilo Restrepo', ['CRE']), 'CRS');
  assert.equal(sugerirPrefijo('Ñoño Íñiguez'), 'NIN');
  assert.notEqual(sugerirPrefijo('Lorena Oeste'), 'LOE');   // LOE es de los pedidos sin repartidor
  const usados = [];
  for (let i = 0; i < 40; i++) usados.push(sugerirPrefijo('Ana Ruiz', usados));
  assert.equal(new Set(usados).size, 40);
  assert.ok(usados.every((p) => /^[A-Z]{3}$/.test(p)));
});

test('siguienteCodigo usa el contador del repartidor o la secuencia general', async () => {
  const consultas = [];
  const db = { query: async (sql, v) => {
    consultas.push(sql);
    if (sql.includes('nextval')) return { rows: [{ n: '1043' }] };
    if (sql.includes('UPDATE repartidores')) return { rows: v[0] === 'r1' ? [{ prefijo: 'CRE', contador_pedidos: 7 }] : [] };
    return { rows: [] };
  } };
  assert.equal(await siguienteCodigo(db, 'r1'), 'CRE-0000007');
  assert.equal(await siguienteCodigo(db, null), 'LOE-0001043');
  await assert.rejects(siguienteCodigo(db, 'sin-prefijo'));
  assert.match(consultas[0], /contador_pedidos = contador_pedidos \+ 1/);
});

test('Code 128 termina en barra y tiene el largo esperado', () => {
  const a = anchos('CRE-0000042');
  assert.equal(a.length % 2, 1);
  assert.equal(a.reduce((s, x) => s + x, 0), 11 * (11 + 3) + 2);   // 11 módulos por símbolo + parada de 13
});

test('genera un PDF de 10 × 5 cm con una página por guía', async () => {
  const pedido = { codigo: 'CRE-0000042', nombre: 'Andrea Gómez', telefono: '3001234567', direccion: 'Calle 72 #10-34',
    zona: 'Chapinero', municipio: 'bogota', cobro: 45000 };
  for (const version of ['tinta', 'color']) {
    const pdf = await generarGuias([pedido, { ...pedido, codigo: 'CRE-0000043', cobro: 0 }], { version });
    const texto = pdf.toString('latin1');
    assert.equal(texto.slice(0, 5), '%PDF-');
    assert.equal((texto.match(/\/Type \/Page\b/g) || []).length, 2);
    assert.match(texto, /\/MediaBox \[0 0 283\.46\d* 141\.73\d*\]/);
  }
  await assert.rejects(generarGuias([]));
});
