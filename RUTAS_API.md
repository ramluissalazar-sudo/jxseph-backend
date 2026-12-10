# Índice de rutas API STRIX

| Método | Ruta | Uso |
|---|---|---|
| `GET` | `/` | Estado API |
| `GET` | `/api/health` | Salud y estado MongoDB |
| `GET` | `/verificar?uid=UID` | Validar UID Free Fire |
| `POST` | `/api/verificar-id` | Validar UID Free Fire |
| `POST` | `/api/auth/send-code` | Enviar código de verificación |
| `POST` | `/api/auth/verify-code` | Verificar código de correo |
| `POST` | `/api/auth/register` | Registro (correo verificado) |
| `POST` | `/api/auth/forgot-password` | Solicitar recuperación de contraseña |
| `POST` | `/api/auth/reset-password` | Cambiar contraseña con token |
| `POST` | `/api/auth/login` | Inicio de sesión |
| `POST` | `/api/auth/google` | Inicio Google |
| `GET` | `/api/auth/me` | Usuario actual |
| `GET` | `/api/auth/usuario` | Usuario actual (compatibilidad) |
| `PUT` | `/api/auth/usuario` | Actualizar perfil |
| `POST` | `/api/admin/auth/login` | Inicio admin |
| `POST` | `/api/pedidos` | Crear pedido pendiente |
| `POST` | `/api/verificar-pago` | Verificar pago y crear pedido |
| `GET` | `/api/pedidos` | Historial usuario |
| `GET` | `/api/compras` | Historial usuario (alias) |
| `GET` | `/api/admin/pedidos` | Pedidos admin |
| `PUT` | `/api/admin/pedidos/:id` | Actualizar estado pedido |
| `DELETE` | `/api/admin/pedidos/:id` | Eliminar pedido |
| `POST` | `/api/admin/pedidos/:id/reintentar-correo` | Reenviar email |
| `GET` | `/api/points/me` | Saldo/movimientos |
| `GET` | `/api/points/rewards` | Recompensas |
| `GET` | `/api/points/redemptions` | Canjes usuario |
| `POST` | `/api/points/redeem/:rewardId` | Canjear |
| `GET` | `/api/favoritos` | Listar favoritos |
| `POST` | `/api/favoritos/:productId` | Añadir favorito |
| `DELETE` | `/api/favoritos/:productId` | Quitar favorito |
| `GET` | `/api/catalogo` | Catálogo |
| `GET` | `/api/games-status` | Estados de juegos |
| `POST` | `/api/cupones/validar` | Validar cupón |
| `POST` | `/api/redeem/verificar` | Comprobar código |
| `POST` | `/api/redeem/canjear` | Canjear código |
| `GET` | `/api/admin/usuarios` | Usuarios admin |
| `GET` | `/api/admin/history` | Historial de correos |
| `POST` | `/api/admin/send-manual` | Envío manual de correo |
| `POST` | `/api/admin/deliver` | Entrega digital al cliente |
| `GET` | `/api/admin/pagos` | Pagos admin |
| `GET` | `/api/admin/stats` | Estadísticas admin |
| `GET` | `/api/admin/verificaciones` | Logs UID |
| `GET` | `/api/admin/ips-bloqueadas` | IPs bloqueadas |

Las rutas administrativas requieren token Bearer de administrador. Consulta `server.js` para el resto de rutas de catálogo, comentarios, cupones, canjes y soporte.
