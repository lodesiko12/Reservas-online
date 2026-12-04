-- 0074_booking_modality.sql
-- Modalidad de la cita: presencial u online.
--   * services.online_available: el servicio admite sesión online (si no, no se pregunta).
--   * bookings.modality: 'presencial' | 'online'; null en servicios sin opción online y en citas antiguas.
-- Mismo horario y precio en ambas modalidades.
-- Funciones reescritas desde pg_get_functiondef de producción; se borran las firmas antiguas para no
-- dejar sobrecargas ambiguas, y se restauran los mismos permisos.

alter table public.services add column if not exists online_available boolean not null default false;
alter table public.bookings add column if not exists modality text;
alter table public.bookings add constraint bookings_modality_check check (modality is null or modality in ('presencial', 'online'));

-- Modalidad final de una cita según el servicio (null si el servicio no tiene opción online).
create or replace function public.resolve_booking_modality(p_service_id uuid, p_modality text)
returns text language plpgsql stable security definer set search_path = public as $$
declare v_online boolean;
begin
  if p_modality is not null and p_modality not in ('presencial', 'online') then
    raise exception 'Modalidad no válida';
  end if;
  select online_available into v_online from services where id = p_service_id;
  if not coalesce(v_online, false) then
    if p_modality = 'online' then raise exception 'Este servicio no se puede hacer online'; end if;
    return null;
  end if;
  return coalesce(p_modality, 'presencial');
