-- 0076_whatsapp_zernio.sql
-- Buzón de WhatsApp a través de Zernio (coexistencia: el número sigue en la app WhatsApp Business).
-- La ruta directa con Meta no cambia. La API key y el secreto del webhook son secretos globales de
-- Edge Functions (ZERNIO_API_KEY, ZERNIO_WEBHOOK_SECRET); aquí solo se guarda qué cuenta es de cada negocio.

alter table public.businesses
  add column if not exists whatsapp_provider text not null default 'meta'
  check (whatsapp_provider in ('meta', 'zernio'));

alter table public.business_integrations add column if not exists zernio_account_id text;
create unique index if not exists uq_business_integrations_zernio_account
  on public.business_integrations(zernio_account_id) where zernio_account_id is not null;

alter table public.whatsapp_conversations add column if not exists zernio_conversation_id text;

-- WhatsApp puede ocultar el teléfono de un contacto (identificador BSUID): sin relajar esta
-- comprobación esos mensajes se perderían.
alter table public.whatsapp_conversations drop constraint if exists whatsapp_conversations_wa_id_check;
alter table public.whatsapp_conversations add constraint whatsapp_conversations_wa_id_check
  check (wa_id ~ '^[A-Za-z0-9._:-]{3,80}$');

-- Mensaje SALIENTE que llega por webhook (escrito desde la app del móvil, o eco de un envío por API).
-- Idempotente por wa_message_id. No suma no leídos: si se contesta desde el móvil, ya está visto.
create or replace function public.whatsapp_ingest_outbound(
  p_business_id   uuid,
  p_wa_id         text,
  p_contact_name  text,
  p_wa_message_id text,
  p_msg_type      text,
  p_body          text,
  p_wa_timestamp  timestamptz default now()
) returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_conv uuid;
  v_ins  uuid;
  v_cust uuid;
  v_tail text := right(regexp_replace(p_wa_id, '\D', '', 'g'), 9);
  v_prev text := left(coalesce(nullif(btrim(p_body), ''), '[' || coalesce(p_msg_type, 'mensaje') || ']'), 140);
  v_ts   timestamptz := coalesce(p_wa_timestamp, now());
begin
  select id into v_conv from public.whatsapp_conversations where business_id = p_business_id and wa_id = p_wa_id;
  if v_conv is null then
    if length(v_tail) = 9 then
      select (array_agg(c.id))[1] into v_cust from public.customers c
       where c.business_id = p_business_id and c.phone is not null
         and right(regexp_replace(c.phone, '\D', '', 'g'), 9) = v_tail
      having count(*) = 1;
    end if;
    insert into public.whatsapp_conversations (business_id, wa_id, contact_name, customer_id, last_message_at, last_preview)
    values (p_business_id, p_wa_id, nullif(left(p_contact_name, 120), ''), v_cust, v_ts, v_prev)
    on conflict (business_id, wa_id) do nothing
    returning id into v_conv;
    if v_conv is null then
      select id into v_conv from public.whatsapp_conversations where business_id = p_business_id and wa_id = p_wa_id;
    end if;
  end if;

  insert into public.whatsapp_messages (business_id, conversation_id, direction, wa_message_id, msg_type, body, status, created_at)
  values (p_business_id, v_conv, 'out', p_wa_message_id, coalesce(p_msg_type, 'text'), left(p_body, 4096), 'sent', v_ts)
  on conflict (business_id, wa_message_id) where wa_message_id is not null do nothing
  returning id into v_ins;

  if v_ins is not null then
    update public.whatsapp_conversations c set
      last_preview    = case when v_ts >= c.last_message_at then v_prev else c.last_preview end,
      last_message_at = greatest(c.last_message_at, v_ts),
      unread_count    = case when v_ts >= c.last_message_at then 0 else c.unread_count end
    where c.id = v_conv;
  end if;

  return v_conv;
end $$;

revoke execute on function public.whatsapp_ingest_outbound(uuid,text,text,text,text,text,timestamptz) from public, anon, authenticated;
grant  execute on function public.whatsapp_ingest_outbound(uuid,text,text,text,text,text,timestamptz) to service_role;
