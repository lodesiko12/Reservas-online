# Turnigo — SaaS de reservas online (multi-tenant)

Plataforma **multi-tenant** de reservas para negocios locales, con tres piezas:

1. **Widget embebible** — se inserta en la web del negocio vía `<script>` + iframe aislado, con branding por tenant. También funciona como página standalone (sirve tal cual como "enlace de reservas" en una ficha de Google Business Profile).
2. **Panel de negocio** — agenda, KPIs, clientes, servicios, bloqueos, reportes y configuración.
3. **Panel super-admin** — alta de negocios, usuarios de staff y activación de suscripciones (sin registro público).

Tipos de tenant (`business_type`):
- **`citas`** (clínicas, peluquerías…): reserva de un servicio con duración y, opcionalmente, un profesional. Con `businesses.order_mode = true` funciona como **modo encargo** (pastelerías…): el cliente encarga un producto y elige cuándo recogerlo (ver "Citas → Modo encargo").
- **`psicologo`**: igual que `citas` + ficha clínica de cliente (sesiones, informe con IA, recibo).
- **`restaurante`**: franjas de servicio (`dining_shifts`) con aforo, mesas físicas y plano de sala.

Todo el backend vive en **Supabase** (Postgres + Auth + RLS + Edge Functions + Storage). Frontends en **Cloudflare Workers** (push a `main` → deploy automático). Ver [`CLAUDE.md`](CLAUDE.md) para el flujo de trabajo y verificación.

---

## Arquitectura y decisiones

**Frontend: React + Vite + TypeScript + Tailwind** (modo oscuro con `darkMode: "class"`). El widget se compila como app independiente para que su bundle sea pequeño y embebible. Monorepo con npm workspaces: `packages/shared` (cliente Supabase tipado, helpers de fecha/timezone) consumido por ambas apps.

**El motor de disponibilidad vive en la base de datos** (`get_available_slots` / `get_available_dining_slots`, PL/pgSQL) y es la **única fuente de verdad**: horario del negocio ∩ disponibilidad del servicio ∩ horario del profesional − reservas − bloqueos. La creación de reserva **re-valida bajo un lock por negocio** (`pg_advisory_xact_lock`) para evitar dobles reservas; en restaurante, además, una constraint `EXCLUDE` impide físicamente dos reservas solapadas en la misma mesa.

**Aislamiento multi-tenant con RLS.** Cada tabla filtra por `business_id` mediante `is_business_member()`; el super-admin (`profiles.is_super_admin`) tiene visión global. Los clientes finales **no tienen cuenta**: el widget usa RPCs `SECURITY DEFINER` (lectura) y la Edge Function `create-booking` con `service_role` (escritura).

**Secretos por negocio** (Resend, WhatsApp, Google OAuth, Gemini) en `business_integrations`, con RLS que impide leerlos desde el navegador: el panel solo ve un estado "configurada ✓" vía RPCs `get_*_status`/`set_*`; solo las Edge Functions los leen con `service_role`. Los secrets globales de plataforma son un fallback opcional.

**Reglas online vs. staff**: antelación mín/máx, límites de comensales, stock online y pacing solo aplican a `p_channel='web'`; las reservas manuales del staff siempre ven el aforo completo.

---

## Estructura del proyecto

```
.
├── apps/
│   ├── widget/                 # Widget embebible (React/Vite) — public/embed.js carga el iframe
│   └── dashboard/              # Panel super-admin (src/admin) + panel de negocio (src/business)
├── packages/shared/            # Cliente Supabase tipado, tipos DB (database.types.ts), formato/timezone
├── supabase/
│   ├── migrations/             # Esquema + RLS + lógica (ver tabla abajo)
│   ├── seed.sql                # Datos demo
│   └── functions/              # Edge Functions (Deno); _shared/ = cors, email, whatsapp, google, gbpHours
│       ├── create-booking            # Público: crea reserva (citas o mesa) + email + export a Google
│       ├── send-confirmation-email   # Reenvía el email de confirmación
│       ├── whatsapp-reminders        # Cron horario: recordatorio 24h por WhatsApp
│       ├── request-reviews           # Cron horario: email de petición de reseña 1-3h post-visita
│       ├── notify-waitlist           # Panel: avisa por WhatsApp que hay mesa
│       ├── whatsapp-webhook          # Meta (sin JWT): mensajes entrantes y estados, valida X-Hub-Signature-256
│       ├── zernio-webhook            # Zernio (sin JWT): mensajes y estados de negocios con whatsapp_provider=zernio, valida X-Zernio-Signature
│       ├── zernio-sync               # Cron 5 min: salud de la conexión, recupera mensajes perdidos y borra adjuntos de más de 15 días
│       ├── whatsapp-send             # Panel: contesta a una conversación de WhatsApp (texto libre, ventana de 24 h)
│       ├── admin-create-business     # Super-admin: alta de negocio + staff
│       ├── admin-business-users      # Super-admin: añadir/quitar/cambiar rol de usuarios de un negocio
│       ├── google-oauth-start / google-oauth-callback / sync-google-event / sync-google-busy
│       │                             # Google Calendar por profesional (export de citas + import de ocupados cada 15 min)
│       ├── google-business-oauth-start / google-business-oauth-callback / sync-google-business-hours
│       │                             # Horario desde Google Business Profile (cron horario)
│       └── generate-client-ai-report # Psicólogo: informe de cliente con Gemini
└── memory/                     # Lecciones técnicas para el asistente (feedback-*.md)
```

