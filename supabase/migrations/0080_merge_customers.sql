-- 0080_merge_customers.sql
-- Fusionar dos fichas de paciente que son la misma persona (duplicados).
--   * merge_customers(keep, remove): lo llama el panel. Permisos: propietaria, o quien tiene acceso
--     clínico a los dos (la responsable), o cualquier miembro si el negocio no es de psicología.
--   * merge_customers_core(keep, remove, user): la lógica; solo service_role (se puede probar sin sesión).
--   * Pasan a la ficha que se conserva las citas, sesiones, informes, motivos de consulta,
--     consentimientos, historial de accesos, presupuestos/facturas/tarjetas/eventos del CRM,
--     pedidos y conversaciones de WhatsApp. Se completan los datos que falten (teléfono, email...).
--     Si había dos teléfonos o dos emails distintos, el de la ficha eliminada se anota en las notas.
--   * La ficha duplicada se elimina. Queda un registro en customer_merges (quién, cuándo, copia de la
--     ficha eliminada e ids de lo movido) por si hay que recuperarla, y una línea en el registro
--     de accesos clínicos.
--   * Si los dos tienen responsable distinta, no se fusionan (la responsable debe traspasar primero).

create table public.customer_merges (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses(id) on delete cascade,
  kept_id          uuid not null references public.customers(id) on delete cascade,
  removed_id       uuid not null,
  removed_snapshot jsonb not null,
  moved            jsonb not null,
  merged_by        uuid references auth.users(id) on delete set null,
  merged_at        timestamptz not null default now()
);
create index idx_customer_merges_business on public.customer_merges(business_id, merged_at desc);
create index idx_customer_merges_kept on public.customer_merges(kept_id);

alter table public.customer_merges enable row level security;
create policy customer_merges_select on public.customer_merges for select to authenticated
  using (public.is_business_owner(business_id));
-- Sin insert/update/delete: solo la función (security definer).
revoke all on public.customer_merges from anon;
revoke insert, update, delete on public.customer_merges from authenticated;

