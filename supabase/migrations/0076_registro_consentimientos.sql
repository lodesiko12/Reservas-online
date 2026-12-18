-- =====================================================================
-- 0076_registro_consentimientos.sql
-- Registro probatorio de consentimientos (RGPD art. 7.1: poder demostrar que
-- el interesado consintio):
--  * consent_versions: texto integral de cada version publicada del documento
--    y su huella SHA-256 (copia congelada dentro de la base de datos).
--  * consent_records: una fila por aceptacion, ligada al paciente (no solo a
--    la cita), con la version aceptada, el texto de la casilla y una copia del
--    nombre y el correo del momento. Se rellena sola con un trigger sobre
--    bookings, asi que cubre el widget y el panel. Solo lectura para el
--    personal: nadie puede modificar ni borrar un registro desde la app.
--  * businesses.consent_version: version vigente que se asigna a las nuevas
--    aceptaciones.
-- Texto de la version 1 (Centro de Psicologia Ana Sanchez, 13/12/2026).
-- =====================================================================

alter table public.businesses add column if not exists consent_version text;

create table public.consent_versions (
  business_id   uuid not null references public.businesses(id) on delete cascade,
  version       text not null,
  published_on  date not null,
  url           text,
  document_text text not null,
  sha256        text not null,
  primary key (business_id, version)
);

create table public.consent_records (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses(id) on delete cascade,
  customer_id    uuid references public.customers(id) on delete set null,
  booking_id     uuid references public.bookings(id) on delete set null,
  kind           text not null check (kind in ('informado', 'resena')),
  version        text,
  text_accepted  text not null,
  source         text not null check (source in ('widget', 'panel')),
  accepted_at    timestamptz not null,
  customer_name  text,
  customer_email text,
  created_at     timestamptz not null default now(),
  foreign key (business_id, version) references public.consent_versions(business_id, version)
);
create unique index consent_records_booking_kind_uidx on public.consent_records (booking_id, kind) where booking_id is not null;
create index consent_records_customer_idx on public.consent_records (customer_id);
create index consent_records_business_idx on public.consent_records (business_id, accepted_at desc);

alter table public.consent_versions enable row level security;
alter table public.consent_records  enable row level security;
create policy consent_versions_select on public.consent_versions for select using (public.is_business_member(business_id));
create policy consent_records_select  on public.consent_records  for select using (public.is_business_member(business_id));
revoke insert, update, delete on public.consent_versions from authenticated, anon;
revoke insert, update, delete on public.consent_records  from authenticated, anon;
revoke all on public.consent_versions from anon;
revoke all on public.consent_records  from anon;

-- Trigger: cada vez que una reserva recibe una aceptacion, se anota en consent_records.
create or replace function public.record_consent_from_booking()
returns trigger language plpgsql security definer set search_path = public as $$
declare v text;
begin
  select consent_version into v from public.businesses where id = new.business_id;
  if new.consent_accepted_at is not null
     and (tg_op = 'INSERT' or old.consent_accepted_at is distinct from new.consent_accepted_at) then
    insert into public.consent_records (business_id, customer_id, booking_id, kind, version, text_accepted, source,
                                        accepted_at, customer_name, customer_email)
    values (new.business_id, new.customer_id, new.id, 'informado', v, coalesce(new.consent_text, ''),
            coalesce(new.consent_source, 'widget'), new.consent_accepted_at,
            nullif(trim(coalesce(new.customer_name, '') || ' ' || coalesce(new.customer_last_name, '')), ''),
            new.customer_email)
    on conflict (booking_id, kind) where booking_id is not null do nothing;
  end if;
  if new.review_consent_at is not null
     and (tg_op = 'INSERT' or old.review_consent_at is distinct from new.review_consent_at) then
    insert into public.consent_records (business_id, customer_id, booking_id, kind, version, text_accepted, source,
                                        accepted_at, customer_name, customer_email)
    values (new.business_id, new.customer_id, new.id, 'resena', v, coalesce(new.review_consent_text, ''),
            coalesce(new.review_consent_source, 'widget'), new.review_consent_at,
            nullif(trim(coalesce(new.customer_name, '') || ' ' || coalesce(new.customer_last_name, '')), ''),
            new.customer_email)
    on conflict (booking_id, kind) where booking_id is not null do nothing;
  end if;
  return new;
end $$;
revoke execute on function public.record_consent_from_booking() from public, anon, authenticated;

create trigger trg_record_consent_from_booking
  after insert or update of consent_accepted_at, review_consent_at on public.bookings
  for each row execute function public.record_consent_from_booking();

-- Version 1 del consentimiento del Centro de Psicologia Ana Sanchez.
insert into public.consent_versions (business_id, version, published_on, url, document_text, sha256)
select b.id, '1', date '2026-12-13', 'https://centrodepsicologiaanasanchez.es/consentimiento/', t.doc,
       encode(sha256(convert_to(t.doc, 'UTF8')), 'hex')
