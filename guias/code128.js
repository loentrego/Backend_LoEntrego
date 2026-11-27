// =====================================================================
//  Code 128 (juego B), sin librerías.
//  Devuelve los anchos de barras y espacios para dibujarlos en el PDF.
//  Es el mismo algoritmo que usa la etiqueta de Branding (etiquetas/code128.js).
// =====================================================================
'use strict';

// Anchos barra/espacio de cada símbolo (0..105)
const P = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232').split(' ');
const PARADA = '2331112';
const INICIO_B = 104;

/** Secuencia de anchos en módulos: barra, espacio, barra… (empieza y termina en barra). */
function anchos(texto) {
  const valores = [...String(texto)].map((c) => {
    const v = c.charCodeAt(0) - 32;
    if (v < 0 || v > 94) throw new Error(`Carácter no admitido en Code 128 B: ${c}`);
    return v;
  });
  const suma = valores.reduce((s, v, i) => s + v * (i + 1), INICIO_B);
  const simbolos = [INICIO_B, ...valores, suma % 103];
  return (simbolos.map((s) => P[s]).join('') + PARADA).split('').map(Number);
}

module.exports = { anchos };
