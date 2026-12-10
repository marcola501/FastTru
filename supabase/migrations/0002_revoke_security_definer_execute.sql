-- ============================================================================
-- BarberQueue — Hardening: revoga EXECUTE público de funções SECURITY DEFINER
-- Corrige Security Advisors 0028 / 0029 (funções expostas via /rest/v1/rpc).
-- ============================================================================

-- Função de trigger (AFTER INSERT em barbershops). Não deve ser chamável via RPC.
-- O privilégio EXECUTE só é verificado ao criar o trigger, então o trigger continua funcionando.
revoke execute on function public.seed_default_barbershop_catalog() from public, anon, authenticated;

-- Função de event trigger da plataforma (ensure_rls). Não deve ser chamável via RPC.
do $$
begin
  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'rls_auto_enable'
      and p.pronargs = 0
  ) then
    execute 'revoke execute on function public.rls_auto_enable() from public, anon, authenticated';
  end if;
end;
$$;
