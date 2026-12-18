-- 0077_whatsapp_zernio_extras.sql
-- Complementos del buzón de WhatsApp por Zernio:
--   * adjuntos (fotos, audios, documentos) guardados 15 días en un bucket privado
--   * confirmar / cancelar la cita contestando al recordatorio (botones de la plantilla)
--   * aviso en el panel si se corta la conexión de WhatsApp
-- Escrituras siempre por service_role (Edge Functions); el staff solo lee.

-- ---------------------------------------------------------------------
-- Avisos del panel: nuevos tipos
-- ---------------------------------------------------------------------
alter table public.business_notifications drop constraint if exists business_notifications_kind_check;
alter table public.business_notifications add constraint business_notifications_kind_check
  check (kind in ('reserva_online', 'cita_cancelada_paciente', 'cita_confirmada_paciente', 'whatsapp_desconectado'));

-- Una misma cita puede tener ahora varios avisos (reserva, confirmación, cancelación).
drop index if exists public.uq_business_notifications_booking;
create unique index uq_business_notifications_booking
  on public.business_notifications(user_id, booking_id, kind) where booking_id is not null;

-- Crea un aviso por miembro del negocio. p_push = false: aparece en el panel pero no se envía al móvil.
create or replace function public.notify_business(
  p_business_id uuid, p_kind text, p_title text, p_booking_id uuid default null, p_push boolean default true
) returns void
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.business_notifications (business_id, user_id, kind, title, booking_id, push_sent_at)
  select p_business_id, bu.user_id, p_kind, p_title, p_booking_id, case when p_push then null else now() end
    from public.business_users bu where bu.business_id = p_business_id
  on conflict do nothing;
end $$;
revoke execute on function public.notify_business(uuid,text,text,uuid,boolean) from public, anon, authenticated;
grant  execute on function public.notify_business(uuid,text,text,uuid,boolean) to service_role;

-- ---------------------------------------------------------------------
-- Adjuntos
-- ---------------------------------------------------------------------
alter table public.whatsapp_messages add column if not exists media_path       text;        -- ruta en el bucket
alter table public.whatsapp_messages add column if not exists media_mime       text;
alter table public.whatsapp_messages add column if not exists media_name       text;
alter table public.whatsapp_messages add column if not exists media_expires_at timestamptz;
alter table public.whatsapp_messages add column if not exists media_state      text
  check (media_state in ('stored', 'expired', 'failed'));
create index if not exists idx_wa_msg_media_expiry on public.whatsapp_messages(media_expires_at) where media_path is not null;

insert into storage.buckets (id, name, public, file_size_limit)
values ('whatsapp-media', 'whatsapp-media', false, 20971520)
on conflict (id) do nothing;

-- Los archivos cuelgan de <business_id>/<conversation_id>/<mensaje>.<ext>: solo los lee el personal del negocio.
create or replace function public.whatsapp_media_access(p_name text)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_biz uuid;
begin
  if split_part(p_name, '/', 1) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return false; end if;
  v_biz := split_part(p_name, '/', 1)::uuid;
  return public.is_business_member(v_biz);
end $$;
revoke execute on function public.whatsapp_media_access(text) from public, anon;
grant  execute on function public.whatsapp_media_access(text) to authenticated;

drop policy if exists wa_media_select on storage.objects;
create policy wa_media_select on storage.objects for select to authenticated
  using (bucket_id = 'whatsapp-media' and public.whatsapp_media_access(name));

-- ---------------------------------------------------------------------
-- Confirmar / cancelar contestando al recordatorio
-- ---------------------------------------------------------------------
alter table public.whatsapp_reminders_log add column if not exists reply      text check (reply in ('confirmed', 'cancelled'));
alter table public.whatsapp_reminders_log add column if not exists replied_at  timestamptz;

-- Estado de la conexión de Zernio y último aviso de desconexión (para no repetirlo).
alter table public.business_integrations add column if not exists zernio_status text;
alter table public.business_integrations add column if not exists zernio_status_alerted_at timestamptz;

-- Aplica la respuesta de un paciente a su recordatorio. Solo actúa si hay UNA cita futura
-- confirmada de ese teléfono con recordatorio enviado en las últimas 36 h; si hay varias o
-- ninguna, no hace nada y el mensaje queda como un chat normal para el personal.
create or replace function public.whatsapp_booking_reply(
  p_business_id uuid, p_wa_id text, p_action text
) returns table (result text, booking_id uuid, starts_at timestamptz, customer_name text)
language plpgsql security definer set search_path = public
as $$
declare
  v_tail  text := right(regexp_replace(p_wa_id, '\D', '', 'g'), 9);
  v_n     int;
  v_log   uuid; v_bk uuid; v_start timestamptz; v_name text; v_prev text; v_tz text; v_title text;
begin
  if p_action not in ('confirm', 'cancel') or length(v_tail) < 9 then
    return query select 'none'::text, null::uuid, null::timestamptz, null::text; return;
  end if;

  select count(*) into v_n
    from public.whatsapp_reminders_log l join public.bookings b on b.id = l.booking_id
   where l.business_id = p_business_id and l.reminder_kind = '24h'
     and l.status = 'sent' and l.sent_at > now() - interval '36 hours'
     and b.status = 'confirmada' and b.starts_at > now()
     and right(regexp_replace(coalesce(b.customer_phone, ''), '\D', '', 'g'), 9) = v_tail;
  if v_n = 0 then return query select 'none'::text, null::uuid, null::timestamptz, null::text; return; end if;
  if v_n > 1 then return query select 'ambiguous'::text, null::uuid, null::timestamptz, null::text; return; end if;

  select l.id, b.id, b.starts_at, b.customer_name, l.reply into v_log, v_bk, v_start, v_name, v_prev
    from public.whatsapp_reminders_log l join public.bookings b on b.id = l.booking_id
   where l.business_id = p_business_id and l.reminder_kind = '24h'
     and l.status = 'sent' and l.sent_at > now() - interval '36 hours'
     and b.status = 'confirmada' and b.starts_at > now()
     and right(regexp_replace(coalesce(b.customer_phone, ''), '\D', '', 'g'), 9) = v_tail;

  if v_prev is not null then
    return query select 'already'::text, v_bk, v_start, v_name; return;
  end if;

  select coalesce(timezone, 'Europe/Madrid') into v_tz from public.businesses where id = p_business_id;
  v_title := trim(v_name) || ' ' || to_char(v_start at time zone v_tz, 'DD/MM/YYYY HH24:MI');

  if p_action = 'cancel' then
    update public.bookings set status = 'cancelada' where id = v_bk;
    update public.whatsapp_reminders_log set reply = 'cancelled', replied_at = now() where id = v_log;
    perform public.notify_business(p_business_id, 'cita_cancelada_paciente', 'Cita cancelada por WhatsApp - ' || v_title, v_bk, true);
    return query select 'cancelled'::text, v_bk, v_start, v_name;
  else
    update public.whatsapp_reminders_log set reply = 'confirmed', replied_at = now() where id = v_log;
    perform public.notify_business(p_business_id, 'cita_confirmada_paciente', 'Cita confirmada por WhatsApp - ' || v_title, v_bk, false);
    return query select 'confirmed'::text, v_bk, v_start, v_name;
  end if;
end $$;
revoke execute on function public.whatsapp_booking_reply(uuid,text,text) from public, anon, authenticated;
grant  execute on function public.whatsapp_booking_reply(uuid,text,text) to service_role;