### Migraciones

| Archivo | Contenido |
|---|---|
| `0001_core_schema.sql` | Extensiones, enums y todas las tablas |
| `0002_rls_policies.sql` | Funciones de rol + políticas RLS + triggers de guarda (`guard_business_update`) |
| `0003_logic_and_rpcs.sql` | Motor de disponibilidad, localizador, RPCs públicas, creación transaccional |
| `0004_security_hardening.sql` | `search_path` fijo + revocar `create_public_booking` a anon |
| `0005_storage_logos.sql` | Bucket público `logos` |
| `0006_restaurant_logic.sql` | Motor de aforo de restaurante (`dining_shifts`, `get_available_dining_slots`, `create_public_dining_booking`) |
| `0007_business_integrations.sql` | Credenciales de email/WhatsApp por negocio (RLS + RPCs) |
| `0008_customer_phone_normalization.sql` | Clientes agrupados por teléfono normalizado (`phone_norm`, índice único parcial) |
| `0009_dining_tables.sql` (+`0009b`, `0009c`) | Zonas y mesas físicas, duración por nº de comensales, asignación best-fit + override manual |
| `0010_add_pendiente_status.sql` | Estado `pendiente` (confirmación manual) |
| `0011_dining_settings.sql` (+`0011b`) | `dining_settings` (antelación, comensales online, confirmación manual), pacing/stock online/doblar mesa/limpieza por franja, `dining_table_combos` |
| `0012` / `0013` | Estado `sentada`; canal `walkin` |
| `0014_walkins_and_realtime.sql` | `dining_assign_table` (motor de asignación reutilizable), `create_walkin_booking`, notas de cliente, Realtime en `bookings` |
| `0015_waitlist_and_reviews.sql` | Lista de espera, enlace de reseña y plantilla de WhatsApp por negocio, `review_requests_log` |
| `0016_import_customer_rpc.sql` | `import_customer`: upsert por teléfono normalizado (importación CSV y alta manual) |
| `0017` / `0018` / `0019` | Servicios↔profesionales N:N (`service_professionals`), `professionals.color`, selección de profesional en RPCs (0019 corrige una regresión de 0018 en el upsert de clientes) |
| `0020_max_advance_days.sql` | `businesses.max_advance_days` + `p_channel` en RPCs de citas |
| `0021` / `0022` | Google Calendar: `professional_google_accounts`, `bookings.google_event_id`, `blocks.source`; cron `sync-google-busy` cada 15 min |
| `0023_public_available_days.sql` | `get_available_days` / `get_available_dining_days` (el widget oculta días sin huecos) |
| `0024_email_custom_messages.sql` | `businesses.confirmation_email_message` / `review_email_message` |
| `0025_reminder_review_cron.sql` | Crons `whatsapp-reminders-hourly` y `request-reviews-hourly` |
| `0026_google_business_profile_hours_sync.sql` | `business_google_profile_accounts`, `replace_business_hours_from_sync` (solo `service_role`), cron `sync-google-business-hours-hourly` (minuto 5) |
| `0027_business_type_psicologo.sql` | Valor `psicologo` en `business_type` |
| `0028_fix_sync_google_busy_cron_secret.sql` | El cron de `sync-google-busy` pasa a usar `CRON_SECRET` |
| `0029` / `0030` | Psicólogo: `customers.nif`, `client_sessions` (una fila por sesión: objetivo, notas, seguimiento, tareas_pautas), `client_ai_reports`, `business_integrations.gemini_api_key` + RPCs `get_gemini_status`/`set_gemini_key` |
| `0031`–`0050` | (no detalladas aquí; ver cada archivo) ficha de cliente ampliada, rate limiting, mini-CRM autónomo, asesorías, agencia, lista de espera por zona, pago de sesiones |
| `0051_booking_status_listo.sql` | Valor `listo` en `booking_status` (encargo preparado, pendiente de recoger) |
| `0052_order_mode.sql` | **Modo encargo**: `businesses.order_mode`, `order_settings` (antelación mínima, capacidad diaria total/por tamaño, confirmación manual, antelación de cancelación), `service_option_groups` + `service_options` (niveles y sabores), `services.size_key/size_label/option_group`, `bookings.option_id/option_label`, `business_day_overrides` (festivos). Reescribe `get_available_slots` (día especial, antelación mínima y capacidad diaria solo canal web; `pendiente`/`listo` ocupan hueco), `create_public_booking` (+`p_option_id`, estado `pendiente` con confirmación manual) y las RPC públicas (`get_public_business/services/options`, `get_booking_by_locator`, `cancel_booking_by_locator`) |
| `0053_takeaway_orders.sql` | **Pedidos online para llevar** (restaurante): `businesses.online_orders`, carta (`menu_categories`, `menu_items`, extras reutilizables `menu_modifier_groups`/`menu_modifiers`/`menu_item_modifier_groups`), `takeaway_settings` + `takeaway_hours`, `orders` + `order_items` (Realtime), RPCs `get_public_menu`, `get_takeaway_slots/_days`, `create_public_order` (solo `service_role`), `get_order_by_locator`, `cancel_order_by_locator`; `get_public_business` + `online_orders` |

