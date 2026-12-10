# Yanbal con Andrea — API 4.0.0

## Operación
- Node 22+, Express, PostgreSQL/Neon, R2, Render. La API pública no requiere credenciales.
- Variables obligatorias: DATABASE_URL, JWT_SECRET (mínimo 32 caracteres), ADMIN_EMAIL, ADMIN_PASSWORD (mínimo 12), FRONTEND_ORIGINS. R2: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL. No guardar valores en Git.
- TOTP_ENCRYPTION_KEY: clave independiente, aleatoria, estable, mínimo 32 caracteres. Configurar antes de activar 2FA. Si ya existe una cuenta 2FA, no cambiar el secreto que cifra las claves sin una migración segura. Sin variable independiente, el código usa JWT_SECRET; rotarlo podría impedir recuperar el autenticador y códigos de recuperación.
- npm ci (si existe lockfile), npm run check, npm test, npm start. El inicio aplica schema.sql de forma idempotente. No usar las variables de producción en entornos de pruebas.
- GET /api/health: conexión a la base y configuración R2, no comprueba archivos. GET /api/bootstrap: catálogo público y módulos, sin caché persistente. GET /api/admin/system/status: diagnóstico autenticado, conteos, estado y tiempo de consulta; no devuelve secretos.

## Despliegue y recuperación
1. Descargar JSON desde Seguridad y respaldos; confirmar SHA-256. Guardar en ubicación privada. Exportar aparte los objetos R2 con una herramienta de copia compatible S3; el JSON no contiene los binarios. No almacenar respaldos en el bucket público.
2. Verificar los archivos referenciados desde Seguridad. Probar restauración en base y bucket separados antes de tocar producción. No hay restauración automática ni backup programado implementado.
3. Desplegar primero API, revisar logs y /api/health, luego frontend. Verificar /api/bootstrap, visibilidad y navegación. No revertir migraciones eliminando tablas; para regresión, usar un commit compatible y respaldar datos.
4. Si 2FA falla, usar un código de recuperación guardado. Si se perdieron todos, requerir intervención autorizada del propietario mediante procedimiento de recuperación verificado; nunca exponer secretos ni desactivar controles públicamente.

## Validación
- npm run check y npm test (TOTP RFC 6238, cifrado, códigos de recuperación). Las pruebas no requieren DB ni alteran producción.
- Los controles de campañas, temporadas y colecciones se evalúan en America/La_Paz, fechas inclusivas. La API no publica precios. No hay pagos, carrito ni confirmación automática de disponibilidad.
- Verificar manualmente login, 2FA, cierre de sesiones, carga/lectura R2, respaldo, restauración de borradores y WhatsApp en entorno controlado. Las pruebas unitarias no sustituyen estas pruebas.
