# Nginx · VPS de LoEntrego

Los mismos archivos que documenta Técnico (`tecnico_loentrego/vps/`).

| Archivo | Va en el servidor como | Qué hace |
|---|---|---|
| `loentrego.conf` | `/etc/nginx/sites-available/loentrego.conf` | Los 3 sitios: `loentrego.com` (web), `app.` (AppWeb) y `admin.` (panel). Límites de intentos. |
| `snippets/loentrego-comun.conf` | `/etc/nginx/snippets/loentrego-comun.conf` | Cabeceras de seguridad, gzip, caché de archivos y la página de mantenimiento. |
| `snippets/loentrego-api.conf` | `/etc/nginx/snippets/loentrego-api.conf` | Pasa `/api/` a la API Node.js (127.0.0.1:3000). `/api/login` con límite de 10 por minuto. |

## Instalar o actualizar

```bash
sudo cp nginx/loentrego.conf /etc/nginx/sites-available/loentrego.conf
```

```bash
sudo cp nginx/snippets/*.conf /etc/nginx/snippets/
```

```bash
sudo ln -sf /etc/nginx/sites-available/loentrego.conf /etc/nginx/sites-enabled/loentrego.conf
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

La primera vez, Certbot agrega HTTPS:

```bash
sudo certbot --nginx -d loentrego.com -d www.loentrego.com -d app.loentrego.com -d admin.loentrego.com
```

## Mantenimiento por sitio

```bash
sudo touch /srv/loentrego/mantenimiento/app.on
```

Mientras exista el archivo, el sitio responde 503 con "Volvemos pronto". Para volver a la normalidad:

```bash
sudo rm /srv/loentrego/mantenimiento/app.on
```

Lo mismo con `web.on` y `admin.on`.
