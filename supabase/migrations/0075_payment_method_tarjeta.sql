-- =====================================================================
-- 0075_payment_method_tarjeta.sql
-- Anade "tarjeta" a los metodos de pago de las sesiones cobradas
-- (bookings.payment_method). Solo amplia el check: los valores existentes
-- (bizum, efectivo) no cambian.
-- =====================================================================

alter table public.bookings drop constraint bookings_payment_method_check;
alter table public.bookings add constraint bookings_payment_method_check
  check (payment_method is null or (payment_method in ('bizum', 'efectivo', 'tarjeta') and paid_at is not null));
