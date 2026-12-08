// =====================================================================
//  LoEntrego · Guía de envío en PDF (10 × 5 cm: ancho × alto)
//
//  Dibuja la misma etiqueta que diseñó Branding (branding_loentrego/etiquetas):
//    cabecera con logo y código · destinatario a la izquierda ·
//    destino (zona y área) y cobro a la derecha ·
//    franja con las muescas de la guía y el código de barras Code 128.
//  Dos versiones:
//    'tinta' → solo negro, para impresora térmica o láser (por defecto)
//    'color' → con los colores de la marca
//
//  Uso:
//    const { generarGuias } = require('./guias/etiqueta-pdf');
//    const pdf = await generarGuias([pedido1, pedido2], { version: 'tinta' });  // Buffer, una guía por página
//
//  Campos de cada pedido (los mismos de PedidoDetalle en la API):
//    codigo, nombre, telefono, direccion, notas, zona, area, cobro, fecha_entrega (AAAA-MM-DD)
//  generarHojas(pedidos) → las mismas etiquetas en hojas carta (8 por hoja) con líneas de corte y holgura.
//  Se usa PDFKit (sin navegador): rápido y liviano para el VPS.
// =====================================================================
'use strict';

const path = require('node:path');
const PDFDocument = require('pdfkit');
const { anchos } = require('./code128');

const MM = 72 / 25.4;                       // puntos PDF por milímetro
const mm = (v) => v * MM;
const ANCHO = 100, ALTO = 50;               // mm
const ALTO_TOP = 9, ALTO_PIE = 10.5;        // filas de la etiqueta (igual que el CSS)