Los cron jobs se crean con el secreto como placeholder `REPLACE_WITH_SECRET`; en producción está el valor real embebido en `cron.job`.

---

## Variables de entorno

Copia `.env.example` a `.env`. Frontend (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_WIDGET_URL`) se expone al navegador; los valores de producción están en `apps/*/.env.production`.

Secrets de Edge Functions (Supabase → Edge Functions → Manage secrets; `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` los inyecta Supabase):

| Variable | Uso |
|---|---|
| `CRON_SECRET` | Cabecera `x-cron-secret` de todos los crons (`whatsapp-reminders`, `request-reviews`, `sync-google-busy`, `sync-google-business-hours`) |
| `GOOGLE_STATE_SECRET` | Firma HMAC del `state` de los flujos OAuth de Google |
| `DASHBOARD_URL` | URL base del panel: redirección tras el callback de OAuth y enlaces de "elegir contraseña" de los correos. Valor actual: `https://app.turnigo.es` (sin barra final) |
| `GOOGLE_SYNC_CRON_SECRET` | Legado (sustituido por `CRON_SECRET` en 0028) |
| `RESEND_API_KEY`, `EMAIL_FROM`, `WIDGET_URL` | Fallback global de email si el negocio no tiene su propia clave. `WIDGET_URL` (valor `https://widget.turnigo.es`, sin barra final) construye el enlace "gestionar mi reserva" de los correos |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANG` | Fallback global de WhatsApp |

---

## Puesta en marcha desde cero (otro proyecto Supabase)

```bash
npm install
supabase login && supabase link --project-ref TU_PROJECT_REF
supabase db push                                  # migraciones
supabase db execute --file supabase/seed.sql      # datos demo (opcional)
supabase functions deploy                         # todas las funciones
```
`create-booking`, los crons (`whatsapp-reminders`, `request-reviews`, `sync-google-busy`, `sync-google-business-hours`) y los callbacks OAuth (`google-oauth-callback`, `google-business-oauth-callback`) van con `--no-verify-jwt`: son endpoints públicos con su propia validación. Después, configurar los secrets de arriba y sustituir `REPLACE_WITH_SECRET` en los cron jobs (`cron.alter_job` o re-ejecutar el `cron.schedule` de las migraciones 0022/0025/0026/0028 con el valor real).

Marcar una cuenta como super-admin:
```sql
update public.profiles set is_super_admin = true where id = (select id from auth.users where email = 'tu@email.com');
```

### Local
```bash
npm run dev:dashboard   # http://localhost:5173
npm run dev:widget      # http://localhost:5174  (demo: /demo-host.html)
```
Solo para desarrollo; la verificación se hace contra Cloudflare (ver `CLAUDE.md`).

### Despliegue (Cloudflare Workers)
Workers Builds está conectado al repo `github.com/lodesiko12/Reservas-online`: cada push a `main` construye y despliega `turnigo-panel` (`apps/dashboard`) y `turnigo-widget` (`apps/widget`) según sus `wrangler.jsonc`. Las variables `VITE_*` se leen de `apps/*/.env.production`. Las Edge Functions no pasan por Cloudflare: se despliegan con el CLI/MCP de Supabase.

**URL del panel:** `https://app.turnigo.es` (custom domain del Worker `turnigo-panel`, en la zona `turnigo.es` de Cloudflare). `apps/dashboard/worker/index.js` redirige con 301 el host antiguo `turnigo-panel.lodesiko12.workers.dev` a la URL nueva, conservando ruta y parámetros (excepto `/sw.js`, que se sirve para no romper service workers ya instalados). Solo se redirige ese host exacto: las URL de previsualización de Cloudflare siguen funcionando. La sesión y las suscripciones push se guardan por origen, así que en `app.turnigo.es` hay que iniciar sesión y reactivar las notificaciones. El widget **no** se redirige: las webs de los clientes cargan `embed.js` desde `turnigo-widget.lodesiko12.workers.dev`.

---

## Funcionalidades

### Comunes (todos los tipos)
- **Widget**: flujo de reserva por pasos, solo muestra días con huecos (`get_available_days`), branding por negocio (color + logo), "Mi reserva" por localizador (consulta/cancelación). Embebido: `<div id="reservas-widget" data-slug="…"></div><script src="https://widget.turnigo.es/embed.js" async></script>` (iframe aislado, autoajuste de altura vía `postMessage`; `data-view="mi-reserva"` abre la consulta directamente). Integración visual opcional (documentada en `apps/widget/public/embed.js`): `data-accent`, `data-theme`, `data-font-heading`/`data-font-body`, `data-radius`, `data-max-width` y, para mimetizarlo con la web anfitriona, `data-bg` (hex o `transparent`), `data-text`, `data-muted`, `data-surface`, `data-field`, `data-border`, `data-control-radius` (999 = píldora) y `data-chrome="none"` (sin cabecera, pie ni emojis, y sin padding propio). Jost, Cormorant Garamond y DM Sans se sirven desde el propio widget (sin Google Fonts). Sin estos atributos el widget se ve igual que antes.
- **Agenda** con vistas Día / Semana / Mes, edición al clic (estado, reprogramar, reasignar mesa). En citas, cada bloque se tiñe del color de la profesional (también en la vista Día, con etiqueta de nombre); canceladas tachadas, ausentes atenuadas. La leyenda de profesionales filtra al hacer clic (se pueden combinar varias; "Todas" quita el filtro). En citas solo se ofrece completada/cancelada/ausente.
- **Nueva reserva manual** (sin límites de antelación ni stock; selector de profesional o mesa).
- **Clientes**: ficha, alta manual, importación CSV (`import_customer`), notas privadas, eliminación (conserva el historial de reservas).
- **Reportes**: estadísticas históricas (últimos N días) + sección "Próximas reservas".
- **Bloqueos** (cierres puntuales, vacaciones) a nivel negocio/profesional.
- **Configuración**: horario (editor `WindowsEditor` con "copiar a todos los días" y "rellenar rápido" con hasta 2 franjas), branding, snippet del widget, antelación máxima (`max_advance_days`), integraciones (Resend, WhatsApp, Google), mensaje personalizado del email de confirmación y de reseña (placeholders `{cliente}` `{negocio}` `{servicio}` `{fecha}` `{hora}`; vacío = texto por defecto; solo se personaliza ese párrafo, el diseño del email es fijo), enlace de reseña, horario desde Google Business Profile.
- **Email de confirmación** (Resend) al reservar y reenvío manual. **Recordatorio WhatsApp 24h** (plantilla aprobada de Meta con 4 variables: cliente, negocio, fecha, hora) y **petición de reseña** 1-3h tras la visita (solo si el negocio tiene enlace de reseña). Ambos crons son idempotentes vía tablas de log.
- **Buzón de WhatsApp** (pestaña «Mensajes», módulo opcional por negocio, `businesses.whatsapp_inbox_enabled`; migración `0057`): el webhook de Meta (`whatsapp-webhook`, URL única `…/functions/v1/whatsapp-webhook`, enruta por `phone_number_id`, valida la firma con el App Secret del negocio y el verify token que genera el panel) guarda conversaciones y mensajes (`whatsapp_conversations`/`whatsapp_messages`, RLS de solo lectura; escritura solo por `service_role`/RPCs) y el panel los recibe por Realtime con globo de no leídos. Se contesta con `whatsapp-send` (texto libre solo dentro de las 24 h desde el último mensaje del paciente). Aviso push al móvil (reutiliza `sw.js`, las claves VAPID y `agency_push_subscriptions`) sin el texto del mensaje. Se activa en `Configuración → Buzón de WhatsApp`; Phone number ID y token van en Integraciones. Fase 2 sin hacer: ver adjuntos/audios y plantillas para reabrir la conversación pasadas 24 h.
- **Google Calendar** por profesional: cada negocio pone su Client ID/Secret de Google Cloud (Calendar API habilitada, URI de redirección `https://fjpbruwczuovvynhlnzv.supabase.co/functions/v1/google-oauth-callback`); cada profesional conecta su cuenta desde su ficha. Exporta citas como eventos y importa ocupados de Google como `blocks` cada 15 min. Estado: desplegado, sin ningún negocio que lo haya configurado todavía.
- **Horario desde Google Business Profile**: sobrescribe `business_hours` cada hora desde la ficha de Google, sin revisión manual, mientras esté activado. Reutiliza el mismo Client ID/Secret de Calendar (hay que habilitar las APIs "Business Information" y "Account Management" y autorizar la URI `…/functions/v1/google-business-oauth-callback`). v1 solo soporta una ficha por cuenta conectada. Estado: inerte hasta que un negocio consiga la aprobación "Basic API Access" de Google (ver Pendientes).
- **Panel super-admin**: listado con KPIs de plataforma; por negocio: dashboard, editar (nombre, slug, tipo, color, timezone, suscripción, aforo/granularidad), usuarios (varios logins por negocio, Edge Function `admin-business-users`), integraciones, desactivar (soft) o borrar definitivamente (confirmación escribiendo el nombre). Cambiar `type`/`slug`/`is_active` solo es posible desde aquí (trigger `guard_business_update`).
- **UI**: sidebar plegable y fijo (`localStorage` `turnigo:sidebar-collapsed`), modo oscuro/claro (`turnigo:theme`, fallback al sistema), responsive (drawer en <1024px, tablas con scroll horizontal).

### Citas
- Servicios con duración, precio, disponibilidad propia y profesionales asignados (N:N). Color por profesional (paleta automática, editable). Si un servicio tiene >1 profesional, el widget y la reserva manual ofrecen elegir uno o "cualquiera disponible".

### Modo encargo (2026-11-05)
Un negocio `citas` con `order_mode = true` (p. ej. *cheesecake.ando*, tartas de queso). Todo está
activado por negocio: los demás no cambian de comportamiento.
- **Modelo**: un servicio por nivel de precio × tamaño (`services.size_key/size_label/option_group`,
  duración = tramo de recogida de 15 min), niveles en `service_option_groups`, sabores en
  `service_options` (con interruptor «no disponible esta semana»). El encargo guarda `option_id` y
  `option_label` (el nombre del sabor se conserva aunque se borre). `default_capacity` = recogidas
  simultáneas por franja.
- **Widget** (`OrderFlow.tsx`): tamaño → sabor (buscador + niveles plegables con precio del tamaño) →
  día (solo con hueco, 45 días) → hora de recogida → datos (email opcional, dedicatoria/alergias) →
  localizador. Vocabulario «encargo/recogida» también en «Mi encargo» y en el email. `embed.js` admite
  `data-max-width` (320–1200, por defecto 520).
- **Reglas solo canal web** (`order_settings`; vacío = sin límite): antelación mínima en horas,
  máximo de tartas por día (total y por tamaño; al llegar, el día desaparece del widget), antelación
  mínima de cancelación, confirmación manual (los encargos web quedan `pendiente`, ocupan hueco y
  cuentan para la capacidad). El staff nunca está sujeto a ellas.
- **Festivos** (`business_day_overrides`): un día concreto usa el horario de otro día de la semana o
  queda cerrado. Vacaciones largas y franjas sueltas siguen en Bloqueos.
- **Panel**: Agenda con sabor/tamaño (semana = una columna por día), estados pendiente → confirmado →
  **listo** → recogido (`completada`) / no recogido (`no_show`) / cancelado, **Nuevo encargo**,
  **Producción** (recuento por sabor y tamaño + hora de recogida, por día o semana, imprimible),
  **Catálogo** (sabores, niveles, precios) y, en Configuración, «Reglas de los encargos online» y
  «Festivos y días especiales». Placeholders extra del email de confirmación: `{sabor}` y `{tamano}`.
- **Alta de un negocio así**: `supabase/demo/gen_cheesecake_ando.mjs` genera
  `setup_cheesecake_ando.sql` leyendo la carta de la web (idempotente); el usuario de staff se añade
  después desde Admin → negocio → Usuarios.

### Pedidos online para llevar (2026-11-10)
Un negocio `restaurante` con `online_orders = true` (se activa en `Configuración → Pedidos online para llevar`; no
es un tipo nuevo de `business_type`, así que La Plaza, La Taberna del Herrero… pueden activarlo sin migrar datos).
Un pedido tiene varias líneas, por eso **no** usa `bookings` (a diferencia del modo encargo de citas).
- **Widget** (`TakeawayFlow.tsx`): pestañas «Reservar mesa» / «Pedir para llevar». Carta por categorías (alérgenos,
  «agotado»), extras por plato (obligatorios u opcionales, mín/máx, suplemento), carrito, día y hora de recogida
  (solo huecos libres), datos (email opcional) y localizador. «Mi reserva» (`Lookup.tsx`) busca primero reserva y
  luego pedido; el cliente puede cancelar mientras esté `nuevo`.
- **Servidor**: Edge Function `create-order` (pública, rate limit por IP) → RPC `create_public_order`, que **recalcula
  todos los precios desde la carta** (el cliente solo manda ids y cantidades), valida extras, hueco de recogida,
  pedidos máximos por hueco y pedido mínimo bajo lock, y crea/actualiza el cliente. Pago siempre en el local (Stripe
  queda en Pendientes). Email de confirmación (`buildOrderEmail`) solo si el cliente dejó email.
- **Panel**: `Pedidos` (Realtime sobre `orders`; globo con los nuevos en el menú y aviso sonoro; Hoy / Próximos 15
  días / Otro día; estados nuevo → preparando → listo → entregado o cancelado; pausa «Aceptando pedidos»;
  comanda imprimible; enlace a WhatsApp) y `Carta` (pestañas Platos / Extras y opciones / Ajustes de pedidos:
  tiempo de preparación, hueco, pedidos por hueco, antelación máxima, mínimo y horario de recogida con varias
  franjas por día). Los bloqueos de negocio (`Bloqueos`) también cierran los huecos de recogida.
- **Alta de un negocio así**: activar el interruptor, crear categorías/platos/extras, guardar los ajustes y el
  horario de recogida (sin ajustes ni franjas, el widget muestra «nada disponible»).

### Psicólogo
Todo gateado por `business.type === 'psicologo'` en panel y Edge Function.
- Ficha de cliente con pestañas **Historial** (sesiones `client_sessions`: objetivo, notas, seguimiento, tareas/pautas; la más reciente primero), **Editar**, **Informe** (resumen generado por Gemini a partir de todas las sesiones, persistido en `client_ai_reports`; reintento automático ×3 ante 503/429/timeout) y **Recibo** (PDF no fiscal con `jspdf`, 100% en navegador, usa `customers.nif`).
- Sección **Seguimiento** en el sidebar: cita en curso y siguiente; "Empezar cita" abre el formulario de sesión ligado a la reserva.
- Clave de Gemini **por negocio** (`Configuración → Informes con IA`): el tier gratuito limita por clave (~10 req/min), y no se mezclan datos clínicos de distintos tenants bajo una clave.

### Restaurante
- **Franjas y aforo** por franja: horario, granularidad, aforo total, duración por defecto y por nº de comensales, última hora de reserva, pacing por slot (opcional), stock online, doblar mesa, tiempo de limpieza.
- **Mesas y zonas**: zonas (`reservable_online`), mesas con capacidad mín/máx y prioridad, combinaciones manuales para grupos grandes. Asignación best-fit automática (menor desperdicio → prioridad → nombre; cae a combinación si ninguna mesa individual encaja) con override manual. Sin mesas cargadas, el motor funciona solo con aforo agregado.
- **Reglas de reserva**: antelación mín/máx, mín/máx comensales online, confirmación manual (reservas web quedan `pendiente` hasta confirmarlas).
- **Plano de sala** en tiempo real (Supabase Realtime sobre `bookings`): estado por mesa, sentar / no-show / liberar, **walk-ins** (`create_walkin_booking`, mismo motor de asignación), **lista de espera** con aviso por WhatsApp (`notify-waitlist`) y "Sentar".
- Estados de reserva: confirmada / pendiente / sentada / completada / ausente / cancelada.

### Autónomo (2026-09-28)
Sin reserva online ni widget; mini-CRM propio, un único usuario por negocio
(`apps/dashboard/src/business/crm/`).
- **Pipeline** (`crm_pipeline_stages`/`crm_cards`): kanban con etapas editables (crear,
  renombrar, color, reordenar, eliminar con reasignación obligatoria de tarjetas —
  `crm_delete_pipeline_stage`), drag & drop táctil (`@dnd-kit`) siempre permitido, sin pasar
  por RPC. Tarjeta rápida (cliente + teléfono + trabajo).
- **Agenda interna** (`crm_events`, independiente de `bookings`): día/semana/mes, ligada
  opcionalmente a cliente/tarjeta.
- **Presupuestos** (`crm_budgets`/`crm_budget_lines`): líneas libres con catálogo de conceptos
  reutilizables, cálculo de base/IVA/total, numeración `P-2026-001` correlativa sin huecos
  (`crm_next_document_number`), estados borrador/enviado/aceptado/rechazado, duplicar.
- **Facturas** (`crm_invoices`/`crm_invoice_lines`, documento informativo): desde presupuesto
  aceptado o manual, numeración `F-2026-001`, estados emitida/pagada/anulada (no editable, solo
  anular), vista imprimible con `window.print()`.
- **Flujo conectado**: `crm_stage_events` mapea (opcional, editable en Configuración) cada
  evento del flujo — presupuesto enviado/aceptado, factura pagada — a una etapa del pipeline de
  ESE negocio; si no hay mapeo, no mueve nada.
- Todas las escrituras con numeración o efecto en el pipeline pasan por RPC `security definer`
  (`crm_create_budget`, `crm_accept_budget`, `crm_mark_invoice_paid`...); el resto (etapas,
  tarjetas, notas, agenda, catálogo, perfil fiscal) es CRUD directo protegido por RLS.
- Alta desde el panel super-admin siembra las 6 etapas por defecto + mapeo inicial
  (`admin-create-business`).
- **Widget de reservas para autónomos (2026-11-11, caso `turnigo`)**: un autónomo con servicios
  (`services`) y horario (`business_hours`) ya puede recibir reservas por el widget genérico
  (servicio → día/hora → formulario; no hace falta código en el widget). Turnigo tiene «Demo de
  Turnigo» y «Hablar de tu web» (30 min, lun–vie 9–18). Migración `0055`: trigger
  `trg_booking_to_crm` en `bookings` que, solo para `autonomo`, crea una tarjeta en la primera
  etapa del Pipeline + una cita en la Agenda (`crm_events.booking_id`) y borra la cita si la
  reserva se cancela. Migración `0056`: `get_available_slots` no ofrece huecos que choquen con
  citas manuales de la Agenda (`crm_events` sin `booking_id`). `create-booking` envía además un
  aviso por email a los miembros del negocio (`buildOwnerBookingNotice`). Verificado en vivo
  (reserva, tarjeta, cita, bloqueo manual y cancelación), con datos de prueba ya borrados.
  **Pendiente:** la clave Resend propia de `turnigo` (`business_integrations.resend_api_key`) da
  401 «API key is invalid», así que NI la confirmación al cliente NI el aviso al dueño se envían
  todavía; hay que poner una clave válida en `Configuración → Integraciones`.

---

## Seguridad y RLS

- RLS activado en todas las tablas; acceso de negocio vía `is_business_member(business_id)`, global solo super-admin.
- RPCs públicas (`get_public_business`, `get_public_services`, `get_available_slots`, `get_available_days`, `get_booking_by_locator`, `cancel_booking_by_locator`, y equivalentes `dining`) son `SECURITY DEFINER` para `anon` — el linter de Supabase las marca; es intencionado.
- `create_public_booking`/`create_public_dining_booking` no son ejecutables por `anon`: el widget pasa siempre por `create-booking`.
- `replace_business_hours_from_sync` solo es ejecutable por `service_role`.
- Hardening opcional en Supabase: *Leaked Password Protection* y mover `pg_trgm` fuera de `public`.

---

## Datos de demostración

`seed.sql` crea *Restaurante La Plaza* (`restaurante-la-plaza`, `staff@restaurante.test` / `Restaurante1234!`, con zonas Interior/Terraza y 10 mesas) y *Barbería El Corte* (`barberia-demo`, `staff@barberia.test` / `Barberia1234!`) más un super-admin `admin@reservas.test` / `Admin1234!`.

En producción **solo existe el restaurante**: la barbería y `admin@reservas.test` se borraron. El único super-admin es la cuenta real del dueño. Para probar citas/psicólogo se usa un negocio real (ver `CLAUDE.md`).

---

## Pendientes

Lista única. Si retomas el proyecto, empieza por aquí.

### Bloqueados por algo externo

| Pendiente | Bloqueado por | Al desbloquear |
|---|---|---|
| **Huella bancaria y prepago (Stripe)** | El negocio necesita cuenta de Stripe (vale test) | `SetupIntent` (huella) / `PaymentIntent` (prepago) + aviso legal de política de cancelación antes de confirmar |
| **Resumen de reseñas con IA** | Aprobación "Basic API Access" de Google Business Profile API | Leer reseñas vía GBP API, resumir, mostrar en Reportes |
| **Horario desde Google Business Profile operativo** (código desplegado, inerte) | Misma aprobación de Google: ficha verificada 60+ días, web propia enlazada, solicitante owner/manager; sin plazo | Conectar en `Configuración → Horario en Google Business Profile` y comprobar la siguiente pasada del cron (minuto 5) |
| **Google Calendar operativo de punta a punta** | Ningún negocio ha puesto aún su Client ID/Secret en `Configuración → Integraciones` | Conectar un profesional → exportar cita → ver ocupados importados |
| **Ver una generación exitosa del Informe de IA** | Gemini devolviendo 503/429 en todos los intentos hasta ahora (capacidad de Google) | Confirmar contenido generado + fila en `client_ai_reports` + visualización en la pestaña Informe |
| **Buzón de WhatsApp: envío real y push** — desplegado y activado en Ana el 2026-11-12; webhook verificado con mensajes firmados simulados | Alta en Meta (app, número, token, App Secret) | Pegar URL y verify token en Meta (WhatsApp → Configuración → Webhook, campo `messages`), guardar Phone number ID/token/App Secret, escribir desde un móvil, contestar desde el panel y comprobar el push |
| **Contraseña por email (login «Primera vez o contraseña olvidada» + alta de usuarios solo con correo)** — desplegado 2026-11-10 | `RESEND_API_KEY` global sin poner en Supabase (el usuario la pondrá); solo `centrodepsicologia-anasanchez` y `turnigo` tienen Resend propio | Pedir el enlace desde el login, elegir contraseña (la teclea el usuario), probar alta sin contraseña y pantalla de enlace caducado. Detalle en `memory/sesion-2026-11-10-password-por-email.md` |

### Decisión pendiente del usuario
- **Pasar Supabase a plan Pro** ($25/mes): el plan Free pausa el proyecto tras 7 días sin actividad; los crons probablemente lo evitan pero sin garantía, y ya hay negocios reales dependiendo de la plataforma.

### Auditoría de seguridad (2026-09-26) — falta terminar
Detalle completo en `memory/project-reservas-saas.md`. Ya hecho: 2 fallos de autorización reales
corregidos, validación (zod) en `create-booking` + widget + la mayoría del panel, rate limiting en
las 8 Edge Functions con datos de usuario (`create-booking`, `send-confirmation-email`,
`generate-client-ai-report`, `notify-waitlist`, `google-oauth-start`, `google-business-oauth-start`,
`admin-business-users`, `admin-create-business`), dependencias vulnerables actualizadas
(`react-router-dom`, `jspdf`). Queda:
- ~~Validación en Servicios/Mesas/Franjas/Bloqueos y admin/Businesses+BusinessDetail~~ hecha (schemas zod en `packages/shared/src/validation.ts`, pendiente de verificar en Cloudflare).
- Vite 5→8 (aviso `esbuild` dev-only): pospuesto a propósito, decisión del usuario — solo expone el
  servidor de desarrollo local, no la producción que sirve Cloudflare.

### Auditoría de seguridad (2026-11-17) — arreglos y pendientes
Informe completo fuera del repo (`~/security-audit-skill/reservas-online/run-1/REPORT.md`; solo lectura de código, sin ejecutar nada).
Arreglado en `0058_security_audit_fixes.sql` y en las Edge Functions/panel (ver el commit): menú público
entre negocios, RPC sin comprobación de pertenencia, FKs de reservas/combos entre negocios, contactos de
asesoría tras quitar a un gestor, ocupación de mesas `sentada`, auto-ascenso de directiva, asignados de
tareas, claves de Resend solo para propietario, rango de `get_available_days`, índice de localizador,
zona horaria válida, bucket `logos`, `agency-push` sin secreto, endpoints push, escapado de emails,
estado OAuth de Google, `sync-google-event`/`sync-google-busy`, CSV, caché/push al cerrar sesión, enlace de contraseña.
**Pendiente de decisión o de comprobar en producción:**
- ¿Registro público de Supabase Auth desactivado? (cierra o abre `admin-link-existing-auth-user…`).
- Cuentas `*.test` y contraseñas de demo del repo en producción: borrar o rotar.
- `is_business_member` ignora `businesses.is_active` (un negocio desactivado conserva el acceso del personal).
- Bandeja de WhatsApp de una asesoría visible para todo el personal; `phone_number_id` sin verificar de quién es;
  `whatsapp_update_message_status` sin filtrar por negocio; recordatorios a teléfonos sin verificar.
- `password-setup` envía el enlace con la clave de Resend del negocio (global `RESEND_API_KEY` aún sin poner).
- Hueco de hora de verano en `get_available_slots`; `dining_table_busy` escanea todas las reservas;
  restricción `bookings_table_no_overlap` sin `sentada`; borrar un negocio deja archivos en Storage;
  invitaciones de Google ocupan agenda; fallo de límite por IP en abierto.

### Sin priorizar (el usuario dijo que no hace falta todavía)
- API pública / webhooks por negocio.
- Dashboard agregado multi-local (el selector de negocio de `Layout.tsx` ya cubre varios negocios por usuario).
- Página de "ayuda de configuración" en el panel que resuma pasos y costes de cada integración para negocios nuevos (idea, no pedida).

### Mejoras menores
- **Verificar en vivo en el negocio Mimate** (2026-09-22, sin verificar porque requiere que el usuario inicie sesión en el navegador de pruebas): colores por profesional en Semana/Mes/Día, filtro por profesional en la leyenda, y que al cambiar de pestaña del navegador y volver ya no se reinicia la pantalla (fix en `lib/auth.tsx`: supabase-js re-emite `SIGNED_IN` al volver a la pestaña y antes eso desmontaba todo el panel).
- **Conservar borradores al cambiar de sección dentro del panel** (p.ej. formulario a medias en Clientes → ir a Agenda → volver): hoy se pierde porque la pantalla se desmonta, comportamiento normal de una SPA. Ofrecido al usuario como trabajo aparte; sin respuesta todavía.
- Probar en vivo añadir/quitar/cambiar rol en la pestaña "Usuarios" del super-admin (solo se ha verificado el listado).
- Selector de ubicación de Google Business Profile para cuentas con varias fichas.
- Editor visual de posiciones de mesa (drag & drop; `dining_tables.pos_x/pos_y` existen sin usar).
- Reasignación manual de mesa para reservas con combinación (`table_combo_id`), bloqueada a propósito.
- Drag & drop en la rejilla semanal/mensual de la Agenda.
- Multi-idioma del widget; más proveedores de email/SMS.
