# 💅 Guía de Despliegue en la Nube - JL Mímate Nails Spa ($0 USD)

Esta guía explica paso a paso cómo desplegar en producción el sistema de citas y bot de WhatsApp con **Baileys (conexión directa sin intermediarios de Meta)** para **JL Mímate Nails Spa**.

---

## 1. Arquitectura de Servicios

| Servicio | Proveedor | Función |
| :--- | :--- | :--- |
| **Base de Datos** | [Supabase](https://supabase.com) | PostgreSQL en la nube, citas en tiempo real y persistencia de sesión Baileys |
| **Visor Web (Frontend)** | [Vercel](https://vercel.com) | Web pública de reservas (`/`) y Panel de turnos (`/admin`) |
| **Bot API (Backend)** | [Render](https://render.com) | API Express, motor de Baileys, IA Gemini y recordatorios automáticos |
| **Canal WhatsApp** | [Baileys Directo](https://github.com/WhiskeySockets/Baileys) | Conexión directa a WhatsApp Web sin intermediarios ni costos de Meta |

---

## 2. Paso a Paso

### A. Base de Datos en Supabase
1. Crea un proyecto nuevo en [Supabase](https://supabase.com) llamado `mimate-nails`.
2. Ve a **SQL Editor** y ejecuta en orden:
   - `database/mimate_schema.sql` (tablas base y especialistas).
   - `database/migrations/001_wa_sesiones.sql` (persistencia de sesiones y silencio humano con caché write-through).
   - `database/migrations/002_wa_auth_and_lock.sql` (llaves `wa_auth_keys` con caché en RAM y candado de instancia única `wa_instance_lock`).
3. Copia de **Project Settings > API**:
   - `Project URL`
   - `anon public key`
   - `service_role key`

### B. Backend en Render (Requisitos para operación 24/7 real)
1. En [Render](https://render.com), crea un **New Web Service** conectado a tu repo.
2. Configuración:
   - **Root Directory:** `backend`
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm start`
   - **Instance Type recomendado para producción 24/7:** **`Starter` (siempre encendido, sin suspensión) + Persistent Disk** (o un VPS pequeño / Railway / Fly con volumen persistente).
     - *Nota importante sobre Render `Free`:* el plan gratuito se suspende tras 15 min sin tráfico HTTP y borra el disco en cada reinicio. Ya no se usa auto-ping interno (era un parche inestable que dejaba sockets zombis). Para 24/7 real se requiere una instancia siempre encendida.
     - *Consumo de egress en Supabase Free (5 GB/mes):* `WaAuthStateService` lee `wa_auth_keys` **una sola vez al arrancar** y sirve `keys.get` 100% desde RAM (0 egress por mensaje), escribiendo con `upsert` sin `.select()`. Con una instancia siempre encendida (menos reinicios) o disco persistente (SQLite local), el egress por sesión tiende a cero.
3. Variables de Entorno en Render:
   - `PORT`: `3000`
   - `NODE_ENV`: `production`
   - `SUPABASE_URL`: *(Tu URL de Supabase)*
   - `SUPABASE_SERVICE_ROLE_KEY`: *(Tu service_role key)*
   - `GEMINI_API_KEY`: *(Tu API key de Google Gemini para IA y comprobantes)*
   - `DISABLE_BAILEYS`: *(Solo en desarrollo local: pon `true` si levantas el backend en tu PC para no competir con la sesión de producción)*
4. Al desplegar obtendrás tu URL: `https://mimate-nails-api.onrender.com`.

### C. Vinculación de WhatsApp con Baileys (QR)
1. Con el backend desplegado, abre en tu navegador:
   - `https://mimate-nails-api.onrender.com/qr`
2. En tu teléfono:
   - Abre WhatsApp > **Ajustes** / **Menú (⋮)** > **Dispositivos Vinculados** > **Vincular un dispositivo**.
3. Escanea el código QR que se muestra en pantalla.
4. ¡Listo! La sesión se respalda automáticamente en la base de datos de Supabase para que Render la mantenga viva incluso tras reinicios.

### D. Frontend en Vercel
1. En [Vercel](https://vercel.com), importa tu repositorio de GitHub.
2. Selecciona **Root Directory**: `frontend`.
3. Haz clic en **Deploy**.
4. ¡Listo! Tu web quedará activa en:
   - `https://tu-proyecto.vercel.app/` -> Reservas de clientas.
   - `https://tu-proyecto.vercel.app/admin` -> Panel de turnos de las manicuristas (Acceso protegido con PIN).