create or replace function public.merge_customers_core(p_keep uuid, p_remove uuid, p_user uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_biz uuid;
  k public.customers%rowtype;
  r public.customers%rowtype;
  v_moved jsonb := '{}'::jsonb;
  v_ids jsonb;
  v_notes text;
  v_extra text := '';
  v_counts jsonb;
begin
  if p_keep is null or p_remove is null or p_keep = p_remove then
    raise exception 'Elige dos pacientes distintos';
  end if;
  select business_id into v_biz from public.customers where id = p_keep;
  if v_biz is null then raise exception 'Paciente no encontrado'; end if;
  -- Misma clave que al crear reservas: nadie añade una cita al duplicado mientras se fusiona.
  perform pg_advisory_xact_lock(hashtext(v_biz::text));
  select * into k from public.customers where id = p_keep for update;
  select * into r from public.customers where id = p_remove for update;
  if r.id is null or k.id is null then raise exception 'Paciente no encontrado'; end if;
  if k.business_id <> r.business_id then raise exception 'Los pacientes son de negocios distintos'; end if;
  if k.professional_id is not null and r.professional_id is not null and k.professional_id <> r.professional_id then
    raise exception 'Tienen distinta profesional responsable. La responsable de uno debe traspasarlo antes de fusionarlos.';
  end if;

  -- 1) Mover lo que cuelga del duplicado, guardando los ids para poder recuperarlo.
  with m as (update public.bookings set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('bookings', v_ids);
  with m as (update public.client_sessions set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('client_sessions', v_ids);
  with m as (update public.client_ai_reports set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('client_ai_reports', v_ids);
  with m as (update public.booking_consultation_reasons set customer_id = p_keep where customer_id = p_remove returning booking_id)
    select coalesce(jsonb_agg(booking_id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('booking_consultation_reasons', v_ids);
  with m as (update public.consent_records set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('consent_records', v_ids);
  with m as (update public.clinical_access_log set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('clinical_access_log', v_ids);
  with m as (update public.crm_budgets set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('crm_budgets', v_ids);
  with m as (update public.crm_invoices set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('crm_invoices', v_ids);
  with m as (update public.crm_cards set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('crm_cards', v_ids);
  with m as (update public.crm_events set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('crm_events', v_ids);
  with m as (update public.orders set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('orders', v_ids);
  with m as (update public.shop_orders set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('shop_orders', v_ids);
  with m as (update public.whatsapp_conversations set customer_id = p_keep where customer_id = p_remove returning id)
    select coalesce(jsonb_agg(id), '[]') into v_ids from m;
  v_moved := v_moved || jsonb_build_object('whatsapp_conversations', v_ids);

  -- 2) Datos de la ficha. Primero se libera el teléfono del duplicado (índice único por negocio).
  update public.customers set phone = null where id = p_remove;
  if nullif(btrim(k.phone), '') is not null and nullif(btrim(r.phone), '') is not null
     and k.phone_norm is distinct from public.normalize_phone(r.phone) then
    v_extra := v_extra || E'\nTeléfono: ' || btrim(r.phone);
  end if;
  if nullif(btrim(k.email), '') is not null and nullif(btrim(r.email), '') is not null
     and lower(btrim(k.email)) <> lower(btrim(r.email)) then
    v_extra := v_extra || E'\nEmail: ' || btrim(r.email);
  end if;
  v_notes := nullif(concat_ws(E'\n---\n', nullif(btrim(k.notes), ''), nullif(btrim(r.notes), '')), '');
  if v_extra <> '' then
    v_notes := concat_ws(E'\n---\n', v_notes,
      'Datos de la ficha fusionada «' || btrim(r.full_name || ' ' || coalesce(r.last_name, '')) || '»:' || v_extra);
  end if;

  update public.customers set
    last_name       = coalesce(nullif(btrim(k.last_name), ''), nullif(btrim(r.last_name), '')),
    phone           = coalesce(nullif(btrim(k.phone), ''), nullif(btrim(r.phone), '')),
    email           = coalesce(nullif(btrim(k.email), ''), nullif(btrim(r.email), '')),
    nif             = coalesce(nullif(btrim(k.nif), ''), nullif(btrim(r.nif), '')),
    birth_date      = coalesce(k.birth_date, r.birth_date),
    profession      = coalesce(nullif(btrim(k.profession), ''), nullif(btrim(r.profession), '')),
    address         = coalesce(nullif(btrim(k.address), ''), nullif(btrim(r.address), '')),
    city            = coalesce(nullif(btrim(k.city), ''), nullif(btrim(r.city), '')),
    province        = coalesce(nullif(btrim(k.province), ''), nullif(btrim(r.province), '')),
    postal_code     = coalesce(nullif(btrim(k.postal_code), ''), nullif(btrim(r.postal_code), '')),
    tags            = coalesce((select array_agg(distinct t) from unnest(coalesce(k.tags, '{}') || coalesce(r.tags, '{}')) t), '{}'),
    notes           = v_notes,
    professional_id = coalesce(k.professional_id, r.professional_id),
    updated_at      = now()
  where id = p_keep;

  -- 3) Registro y baja del duplicado.
  insert into public.customer_merges (business_id, kept_id, removed_id, removed_snapshot, moved, merged_by)
  values (v_biz, p_keep, p_remove, to_jsonb(r), v_moved, p_user);
  insert into public.clinical_access_log (business_id, customer_id, user_id, action, detail)
  values (v_biz, p_keep, p_user, 'fusion_pacientes',
          left('Fusionado con: ' || btrim(r.full_name || ' ' || coalesce(r.last_name, '')), 200));

  delete from public.customers where id = p_remove;
  perform public.recount_customer(p_keep);

  select jsonb_object_agg(key, jsonb_array_length(value)) into v_counts from jsonb_each(v_moved);
  return jsonb_build_object('kept', p_keep, 'removed', p_remove, 'moved', v_counts);
end;
$$;
revoke all on function public.merge_customers_core(uuid, uuid, uuid) from public, anon, authenticated;

create or replace function public.merge_customers(p_keep uuid, p_remove uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_biz uuid; v_type business_type; v_ok boolean;
begin
  if auth.uid() is null then raise exception 'No autorizado'; end if;
  select c.business_id, b.type into v_biz, v_type
  from public.customers c join public.businesses b on b.id = c.business_id where c.id = p_keep;
  if v_biz is null or not coalesce(public.is_business_member(v_biz), false) then
    raise exception 'No autorizado';
  end if;
  if not exists (select 1 from public.customers where id = p_remove and business_id = v_biz) then
    raise exception 'Paciente no válido';
  end if;
  v_ok := coalesce(public.is_business_owner(v_biz), false)
          or v_type <> 'psicologo'
          or (public.can_access_clinical(p_keep) and public.can_access_clinical(p_remove));
  if not v_ok then
    raise exception 'Solo la propietaria o la profesional responsable de estos pacientes puede fusionarlos.';
  end if;
  return public.merge_customers_core(p_keep, p_remove, auth.uid());
end;
$$;
revoke all on function public.merge_customers(uuid, uuid) from public, anon;
grant execute on function public.merge_customers(uuid, uuid) to authenticated;
