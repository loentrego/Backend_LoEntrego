# LoEntrego · Backend

Por ahora este repositorio tiene solo dos partes. La API, la base de datos y lo demás vienen después; el diseño completo está en Técnico (`tecnico_loentrego`).

| Carpeta | Qué es |
|---|---|
| `nginx/` | Configuración de Nginx del VPS: los 3 sitios (web, app y admin), lo común, la página de mantenimiento y el paso de `/api` a la API. |
| `guias/` | Generador de guías: el código de cada pedido (prefijo del repartidor + su contador) y el PDF de la etiqueta de 10 × 5 cm. |

Requiere **Node.js 22**.

```bash
npm install
npm test               # pruebas del generador de guías
npm run guia:ejemplo   # crea guias/salida/guias-tinta.pdf y guias-color.pdf
```

## Generador de guías

### 1. Código del pedido (`guias/codigos.js`)

Cada repartidor tiene un **prefijo de 3 letras** y su **propio contador**. El código es `PREFIJO-NNNNNNN` (3 letras + 7 dígitos, Code 128):

| Repartidor | Prefijo | Sus pedidos |
|---|---|---|
| Camilo Restrepo | `CRE` | CRE-0000001, CRE-0000002… |
| Laura Jiménez | `LJI` | LJI-0000001… |
| (sin repartidor todavía) | `LOE` | secuencia general de la base |

- `sugerirPrefijo(nombre, usados)`: propone el prefijo con la inicial del nombre y dos letras del apellido, sin tildes y sin repetir. Si está ocupado, prueba otras combinaciones. `LOE` queda reservado.
- `asignarPrefijo(db, repartidorId)`: se lo pone al repartidor si no tiene, por ejemplo al activarlo.
- `siguienteCodigo(db, repartidorId)`: sube el contador del repartidor en la base (`UPDATE … RETURNING`) y devuelve el código. Debe ir en la misma transacción que crea el pedido; así dos pedidos simultáneos nunca reciben el mismo número.
- El código **no cambia** si después se intercambia el repartidor, porque es el que ya va impreso.

Columnas en la base (ver `tecnico_loentrego/db/esquema.sql`): `repartidores.prefijo` y `repartidores.contador_pedidos`.

```js
const { siguienteCodigo } = require('./guias/codigos');
await db.query('BEGIN');
const codigo = await siguienteCodigo(db, repartidorId);       // 'CRE-0000042'
await db.query('INSERT INTO pedidos (codigo, repartidor_id, …) VALUES ($1, $2, …)', [codigo, repartidorId]);
await db.query('COMMIT');
```

### 2. PDF de la guía (`guias/etiqueta-pdf.js`)

Dibuja la etiqueta diseñada en Branding (`branding_loentrego/etiquetas`): 10 × 5 cm, logo y código arriba, destinatario a la izquierda, zona y cobro a la derecha y el código de barras abajo.

- **Versión `tinta`** (por defecto): solo negro, para impresora térmica o láser.
- **Versión `color`**: con los colores de la marca.
- Una guía por página; se pueden imprimir varias en un solo PDF.
- Usa **PDFKit**, sin navegador, para que sea rápido y liviano en el VPS. Las fuentes Outfit e Inter vienen de `@fontsource`.

```js
const { generarGuias } = require('./guias/etiqueta-pdf');
const pdf = await generarGuias([pedido], { version: 'tinta' });   // Buffer
res.type('application/pdf').send(pdf);
```

Campos de cada pedido: `codigo`, `nombre`, `telefono`, `direccion`, `notas`, `zona`, `municipio` (`bogota` · `funza` · `soacha`), `cobro` (0 = pagado).

Los códigos de barras de los PDF de ejemplo se probaron con un lector (zbar) y se leen bien.
