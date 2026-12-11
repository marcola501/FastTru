-- ============================================================================
-- BarberQueue — Etapa 3: Otimização de Performance Advisors (0001 e 0006)
-- - Índice cobrindo FK queue_entries.service_id (ON DELETE SET NULL rápido)
-- - Consolidação das policies SELECT de queue_entries por role (zero WARN 0006)
-- ============================================================================

create index if not exists idx_queue_entries_service_id
  on public.queue_entries (service_id);

drop policy if exists "queue_entries_select_public_active" on public.queue_entries;
drop policy if exists "queue_entries_select_owner_history" on public.queue_entries;
drop policy if exists "queue_entries_select_authenticated" on public.queue_entries;

create policy "queue_entries_select_public_active"
  on public.queue_entries
  for select
  to anon
  using (status in ('waiting', 'in_service'));

create policy "queue_entries_select_authenticated"
  on public.queue_entries
  for select
  to authenticated
  using (
    status in ('waiting', 'in_service')
    or exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
    )
  );
