# LoEntrego · Backend

La API (Node.js), la configuración de Nginx y el generador de guías. La base de datos y el diseño completo están en Técnico (`tecnico_loentrego`).

| Carpeta | Qué es |
|---|---|
| `api/` | La API: sesiones, comercios, pedidos, repartidor, bodega, despacho del admin y panel de sistema. |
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
| (sin repartidor) | `LOE` | secuencia general de la base |

- `sugerirPrefijo(nombre, usados)`: propone el prefijo con la inicial del nombre y dos letras del apellido, sin tildes y sin repetir. Si está ocupado, prueba otras combinaciones. `LOE` queda reservado.
- `asignarPrefijo(db, repartidorId)`: se lo pone al repartidor si no tiene, por ejemplo al activarlo.
- **El número lo arma la base** al registrar el pedido, en un solo paso: zona por la dirección → repartidor de la zona → su contador + 1 → `CRE-0000042`. Así dos pedidos simultáneos nunca reciben el mismo número, y el backend no tiene que calcularlo antes (antes de guardar no sabe el repartidor). En el formulario de "Nuevo pedido" no aparece número: aparece cuando el pedido queda registrado.
- El código **no cambia** si después se intercambia el repartidor, porque es el que ya va impreso.

Columnas en la base (ver `tecnico_loentrego/db/esquema.sql`): `repartidores.prefijo` y `repartidores.contador_pedidos`.

```js
// El backend solo guarda el pedido y lee el número que le puso la base:
const { rows: [p] } = await db.query('INSERT INTO pedidos (…) VALUES (…) RETURNING codigo', valores);
const pdf = await generarGuias([{ ...datos, codigo: p.codigo }]);
```

### 2. PDF de la guía (`guias/etiqueta-pdf.js`)

Dibuja la etiqueta diseñada en Branding (`branding_loentrego/etiquetas`): 10 × 5 cm, logo y código arriba, destinatario a la izquierda, zona y cobro a la derecha y el código de barras abajo.

- **Versión `tinta`** (por defecto): solo negro, para impresora térmica o láser.
- **Versión `color`**: con los colores de la marca.
- `generarGuias`: una guía por página de 10 × 5 cm. `generarHojas`: hojas carta con 8 guías, líneas de corte y holgura (3 mm a los lados, 5 mm arriba y abajo).
- El comercio las descarga en `GET /api/comercio/pedidos/:id/guia` (una) y `GET /api/comercio/guias` (todas las de la jornada, sin las canceladas). Con `?version=color` salen a color; si no, en blanco y negro.
- Usa **PDFKit**, sin navegador, para que sea rápido y liviano en el VPS. Las fuentes Outfit e Inter vienen de `@fontsource`.

```js
const { generarGuias } = require('./guias/etiqueta-pdf');
const pdf = await generarGuias([pedido], { version: 'tinta' });   // Buffer
res.type('application/pdf').send(pdf);
```

Campos de cada pedido: `codigo`, `nombre`, `telefono`, `direccion`, `notas`, `zona`, `area` (`bogota` · `funza` · `soacha`), `cobro` (0 = pagado), `fecha_entrega` (AAAA-MM-DD: la jornada siguiente a la de creación).

Los códigos de barras de los PDF de ejemplo se probaron con un lector (zbar) y se leen bien.

## Entregas: el repartidor se las toma escaneando

- Las **recogidas** las asigna el admin (Mapa → Recogida o el detalle del pedido).
- Las **entregas** no las asigna nadie. Cuando el repartidor terminó sus recogidas, en bodega escanea la guía de cada
  paquete: `POST /api/repartidor/tomar` `{ codigo }`. El pedido queda a su nombre y **en reparto**, y su ruta sigue
  el orden en que escaneó (`entrega_asignado_en`).
- Se rechaza si aún tiene recogidas pendientes, si el pedido no está en bodega o si ya es de otro repartidor.
- Una devolución que vuelve a bodega queda sin repartidor (lo hace la base) y otro la puede escanear.
- `PATCH /api/admin/pedidos/:id` con `repartidor_entrega_id` y `POST /api/admin/despacho/asignar` con `modo: entrega` responden 403.
