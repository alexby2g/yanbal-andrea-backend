# Yanbal con Andrea — Backend

Node.js 22+, Express, Neon PostgreSQL y Cloudflare R2.

## Local
Copia `.env.example` a `.env`, configura las variables, ejecuta `npm install` y `npm run dev`. El servidor crea las tablas y el administrador inicial. La contraseña debe tener al menos 12 caracteres y JWT_SECRET al menos 32. El administrador se crea solamente si no existe.

## Render
Importa este repositorio con el Blueprint `render.yaml` o crea un Web Service con `npm install` y `npm start`. Configura las variables en el panel, nunca en Git. `FRONTEND_ORIGINS` debe contener la URL HTTPS de Vercel. Para R2 configura un bucket y un token limitado a ese bucket con permisos de lectura/escritura de objetos, y una URL pública HTTPS para imágenes. El endpoint `/api/health` comprueba la BD y el estado de configuración R2 (no valida acceso efectivo).

Frontend: https://github.com/alexby2g/yanbal-andrea-frontend