from public.businesses b,
     (select $doc$CONSENTIMIENTO INFORMADO PARA LA RESERVA ONLINE

Centro de Psicología Ana Sánchez — versión 1 · 13 de diciembre de 2026
Este documento sustituye al que se firmaba en papel en la primera sesión. Se acepta marcando la casilla al reservar la cita online. Léelo con calma: puedes hacer cualquier pregunta al centro antes o durante la primera sesión.

Datos del centro y de las profesionales
- Centro: Centro de Psicología Ana Sánchez. Responsable del tratamiento de los datos: Ana Mª Sánchez López, NIF 74513645Q, domicilio C/ Albacete 10, 02640 Almansa (Albacete).
- Correo de contacto: anasanchezpsicologa@gmail.com.
- Teléfono del centro: 666753885.
- Profesionales del centro (psicólogas colegiadas): Ana Mª Sánchez López (nº CM01841), Carmen María García Ibáñez (nº MU05790) y Soledad Esposito (nº M-03727).

1. Descripción del servicio
El centro presta servicios de psicoterapia individual, de pareja y familiar. Cada paciente tiene una psicóloga responsable.
- Duración aproximada de las sesiones: 60 minutos, y 90 minutos en la terapia de pareja y familiar.
- Honorarios por sesión: 60 € la terapia individual y 70 € la terapia de pareja y familiar. Forma de pago acordada: tarjeta o efectivo.
- Política de cancelación: cancelación gratuita avisando con 24-48 horas; cobro del 50% si se cancela con menos de 24 horas; cobro del 100% si no se avisa y se pierde la sesión reservada.

2. Metodología y enfoque terapéutico
El trabajo se desarrollará desde un enfoque cognitivo-conductual, sistémico e integrativo. El proceso terapéutico implica la participación activa del paciente, tanto dentro como fuera de las sesiones. No es posible garantizar resultados concretos, ya que el progreso depende de múltiples factores individuales y del propio proceso.

3. Confidencialidad
Toda la información compartida durante las sesiones es estrictamente confidencial y no será revelada a terceros sin el consentimiento expreso del paciente, salvo en los siguientes supuestos:
- Cuando exista riesgo serio e inminente para la vida del propio paciente o de terceras personas.
- Cuando así lo requiera una resolución judicial.
- En el marco de supervisión clínica con otro profesional, en cuyo caso se garantizará la anonimización de los datos siempre que sea posible.
El/la paciente será informado/a de cualquier ruptura de confidencialidad siempre que las circunstancias lo permitan.
Quién puede ver tu historial dentro del centro:
- Solo tu psicóloga responsable ve tus notas clínicas. Las demás profesionales del centro no tienen acceso a ellas.
- Si tu psicóloga se ausenta (baja, vacaciones, imprevisto), otra profesional del centro puede atenderte y consultar tu historial únicamente durante ese periodo, y el acceso queda registrado.
- La responsable del centro puede acceder excepcionalmente a un historial solo para atender un derecho del paciente, un requerimiento judicial o una inspección, con motivo escrito y con registro del acceso.
Si las sesiones se realizan online, se hacen a través de Google Meet. Se recomienda al paciente conectarse desde un espacio privado, con auriculares si es necesario, para garantizar la confidencialidad por su parte.

4. Protección de datos (RGPD)
En cumplimiento del Reglamento (UE) 2016/679 (RGPD) y la Ley Orgánica 3/2018 (LOPDGDD), se informa al paciente de lo siguiente:
- Responsable del tratamiento: Ana Mª Sánchez López (datos arriba).
- Delegado de protección de datos: Integrario SL (CIF B36999050), teléfono 986413969.
- Datos que tratamos: identificación y contacto (nombre, teléfono, correo), datos de las citas, y los datos de salud que surjan de la asistencia (notas de sesión, informes). Más adelante, en la ficha, se pueden completar DNI y fecha de nacimiento.
- Finalidad: gestionar la reserva y la agenda, prestar la asistencia psicológica, llevar la historia clínica y facturar.
- Datos de salud: son datos especialmente protegidos. Al aceptar este documento autorizas al centro a recoger y tratar tus datos de salud, incluidos los de tu historia clínica, para prestarte la asistencia. Es voluntario.
- Legitimación: tu consentimiento (art. 6.1.a y 9.2.a RGPD) y la ejecución del servicio contratado; para la asistencia sanitaria y la historia clínica, el art. 9.2.h RGPD y la Ley 41/2002; para la facturación, la obligación legal.
- Conservación: el tiempo necesario para la prestación del servicio y el cumplimiento de las obligaciones legales (mínimo 5 años desde el alta, Ley 41/2002).
- Destinatarios: no se ceden datos a terceros salvo obligación legal. Utilizamos proveedores que tratan datos por encargo del centro y con contrato: la plataforma de reservas Turnigo; Supabase (alojamiento de la base de datos, en la Unión Europea); Cloudflare (alojamiento web); Resend (envío de correos); Google (Meet y calendario); y WhatsApp (Meta), para enviarte recordatorios y mensajes sobre tu cita. Algunos pueden tratar datos fuera del Espacio Económico Europeo con las garantías del art. 46 RGPD (cláusulas contractuales tipo o Marco de Privacidad de Datos UE-EE. UU.).
- WhatsApp: el centro puede escribirte por WhatsApp (a través de Meta) para recordatorios y para organizar tus citas. Evita contarnos por ahí datos clínicos sensibles; para eso están las sesiones.
El/la paciente tiene derecho a acceder, rectificar, suprimir, limitar u oponerse al tratamiento de sus datos, así como a solicitar su portabilidad, escribiendo a anasanchezpsicologa@gmail.com. Puede retirar su consentimiento en cualquier momento, sin que afecte a lo ya realizado. Si lo retiras, suprimiremos tus datos, salvo los que el centro esté obligado a conservar por ley (por ejemplo, la historia clínica durante 5 años desde el alta). Si considera que el tratamiento no se ajusta a la normativa vigente, puede presentar una reclamación ante la Agencia Española de Protección de Datos (www.aepd.es).
Limitación y oposición: puedes pedir que limitemos el tratamiento de tus datos, y en ese caso solo los conservaremos para ejercer o defender reclamaciones. También puedes oponerte al tratamiento por motivos relacionados con tu situación particular; dejaremos de tratar tus datos salvo motivos legítimos imperiosos o para ejercer o defender reclamaciones.

5. Participación voluntaria
La participación en el proceso psicológico es completamente voluntaria. El/la paciente puede interrumpir el proceso en cualquier momento sin que ello conlleve ninguna consecuencia negativa, más allá de las condiciones de cancelación indicadas en el punto 1. Se recomienda comunicar al profesional la decisión de interrumpir el proceso con la antelación suficiente para poder hacer un cierre adecuado.

6. Menores de edad
Si la cita es para una persona menor de 16 años, la reserva debe hacerla su padre, madre o representante legal, que acepta este documento en su nombre; el centro le pedirá su nombre y DNI en la primera sesión. A partir de los 16 años acepta el propio paciente.

7. Declaración de consentimiento
Al marcar la casilla de la reserva online declaro que:
- He leído y comprendido la información de este documento.
- Puedo hacer preguntas al centro antes de la primera sesión y durante ella, y la psicóloga responsable repasará esta información conmigo al empezar.
- Acepto las condiciones del servicio descritas y presto mi consentimiento para el tratamiento de mis datos personales con las finalidades indicadas.
- Consiento el inicio del proceso psicológico de forma libre y voluntaria.
- Soy la persona que recibirá la atención o su representante legal.
La conformidad del punto 8 es independiente y opcional: se marca en una casilla aparte y no es necesaria para reservar.
El centro guardará la fecha y la hora de la aceptación y la versión de este documento como prueba del consentimiento.

8. Petición de opinión (opcional)
Si quieres, después de tu cita podemos enviarte un correo electrónico para pedirte tu opinión sobre el centro, con un enlace para valorarnos en Google. Es totalmente voluntario: se acepta marcando una casilla aparte en la reserva, que aparece sin marcar. No marcarla no afecta en nada a tu atención ni a tu reserva. Puedes retirar esta conformidad en cualquier momento escribiendo a anasanchezpsicologa@gmail.com, y dejaremos de enviártelo. El correo no mencionará el motivo de tu consulta, y tu valoración en Google será pública bajo tu nombre de usuario: ten esto en cuenta antes de escribir en ella.
Casilla de la reserva: «Acepto recibir por correo electrónico una petición de opinión sobre el centro tras mi cita.»
Base jurídica: tu consentimiento (art. 6.1.a RGPD y art. 21 de la Ley 34/2002, LSSI). Solo se envía a quien haya marcado esta casilla.$doc$::text as doc) t
where b.slug = 'centrodepsicologia-anasanchez';

