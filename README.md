# STRIX Store — Backend API

Backend Node.js + Express + MongoDB Atlas preparado para desplegar en Render y consumir desde el frontend publicado en Vercel.

## Archivos

- `server.js`: API, modelos MongoDB, autenticación, catálogo, pedidos, pagos, puntos, códigos de canje, soporte y administración.
- `emailTemplates.js`: plantillas de verificación y entrega digital con identidad visual STRIX.
- `package.json`: dependencias y comandos.
- `.env.example`: plantilla de configuración. Cópiala como `.env` y completa los valores.
- `.gitignore`: evita subir credenciales y `node_modules`.

## Requisitos

- Node.js 18.18 o superior.
- MongoDB Atlas con acceso de red autorizado para Render.
- Servicio web de Render conectado al repositorio GitHub.
- Credenciales de Resend, Google y ProAPIs añadidas como variables de entorno.

## Preparación local

1. Descomprime esta carpeta.
2. Abre una terminal dentro de `strix-backend`.
3. Ejecuta `npm install`.
4. Copia `.env.example` y renómbralo a `.env`.
5. Completa `MONGODB_URI`, `JWT_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` y las cinco cuentas Free Fire.
6. Ejecuta `npm run check`.
7. Ejecuta `npm start`.

No compartas ni subas el archivo `.env`.

## GitHub y Render

1. Sube el contenido de esta carpeta a la raíz del repositorio backend (no subas `.env` ni `node_modules`).
2. En Render crea/conserva un servicio **Web Service** conectado a ese repositorio.
3. Configura:
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Node: 18.18 o superior (si Render permite fijarlo).
4. En Render → Environment, añade las mismas variables que completaste en `.env`.
5. Despliega y comprueba `https://TU-SERVICIO.onrender.com/api/health`.

## Configuración importante

- `FRONTEND_ORIGINS`: incluye los dominios de Vercel/STRIX separados por comas. Añade también el dominio `*.vercel.app` solo si realmente vas a usarlo; no se permite cualquier origen por defecto.
- `GOOGLE_CLIENT_ID`: ya está rellenado con el Client ID público que facilitaste. La ruta de Google usa Google Identity Services y envía el `credential` al endpoint `/api/auth/google`; no requiere Client Secret ni callback OAuth de servidor.
- `FRONTEND_BASE_URL`: dominio base para construir el enlace de recuperación; la página `reset-password.html` del frontend se adaptará en la siguiente fase.
- `PAGO_MOVIL_SCRIPT_URL`: apunta al Apps Script `/exec` existente. El servidor espera JSON con `ok: true`.
- `FREE_FIRE_API_*`: introduce las cinco cuentas del mismo proveedor en las variables numeradas. No pongas estas claves en el frontend.
- `ADMIN_EMAIL` y `ADMIN_PASSWORD`: al primer arranque se crea el administrador; si el correo ya existe, se le asigna el rol admin. Usa una contraseña fuerte y no reutilices una contraseña personal.
- MongoDB debe permitir conexiones desde Render. Para producción, autoriza las IP salientes de Render según el plan/servicio o usa una política de red apropiada; no dejes acceso abierto permanentemente.

## Rutas principales

### Salud
- `GET /`
- `GET /api/health`

### Free Fire
- `GET /verificar?uid=UID`
- `POST /api/verificar-id` — JSON `{ "uid": "..." }`

### Autenticación
- `POST /api/auth/send-code` — envía código de 6 dígitos por Resend.
- `POST /api/auth/verify-code` — valida el código.
- `POST /api/auth/register` — requiere correo verificado previamente.
- `POST /api/auth/forgot-password`
- `POST /api/auth/reset-password`
- `POST /api/auth/login`
- `POST /api/auth/google` — JSON `{ "credential": "Google ID token" }`
- `GET /api/auth/me`
- `GET /api/auth/usuario`
- `PUT /api/auth/usuario`
- `POST /api/admin/auth/login`

### Pedidos y pagos
- `POST /api/pedidos`
- `POST /api/verificar-pago` — `multipart/form-data` recomendado, con `comprobante` opcional.
- `GET /api/pedidos`
- `GET /api/compras`
- `GET /api/admin/pedidos`
- `PUT /api/admin/pedidos/:id`
- `DELETE /api/admin/pedidos/:id`
- `POST /api/admin/pedidos/:id/reintentar-correo`
- `GET /api/admin/history` — historial de correos.
- `POST /api/admin/send-manual` — correo manual (admin).
- `POST /api/admin/deliver` — entrega digital (admin).
- `GET /api/admin/pagos`

**Importante:** la verificación de precio usa el catálogo de MongoDB (`Product.packages`). Antes de aceptar pagos reales, carga los productos y paquetes con precios correctos desde el panel o directamente en la base de datos. El modo `ALLOW_CLIENT_AMOUNT_FOR_PAYMENT` debe permanecer `false`.

### STRIX Points
- `GET /api/points/me`
- `GET /api/strix-points`
- `GET /api/points/rewards`
- `GET /api/points/redemptions`
- `POST /api/points/redeem/:rewardId`
- Rutas administrativas `/api/admin/points/...`

### Catálogo, cupones y mantenimiento
- `GET /api/catalogo`
- `GET /api/games-status`
- Rutas administrativas `/api/admin/catalogo`, `/api/admin/games-status`, `/api/admin/cupones`

### Favoritos, comentarios y soporte
- `/api/favoritos`
- `/api/comentarios`
- `/api/productos/:productId/comentarios`
- `/api/support/chat/...`
- Rutas administrativas `/api/admin/support/...`

### Administración
- `/api/admin/usuarios`
- `/api/admin/pagos`
- `/api/admin/stats`
- `/api/admin/verificaciones`
- `/api/admin/ips-bloqueadas`
- `/api/admin/redeem/...`

Todas las rutas `/api/admin/...` requieren `Authorization: Bearer <token>` de una cuenta con `role: admin`.

## Antes de aceptar pagos reales

1. Comprueba `/api/health` y que `database` indique `connected`.
2. Carga los productos, paquetes y precios reales en el catálogo.
3. Haz una prueba controlada con un pago real de bajo importe y una referencia no usada.
4. Confirma que el pedido aparece una sola vez, que la referencia queda bloqueada y que el panel puede cambiar su estado.
5. Comprueba que Resend envía el correo al marcar el pedido como completado.

El código se entrega preparado para configuración y despliegue, pero las conexiones externas no pueden considerarse verificadas hasta probarlas desde Render con tus credenciales reales.

## Contrato de respuesta

Las rutas suelen devolver JSON con `success`, y los errores incluyen `error` o `message`. La ruta de pago conserva también `ok` y `mensaje` para facilitar la adaptación del formulario de Pago Móvil.