end;
$$;
revoke all on function public.resolve_booking_modality(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- get_public_services: devuelve también online_available (cambia el tipo de retorno).
drop function public.get_public_services(uuid);
CREATE FUNCTION public.get_public_services(p_business_id uuid)
 RETURNS TABLE(id uuid, name text, duration_min integer, price numeric, professionals jsonb, size_key text, size_label text, option_group text, online_available boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select s.id, s.name, s.duration_min, s.price,
    coalesce(
      (select jsonb_agg(jsonb_build_object('id', pr.id, 'name', pr.name, 'color', pr.color) order by pr.name)
       from service_professionals sp
       join professionals pr on pr.id = sp.professional_id and pr.is_active
       where sp.service_id = s.id),
      '[]'::jsonb
    ) as professionals,
    s.size_key, s.size_label, s.option_group, s.online_available
  from services s
  where s.business_id = p_business_id and s.is_active
    and exists (select 1 from businesses b where b.id = p_business_id and b.is_active)
  order by s.sort_order, s.name
$function$;
revoke all on function public.get_public_services(uuid) from public;
grant execute on function public.get_public_services(uuid) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- create_public_booking: nuevo parámetro p_modality.
drop function public.create_public_booking(uuid, uuid, timestamptz, text, text, text, text, text, booking_channel, uuid, uuid);
CREATE FUNCTION public.create_public_booking(p_business_id uuid, p_service_id uuid, p_starts_at timestamp with time zone, p_name text, p_last_name text, p_phone text, p_email text, p_notes text DEFAULT NULL::text, p_channel booking_channel DEFAULT 'web'::booking_channel, p_professional_id uuid DEFAULT NULL::uuid, p_option_id uuid DEFAULT NULL::uuid, p_modality text DEFAULT NULL::text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_dur int; v_prof uuid; v_ends timestamptz; v_active boolean;
  v_tz text; v_cust uuid; v_locator text; v_row public.bookings; v_ok boolean;
  v_has_any_prof boolean; v_date date;
  v_order boolean; v_group text; v_opt_label text; v_status booking_status; v_confirm boolean;
  v_email text := nullif(btrim(coalesce(p_email, '')), '');
  v_modality text;
begin
  select is_active, timezone, order_mode into v_active, v_tz, v_order from businesses where id = p_business_id;
  if not coalesce(v_active, false) then raise exception 'Negocio no disponible'; end if;

  select duration_min, option_group into v_dur, v_group
  from services where id = p_service_id and business_id = p_business_id and is_active;
  if not found then raise exception 'Servicio no válido'; end if;
  v_ends := p_starts_at + make_interval(mins => v_dur);
  v_date := (p_starts_at at time zone v_tz)::date;
  v_modality := public.resolve_booking_modality(p_service_id, p_modality);

  if v_order then
    if p_option_id is null then raise exception 'Elige un sabor'; end if;
    select o.name into v_opt_label
    from service_options o
    where o.id = p_option_id and o.business_id = p_business_id
      and o.option_group is not distinct from v_group
      and (o.is_available or p_channel <> 'web');
    if not found then raise exception 'Ese sabor no está disponible'; end if;
  end if;

  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  select exists (select 1 from service_professionals where service_id = p_service_id) into v_has_any_prof;

  if p_professional_id is not null then
    if not exists (
      select 1 from service_professionals
      where service_id = p_service_id and professional_id = p_professional_id
    ) then
      raise exception 'Ese profesional no ofrece este servicio';
    end if;
    v_prof := p_professional_id;
  elsif v_has_any_prof then
    select sp.professional_id into v_prof
    from service_professionals sp
    join professionals pr on pr.id = sp.professional_id
    where sp.service_id = p_service_id
      and exists (
        select 1 from public.get_available_slots(p_business_id, p_service_id, v_date, sp.professional_id, p_channel) s
        where s.slot_start = p_starts_at
      )
    order by pr.name
    limit 1;
    if v_prof is null then raise exception 'El horario seleccionado ya no está disponible'; end if;
  else
    v_prof := null;
  end if;

  select exists (
    select 1 from public.get_available_slots(p_business_id, p_service_id, v_date, v_prof, p_channel) s
    where s.slot_start = p_starts_at
  ) into v_ok;
  if not v_ok then raise exception 'El horario seleccionado ya no está disponible'; end if;

  v_status := 'confirmada';
  if v_order and p_channel = 'web' then
    select require_confirmation into v_confirm from order_settings where business_id = p_business_id;
    if coalesce(v_confirm, true) then v_status := 'pendiente'; end if;
  end if;

  if public.normalize_phone(p_phone) is not null then
    insert into public.customers (business_id, full_name, last_name, phone, email)
    values (p_business_id, p_name, p_last_name, p_phone, v_email)
    on conflict (business_id, phone_norm) where phone_norm is not null do update
      set email      = coalesce(public.customers.email, excluded.email),
          updated_at = now()
    returning id into v_cust;
  else
    insert into public.customers (business_id, full_name, last_name, phone, email)
    values (p_business_id, p_name, p_last_name, p_phone, v_email)
    returning id into v_cust;
  end if;

  v_locator := public.generate_locator();

  insert into public.bookings (
    business_id, type, service_id, professional_id, starts_at, ends_at,
    customer_id, customer_name, customer_last_name, customer_phone, customer_email,
    locator, status, channel, notes, option_id, option_label, modality
  ) values (
    p_business_id, 'citas', p_service_id, v_prof, p_starts_at, v_ends,
    v_cust, p_name, p_last_name, p_phone, v_email,
    v_locator, v_status, p_channel, p_notes,
    case when v_order then p_option_id end, v_opt_label, v_modality
  ) returning * into v_row;

  return v_row;
end $function$;
revoke all on function public.create_public_booking(uuid, uuid, timestamptz, text, text, text, text, text, booking_channel, uuid, uuid, text) from public, anon;
grant execute on function public.create_public_booking(uuid, uuid, timestamptz, text, text, text, text, text, booking_channel, uuid, uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- create_manual_booking_free_time: nuevo parámetro p_modality.
drop function public.create_manual_booking_free_time(uuid, uuid, timestamptz, text, text, text, text, text, uuid);
create function public.create_manual_booking_free_time(
  p_business_id uuid, p_service_id uuid, p_starts_at timestamptz, p_name text, p_last_name text,
  p_phone text, p_email text, p_notes text default null, p_professional_id uuid default null, p_modality text default null
)
returns public.bookings
language plpgsql security definer set search_path = public
as $$
declare
  v_dur int; v_cust uuid; v_row public.bookings; v_modality text;
  v_email text := nullif(btrim(coalesce(p_email, '')), '');
begin
  if auth.uid() is null or not coalesce(public.is_business_member(p_business_id), false) then
    raise exception 'No autorizado';
  end if;
  if not exists (select 1 from businesses where id = p_business_id and is_active and not coalesce(order_mode, false)) then
    raise exception 'Negocio no disponible';
  end if;
  if nullif(btrim(coalesce(p_name, '')), '') is null then raise exception 'Falta el nombre'; end if;
  if p_starts_at is null then raise exception 'Falta la fecha y hora'; end if;

  select duration_min into v_dur
  from services where id = p_service_id and business_id = p_business_id and is_active;
  if not found then raise exception 'Servicio no válido'; end if;
  v_modality := public.resolve_booking_modality(p_service_id, p_modality);

  if p_professional_id is not null then
    if not exists (
      select 1 from service_professionals sp join professionals pr on pr.id = sp.professional_id
      where sp.service_id = p_service_id and sp.professional_id = p_professional_id and pr.business_id = p_business_id
    ) then
      raise exception 'Ese profesional no ofrece este servicio';
    end if;
  elsif exists (select 1 from service_professionals where service_id = p_service_id) then
    raise exception 'Elige un profesional';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  if public.normalize_phone(p_phone) is not null then
    insert into public.customers (business_id, full_name, last_name, phone, email)
    values (p_business_id, p_name, p_last_name, p_phone, v_email)
    on conflict (business_id, phone_norm) where phone_norm is not null do update
      set email = coalesce(public.customers.email, excluded.email), updated_at = now()
    returning id into v_cust;
  else
    insert into public.customers (business_id, full_name, last_name, phone, email)
    values (p_business_id, p_name, p_last_name, p_phone, v_email)
    returning id into v_cust;
  end if;

  insert into public.bookings (
    business_id, type, service_id, professional_id, starts_at, ends_at,
    customer_id, customer_name, customer_last_name, customer_phone, customer_email,
    locator, status, channel, notes, modality
  ) values (
    p_business_id, 'citas', p_service_id, p_professional_id, p_starts_at, p_starts_at + make_interval(mins => v_dur),
    v_cust, p_name, p_last_name, p_phone, v_email,
    public.generate_locator(), 'confirmada', 'manual', p_notes, v_modality
  ) returning * into v_row;

  return v_row;
end;
$$;
revoke all on function public.create_manual_booking_free_time(uuid, uuid, timestamptz, text, text, text, text, text, uuid, text) from public, anon;
grant execute on function public.create_manual_booking_free_time(uuid, uuid, timestamptz, text, text, text, text, text, uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Notificación de reserva online: añade la modalidad si la hay.
create or replace function public.notify_online_booking()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_tz text; v_enabled boolean; v_title text;
begin
  if new.channel <> 'web' or new.status = 'cancelada' then return new; end if;
  select coalesce(timezone, 'Europe/Madrid'), online_booking_notifications into v_tz, v_enabled
    from public.businesses where id = new.business_id;
  if not coalesce(v_enabled, false) then return new; end if;
  v_title := 'Nueva reserva online - ' || trim(new.customer_name || ' ' || coalesce(new.customer_last_name, ''))
             || ' ' || to_char(new.starts_at at time zone v_tz, 'DD/MM/YYYY HH24:MI')
             || case new.modality when 'online' then ' · Sesión online' when 'presencial' then ' · Presencial' else '' end;
  insert into public.business_notifications (business_id, user_id, kind, title, booking_id)
  select new.business_id, bu.user_id, 'reserva_online', v_title, new.id
    from public.business_users bu where bu.business_id = new.business_id
  on conflict do nothing;
  return new;
end;
$$;
