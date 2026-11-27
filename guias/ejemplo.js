// Genera guías de ejemplo en guias/salida/ (no se suben al repositorio).
//   npm run guia:ejemplo
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { generarGuias } = require('./etiqueta-pdf');
const { formatear, sugerirPrefijo } = require('./codigos');

const prefijo = sugerirPrefijo('Camilo Restrepo');   // CRE
const pedidos = [
  { codigo: formatear(prefijo, 42), nombre: 'Andrea Gómez', telefono: '3001234567', direccion: 'Calle 72 #10-34, apto 501',
    notas: 'Portería, preguntar por Sr. Gómez', zona: 'Chapinero', municipio: 'bogota', cobro: 45000 },
  { codigo: formatear(prefijo, 43), nombre: 'Julián Ríos', telefono: '3104445566', direccion: 'Carrera 15 #8-21, casa 4, conjunto Los Robles',
    zona: 'Funza centro', municipio: 'funza', cobro: 0 },
];

(async () => {
  const salida = path.join(__dirname, 'salida');
  fs.mkdirSync(salida, { recursive: true });
  for (const version of ['tinta', 'color']) {
    const pdf = await generarGuias(pedidos, { version });
    const archivo = path.join(salida, `guias-${version}.pdf`);
    fs.writeFileSync(archivo, pdf);
    console.log(`${archivo}  (${pedidos.length} guías, ${(pdf.length / 1024).toFixed(0)} KB)`);
  }
})();