const FUENTES = path.join(path.dirname(require.resolve('@fontsource/outfit/package.json')), 'files');
const FUENTES_INTER = path.join(path.dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const RECURSOS = path.join(__dirname, 'recursos');
const LOGO = { tinta: path.join(RECURSOS, 'logo-negro.png'), color: path.join(RECURSOS, 'logo-blanco.png') };
const LOGO_PROP = 374 / 1383;               // alto / ancho del logo

const AREAS = { bogota: 'Bogotá', funza: 'Funza', soacha: 'Soacha' };   // areas.id → nombre

const TEMAS = {
  tinta: { fondo: null, texto: '#000000', suave: '#333333', acento: '#000000', linea: '#000000', lineaDash: false,
    cobrarFondo: '#000000', cobrarTexto: '#FFFFFF', pagado: '#000000', destinoBorde: '#000000', destinoFondo: null, pin: '#000000', destinoSub: '#333333' },
  color: { fondo: ['#3422A8', '#1B1370'], texto: '#FFFFFF', suave: '#CFC8F7', acento: '#B5DB2E', linea: '#FFFFFF', lineaOpacidad: 0.28, lineaDash: true,
    cobrarFondo: '#B5DB2E', cobrarTexto: '#12092E', pagado: '#B5DB2E', destinoBorde: '#FFFFFF', destinoBordeOpacidad: 0.35, destinoFondo: '#FFFFFF', destinoFondoOpacidad: 0.08, pin: '#B5DB2E', destinoSub: '#B5DB2E' },
};

// Íconos (viewBox 24×24), los mismos de la etiqueta HTML
const ICONO_TEL = 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2';
const ICONO_PIN = 'M12 22s-7-6.4-7-12a7 7 0 0 1 14 0c0 5.6-7 12-7 12Z';

const pesos = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-CO');
const celular = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}` : d; };

// '2026-12-08' → 'mar 8 dic 2026' (sin pasar por la zona horaria del servidor)
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
function fechaCorta(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return '';
  return `${DIAS[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()]} ${+m[3]} ${MESES[+m[2] - 1]} ${m[1]}`;
}

function registrarFuentes(doc) {
  doc.registerFont('Outfit-700', path.join(FUENTES, 'outfit-latin-700-normal.woff'));
  doc.registerFont('Outfit-800', path.join(FUENTES, 'outfit-latin-800-normal.woff'));
  doc.registerFont('Inter-700', path.join(FUENTES_INTER, 'inter-latin-700-normal.woff'));
  doc.registerFont('Inter-Italica', path.join(FUENTES_INTER, 'inter-latin-400-italic.woff'));
}

// Texto en una sola línea: si no cabe, se corta con "…"
function unaLinea(doc, texto, ancho) {
  let t = String(texto || '');
  if (doc.widthOfString(t) <= ancho) return t;
  while (t.length && doc.widthOfString(t + '…') > ancho) t = t.slice(0, -1);
  return t.trimEnd() + '…';
}
// Texto partido en máximo `max` líneas por palabras; la última termina en "…" si sobra texto
function lineas(doc, texto, ancho, max) {
  const palabras = String(texto || '').trim().split(/\s+/).filter(Boolean);
  const out = [];
  let actual = '';
  while (palabras.length) {
    const prueba = actual ? `${actual} ${palabras[0]}` : palabras[0];
    if (doc.widthOfString(prueba) <= ancho || !actual) { actual = prueba; palabras.shift(); continue; }
    out.push(actual); actual = '';
    if (out.length === max - 1) { actual = palabras.join(' '); palabras.length = 0; }
  }
  if (actual) out.push(actual);
  return out.slice(0, max).map((l) => unaLinea(doc, l, ancho));
}
// Tamaño de letra en mm → puntos (el CSS usa font-size en mm)
const letra = (doc, fuente, tamMm) => doc.font(fuente).fontSize(mm(tamMm));
// Rótulo pequeño en mayúsculas con espaciado (PARA, COBRAR, BOGOTÁ…)
function rotulo(doc, texto, x, y, color, ancho) {
  letra(doc, 'Inter-700', 1.7).fillColor(color);
  doc.text(unaLinea(doc, texto.toUpperCase(), ancho), x, y, { lineBreak: false, characterSpacing: mm(1.7) * 0.12 });
}
function icono(doc, d, x, y, tam, color, grosor) {
  doc.save().translate(x, y).scale(tam / 24).path(d).lineWidth(grosor * 24 / tam).lineJoin('round').strokeColor(color).stroke().restore();
}

function dibujarGuia(doc, p, version) {
  const t = TEMAS[version] || TEMAS.tinta;
  const W = mm(ANCHO), H = mm(ALTO);
  const yCuerpo = mm(ALTO_TOP), yPie = mm(ALTO - ALTO_PIE);
  const paga = Number(p.cobro) > 0;

  // Fondo
  if (t.fondo) {
    // degradado a 150° como en el CSS
    const g = doc.linearGradient(W * 0.25, 0, W * 0.75, H);
    g.stop(0, t.fondo[0]).stop(1, t.fondo[1]);
    doc.rect(0, 0, W, H).fill(g);
  } else doc.rect(0, 0, W, H).fill('#FFFFFF');

  // ---------- Cabecera: logo + código ----------
  const logoW = mm(22), logoH = logoW * LOGO_PROP;
  doc.image(LOGO[version] || LOGO.tinta, mm(3), (yCuerpo - logoH) / 2, { width: logoW });
  letra(doc, 'Outfit-800', 4.6).fillColor(t.acento);
  const cod = String(p.codigo || '');
  const codW = doc.widthOfString(cod);
  doc.text(cod, W - mm(3) - codW, (yCuerpo - mm(4.6)) / 2 + mm(0.35), { lineBreak: false, characterSpacing: -mm(4.6) * 0.02 });
  // fecha de entrega, entre el logo y el código
  const fecha = fechaCorta(p.fecha_entrega);
  if (fecha) {
    const xf = mm(3) + logoW + mm(5), anchoF = W - mm(3) - codW - mm(2) - xf;
    rotulo(doc, 'Entrega', xf, mm(1.5), version === 'color' ? t.acento : t.suave, anchoF);
    letra(doc, 'Outfit-800', 3.3).fillColor(t.texto);
    doc.text(unaLinea(doc, fecha, anchoF), xf, mm(3.9), { lineBreak: false });
  }
  // línea bajo la cabecera
  doc.save().moveTo(0, yCuerpo).lineTo(W, yCuerpo).lineWidth(mm(t.lineaDash ? 0.3 : 0.4)).strokeColor(t.linea);
  if (t.lineaDash) doc.dash(mm(0.9), { space: mm(0.9) }).strokeOpacity(t.lineaOpacidad);
  doc.stroke().undash().restore();

  // ---------- Cuerpo ----------
  const x0 = mm(3), ladoW = mm(30), gap = mm(2.5);
  const xLado = W - mm(3) - ladoW, anchoPara = xLado - gap - x0;
  let y = yCuerpo + mm(2);

  // Para
  rotulo(doc, 'Para', x0, y, version === 'color' ? t.acento : t.suave, anchoPara);
  y += mm(1.7 * 1.1 + 0.6);
  letra(doc, 'Outfit-800', 4.2).fillColor(t.texto);
  doc.text(unaLinea(doc, p.nombre, anchoPara), x0, y, { lineBreak: false });
  y += mm(4.2 * 1.05 + 0.5);
  // Dirección: hasta 2 líneas (interlineado 1.12 como en el CSS); si no cabe, termina en "…"
  letra(doc, 'Outfit-700', 3.3).fillColor(t.texto);
  const lineasDir = lineas(doc, p.direccion, anchoPara, 2);
  lineasDir.forEach((l, i) => doc.text(l, x0, y + i * mm(3.3 * 1.12), { lineBreak: false }));
  y += lineasDir.length * mm(3.3 * 1.12) + mm(0.9);
  // Teléfono con ícono
  icono(doc, ICONO_TEL, x0, y + mm(0.3), mm(3), t.texto, mm(0.3));
  letra(doc, 'Outfit-800', 3.4).fillColor(t.texto);
  doc.text(celular(p.telefono), x0 + mm(4.2), y, { lineBreak: false, characterSpacing: mm(3.4) * 0.02 });
  y += mm(3.4 * 1.15 + 0.5);
  // Notas
  if (p.notas) {
    letra(doc, 'Inter-Italica', 2.1).fillColor(t.suave);
    doc.text(unaLinea(doc, p.notas, anchoPara), x0, y, { lineBreak: false });
  }

  // ---------- Lado derecho: destino + cobro (centrados en el cuerpo) ----------
  const destinoH = mm(9.3), cobroH = mm(9.8), sep = mm(1.6);
  const altoCuerpo = yPie - yCuerpo - mm(3.5);
  let yl = yCuerpo + mm(2) + (altoCuerpo - destinoH - sep - cobroH) / 2;
  const r = mm(1.5);

  // Destino: zona grande y área debajo, con el pin
  doc.save();
  if (t.destinoFondo) doc.roundedRect(xLado, yl, ladoW, destinoH, r).fillOpacity(t.destinoFondoOpacidad).fill(t.destinoFondo);
  doc.restore();
  doc.save().roundedRect(xLado, yl, ladoW, destinoH, r).lineWidth(mm(0.4)).strokeColor(t.destinoBorde);
  if (t.destinoBordeOpacidad) doc.strokeOpacity(t.destinoBordeOpacidad);
  doc.stroke().restore();
  // círculo punteado decorativo, recortado por la caja
  doc.save().roundedRect(xLado, yl, ladoW, destinoH, r).clip()
    .circle(xLado + ladoW + mm(2) - mm(4.5), yl + destinoH / 2, mm(4.5)).lineWidth(mm(0.3)).dash(mm(0.6), { space: mm(0.6) })
    .strokeColor(t.texto).strokeOpacity(0.35).stroke().undash().restore();
  icono(doc, ICONO_PIN, xLado + mm(2), yl + (destinoH - mm(4.2)) / 2, mm(4.2), t.pin, mm(0.38));
  doc.save().circle(xLado + mm(2) + mm(4.2) * 0.5, yl + (destinoH - mm(4.2)) / 2 + mm(4.2) * (10 / 24), mm(4.2) * (2.6 / 24))
    .lineWidth(mm(0.38)).strokeColor(t.pin).stroke().restore();
  const areaId = p.area ?? p.municipio;   // se acepta el nombre anterior
  const area = AREAS[areaId] || areaId || '';
  const grande = p.zona || area || '';
  const pequeno = p.zona ? area : 'Colombia';
  const xt = xLado + mm(2 + 4.2 + 1.6), anchoT = xLado + ladoW - mm(2) - xt;
  // Si el nombre es largo ("Comuna 2 · Centro"), baja la letra antes de cortarlo: el número no se puede perder
  let tamZona = 3.5;
  letra(doc, 'Outfit-800', tamZona).fillColor(t.texto);
  while (tamZona > 2.3 && doc.widthOfString(grande) > anchoT) letra(doc, 'Outfit-800', tamZona -= 0.1);
  doc.text(unaLinea(doc, grande, anchoT), xt, yl + mm(1.7 + (3.5 - tamZona) * 0.6), { lineBreak: false });
  doc.save(); rotulo(doc, pequeno, xt, yl + mm(1.7 + 3.5 * 1.05 + 0.5), t.destinoSub, anchoT); doc.restore();

  // Cobro: COBRAR $45.000 (relleno) o PAGADO / No cobrar (borde)
  yl += destinoH + sep;
  if (paga) doc.roundedRect(xLado, yl, ladoW, cobroH, r).fill(t.cobrarFondo);
  else doc.roundedRect(xLado, yl, ladoW, cobroH, r).lineWidth(mm(0.4)).strokeColor(t.pagado).stroke();
  const colorCobro = paga ? t.cobrarTexto : t.pagado;
  rotulo(doc, paga ? 'Cobrar' : 'Pagado', xLado + mm(2.2), yl + mm(1.6), colorCobro, ladoW - mm(4.4));
  letra(doc, 'Outfit-800', 4.6).fillColor(colorCobro);
  doc.text(unaLinea(doc, paga ? pesos(p.cobro) : 'No cobrar', ladoW - mm(4.4)), xLado + mm(2.2), yl + mm(1.6 + 1.9 + 0.4), { lineBreak: false });

  // ---------- Pie: franja blanca, muescas y código de barras ----------
  doc.rect(0, yPie, W, H - yPie).fill('#FFFFFF');
  if (version !== 'color') {
    doc.save().moveTo(0, yPie).lineTo(W, yPie).lineWidth(mm(0.3)).dash(mm(0.9), { space: mm(0.7) }).strokeColor('#000000').stroke().undash().restore();
  }
  // muescas (medio círculo a cada lado, sobre la línea del pie)
  for (const cx of [0, W]) {
    if (version === 'color') doc.circle(cx, yPie, mm(1.5)).fill('#1B1370');
    else doc.circle(cx, yPie, mm(1.35)).lineWidth(mm(0.3)).fillAndStroke('#FFFFFF', '#000000');
  }
  // Code 128: ocupa todo el ancho útil, con 10 módulos en blanco a cada lado
  const barras = anchos(cod);
  const modulos = barras.reduce((s, a) => s + a, 0) + 20;
  const xb0 = mm(2), anchoB = W - mm(4), yb = yPie + mm(1.2), altoB = H - yPie - mm(2.4);
  const mod = anchoB / modulos;
  let xb = xb0 + 10 * mod;
  barras.forEach((a, i) => { if (i % 2 === 0) doc.rect(xb, yb, a * mod, altoB).fill('#000000'); xb += a * mod; });
}

// ---------- Hoja carta para cortar ----------
//  2 × 4 etiquetas. La línea de corte va por la mitad del espacio entre etiquetas, así que sobra papel a cada lado:
//  3 mm a los lados y 5 mm arriba y abajo. Cortar un poco torcido no toca la etiqueta.
const HOJA = { ancho: 215.9, alto: 279.4, cols: 2, filas: 4, sepX: 6, sepY: 10 };
const POR_HOJA = HOJA.cols * HOJA.filas;
const MARGEN_X = (HOJA.ancho - HOJA.cols * ANCHO - (HOJA.cols - 1) * HOJA.sepX) / 2;
const MARGEN_Y = (HOJA.alto - HOJA.filas * ALTO - (HOJA.filas - 1) * HOJA.sepY) / 2;

// Tijera de 5 mm centrada en (x, y), apuntando a la derecha (o hacia abajo)
function tijera(doc, x, y, abajo) {
  doc.save().translate(mm(x), mm(y));
  if (abajo) doc.rotate(90);
  doc.rect(-mm(2.8), -mm(1.9), mm(5.6), mm(3.8)).fill('#FFFFFF');   // despeja la línea debajo del ícono
  doc.lineWidth(mm(0.28)).strokeColor('#555555');
  doc.circle(-mm(1.6), -mm(1), mm(0.75)).stroke();
  doc.circle(-mm(1.6), mm(1), mm(0.75)).stroke();
  doc.moveTo(-mm(0.95), -mm(0.65)).lineTo(mm(2.4), mm(1.1)).stroke();
  doc.moveTo(-mm(0.95), mm(0.65)).lineTo(mm(2.4), -mm(1.1)).stroke();
  doc.restore();
}
function lineasDeCorte(doc, cuantas) {
  const filas = Math.ceil(cuantas / HOJA.cols);
  const y0 = MARGEN_Y - HOJA.sepY / 2, pasoY = ALTO + HOJA.sepY, yFin = y0 + filas * pasoY;
  const xCentro = HOJA.ancho / 2;
  const linea = (x1, y1, x2, y2) => doc.save().moveTo(mm(x1), mm(y1)).lineTo(mm(x2), mm(y2)).lineWidth(mm(0.25))
    .dash(mm(2), { space: mm(1.5) }).strokeColor('#777777').stroke().undash().restore();
  for (let f = 0; f <= filas; f++) linea(MARGEN_X, y0 + f * pasoY, HOJA.ancho - MARGEN_X, y0 + f * pasoY);
  linea(xCentro, y0 - 8, xCentro, yFin);
  for (let f = 0; f <= filas; f++) tijera(doc, MARGEN_X + 6, y0 + f * pasoY, false);
  tijera(doc, xCentro, y0 - 8, true);
}

/**
 * Todas las guías en hojas carta, 8 por hoja, con líneas de corte.
 * @param {object[]} pedidos  lista de pedidos (los mismos campos de generarGuias)
 * @param {{ version?: 'tinta'|'color' }} opciones
 * @returns {Promise<Buffer>}
 */
function generarHojas(pedidos, { version = 'tinta' } = {}) {
  if (!Array.isArray(pedidos) || !pedidos.length) return Promise.reject(new Error('No hay pedidos para generar guías'));
  const hojas = Math.ceil(pedidos.length / POR_HOJA);
  return crearPdf([mm(HOJA.ancho), mm(HOJA.alto)], `Guías LoEntrego (${pedidos.length})`, (doc) => {
    for (let h = 0; h < hojas; h++) {
      const lote = pedidos.slice(h * POR_HOJA, (h + 1) * POR_HOJA);
      doc.addPage();
      lineasDeCorte(doc, lote.length);
      lote.forEach((p, i) => {
        const x = MARGEN_X + (i % HOJA.cols) * (ANCHO + HOJA.sepX), y = MARGEN_Y + Math.floor(i / HOJA.cols) * (ALTO + HOJA.sepY);
        doc.save().translate(mm(x), mm(y)).rect(0, 0, mm(ANCHO), mm(ALTO)).clip();   // las muescas no se salen de la etiqueta
        dibujarGuia(doc, p, version);
        doc.restore();
      });
      letra(doc, 'Inter-700', 2.2).fillColor('#555555');
      doc.text(`Hoja ${h + 1} de ${hojas} · ${pedidos.length} ${pedidos.length === 1 ? 'guía' : 'guías'} · imprime al 100 %`, mm(MARGEN_X), mm(HOJA.alto - 13), { lineBreak: false });
    }
  });
}

// Arma el PDF en memoria: dibujar(doc) agrega las páginas
function crearPdf(size, titulo, dibujar) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false, info: { Title: titulo, Author: 'LoEntrego', Creator: 'LoEntrego' } });
    const partes = [];
    doc.on('data', (c) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);
    try { registrarFuentes(doc); dibujar(doc); doc.end(); } catch (e) { reject(e); }
  });
}

/**
 * Genera un PDF con una guía por página.
 * @param {object[]} pedidos  lista de pedidos (ver campos arriba)
 * @param {{ version?: 'tinta'|'color' }} opciones
 * @returns {Promise<Buffer>}
 */
function generarGuias(pedidos, { version = 'tinta' } = {}) {
  const lista = Array.isArray(pedidos) ? pedidos : [pedidos];
  if (!lista.length) return Promise.reject(new Error('No hay pedidos para generar guías'));
  return crearPdf([mm(ANCHO), mm(ALTO)], lista.length === 1 ? `Guía ${lista[0].codigo}` : `Guías LoEntrego (${lista.length})`, (doc) => {
    for (const p of lista) { doc.addPage(); dibujarGuia(doc, p, version); }
  });
}

const generarGuia = (pedido, opciones) => generarGuias([pedido], opciones);

module.exports = { generarGuias, generarGuia, generarHojas, fechaCorta, ANCHO, ALTO, POR_HOJA };