update public.businesses set consent_version = '1' where slug = 'centrodepsicologia-anasanchez';

-- Aceptaciones ya existentes (todas posteriores al 13/12/2026, version 1).
insert into public.consent_records (business_id, customer_id, booking_id, kind, version, text_accepted, source,
                                    accepted_at, customer_name, customer_email)
select k.business_id, k.customer_id, k.id, 'informado', '1', coalesce(k.consent_text, ''),
       coalesce(k.consent_source, 'widget'), k.consent_accepted_at,
       nullif(trim(coalesce(k.customer_name, '') || ' ' || coalesce(k.customer_last_name, '')), ''), k.customer_email
from public.bookings k
join public.businesses b on b.id = k.business_id and b.slug = 'centrodepsicologia-anasanchez'
where k.consent_accepted_at is not null;

insert into public.consent_records (business_id, customer_id, booking_id, kind, version, text_accepted, source,
                                    accepted_at, customer_name, customer_email)
select k.business_id, k.customer_id, k.id, 'resena', '1', coalesce(k.review_consent_text, ''),
       coalesce(k.review_consent_source, 'widget'), k.review_consent_at,
       nullif(trim(coalesce(k.customer_name, '') || ' ' || coalesce(k.customer_last_name, '')), ''), k.customer_email
from public.bookings k
join public.businesses b on b.id = k.business_id and b.slug = 'centrodepsicologia-anasanchez'
where k.review_consent_at is not null;
