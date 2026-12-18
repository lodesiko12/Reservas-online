-- 0078_consultation_reason.sql
-- Motivo de consulta (problemática a trabajar) pedido en el widget. Es un dato de salud:
--   * No va en bookings.notes (lo ve todo el personal y se copia a Google Calendar).
--   * Tabla propia con la misma regla que las notas clínicas: solo quien tiene acceso clínico
--     al paciente (responsable, cobertura vigente o acceso excepcional registrado).
--   * Lo escribe la Edge Function create-booking (service_role) al reservar; el panel solo lo lee.
--   * Obligatorio solo en los negocios con businesses.consultation_reason_required.

alter table public.businesses add column if not exists consultation_reason_required boolean not null default false;

create table public.booking_consultation_reasons (
  booking_id  uuid primary key references public.bookings(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  reason      text not null check (length(btrim(reason)) between 3 and 1000),
  created_at  timestamptz not null default now()
);
create index idx_booking_consultation_reasons_customer on public.booking_consultation_reasons(customer_id);

alter table public.booking_consultation_reasons enable row level security;
create policy booking_consultation_reasons_clinical on public.booking_consultation_reasons for all to authenticated
  using (public.can_access_clinical(customer_id))
  with check (public.can_access_clinical(customer_id));
revoke all on public.booking_consultation_reasons from anon;

-- get_public_business: el widget necesita saber si pedir el motivo (cambia el tipo de retorno).
drop function public.get_public_business(text);
CREATE FUNCTION public.get_public_business(p_slug text)
 RETURNS TABLE(id uuid, name text, type business_type, primary_color text, logo_url text, timezone text, slot_interval_min integer, order_mode boolean, online_orders boolean, consent_required boolean, consent_text text, consent_url text, review_consent_required boolean, consultation_reason_required boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select id, name, type, primary_color, logo_url, timezone, slot_interval_min, order_mode, online_orders,
         consent_required, consent_text, consent_url, review_consent_required, consultation_reason_required
  from businesses where slug = p_slug and is_active
$function$;
revoke all on function public.get_public_business(text) from public;
grant execute on function public.get_public_business(text) to anon, authenticated, service_role;

-- Activar en el Centro de Psicología Ana Sánchez.
update public.businesses set consultation_reason_required = true where slug = 'centrodepsicologia-anasanchez';
