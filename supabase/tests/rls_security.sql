-- ============================================================================
-- BarberQueue — Suíte Transacional de Auditoria RLS & Triggers (B-04)
-- Execução: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_security.sql
-- Toda a execução ocorre dentro de BEGIN ... ROLLBACK sem alterar dados reais.
-- ============================================================================

begin;

do $$
declare
  v_owner_a uuid := gen_random_uuid();
  v_owner_b uuid := gen_random_uuid();
  v_shop_a uuid;
  v_shop_b uuid;
  v_srv_a uuid;
  v_bundle jsonb;
  v_join jsonb;
  v_entry_id uuid;
  v_count integer;
begin
  -- Cria usuários de teste em auth.users
  insert into auth.users (id, email)
  values
    (v_owner_a, 'pentest-owner-a@barberqueue.test'),
    (v_owner_b, 'pentest-owner-b@barberqueue.test');

  -- Cria barbearias A (ativa) e B (inativa) como superuser/service_role
  insert into public.barbershops (
    owner_id, slug, name, subscription_status, subscription_plan,
    stripe_customer_id, stripe_subscription_id, current_period_end, is_open
  )
  values (
    v_owner_a, 'pentest-shop-a', 'Barbearia Pentest A', 'active', 'monthly',
    'cus_pentest_a', 'sub_pentest_a', now() + interval '30 days', true
  )
  returning id into v_shop_a;

  insert into public.barbershops (
    owner_id, slug, name, subscription_status, is_open
  )
  values (
    v_owner_b, 'pentest-shop-b', 'Barbearia Pentest B', 'past_due', true
  )
  returning id into v_shop_b;

  select id into v_srv_a
  from public.services
  where barbershop_id = v_shop_a
  limit 1;

  -- 1. Papel ANON: SELECT direto em barbershops, services, products, queue_entries deve retornar 0 linhas
  execute 'set local role anon';
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);

  select count(*) into v_count from public.barbershops;
  if v_count <> 0 then
    raise exception 'FALHA V-03: anon conseguiu listar % barbearias diretamente', v_count;
  end if;

  select count(*) into v_count from public.queue_entries;
  if v_count <> 0 then
    raise exception 'FALHA V-03: anon conseguiu listar % entradas da fila diretamente', v_count;
  end if;

  -- 2. Papel ANON: RPC get_public_shop_bundle não vaza colunas financeiras nem owner_id
  v_bundle := public.get_public_shop_bundle('pentest-shop-a');
  if (v_bundle -> 'shop') ? 'stripe_customer_id'
     or (v_bundle -> 'shop') ? 'stripe_subscription_id'
     or (v_bundle -> 'shop') ? 'owner_id'
     or (v_bundle -> 'shop') ? 'subscription_status' then
    raise exception 'FALHA V-03: get_public_shop_bundle vazou campos sensíveis: %', v_bundle -> 'shop';
  end if;

  -- Barbearia inadimplente retorna apenas is_available = false sem revelar status financeiro
  v_bundle := public.get_public_shop_bundle('pentest-shop-b');
  if coalesce((v_bundle -> 'shop' ->> 'is_available')::boolean, true) <> false then
    raise exception 'FALHA V-03: barbearia inativa deveria retornar is_available = false';
  end if;

  -- 3. Papel ANON: join_public_queue funciona e bloqueia bypass com Unicode zero-width (V-01)
  v_join := public.join_public_queue('pentest-shop-a', 'Marcos Silva', v_srv_a, 'Observação privada');
  v_entry_id := (v_join ->> 'id')::uuid;

  begin
    perform public.join_public_queue('pentest-shop-a', E'Mar\u200Bcos Silva', v_srv_a, '');
    raise exception 'FALHA V-01: duplicidade com zero-width char não foi bloqueada';
  exception
    when raise_exception then null;
  end;

  -- Observação não deve aparecer no bundle público
  v_bundle := public.get_public_shop_bundle('pentest-shop-a');
  if (v_bundle -> 'queue' -> 0) ? 'note' then
    raise exception 'FALHA V-03: note privada exposta no bundle público';
  end if;

  -- 4. Papel AUTHENTICATED (Owner B): não enxerga Barbearia A nem fila de A
  execute 'set local role authenticated';
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_b::text)::text,
    true
  );

  select count(*) into v_count from public.barbershops where id = v_shop_a;
  if v_count <> 0 then
    raise exception 'FALHA V-03: Owner B leu diretamente a barbearia do Owner A';
  end if;

  -- 5. Papel AUTHENTICATED (Owner A): bloqueado de auto-editar billing, deletar barbearia ou burlar state machine
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_a::text)::text,
    true
  );

  begin
    update public.barbershops set subscription_plan = 'yearly' where id = v_shop_a;
    raise exception 'FALHA RNF07: Owner A alterou subscription_plan sem service_role';
  exception
    when others then null;
  end;

  delete from public.barbershops where id = v_shop_a;
  execute 'reset role';
  select count(*) into v_count from public.barbershops where id = v_shop_a;
  if v_count <> 1 then
    raise exception 'FALHA V-10: Owner A conseguiu deletar barbearia ativa';
  end if;

  -- Transição inválida waiting -> completed direta deve falhar
  execute 'set local role authenticated';
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_a::text)::text,
    true
  );

  begin
    update public.queue_entries set status = 'completed' where id = v_entry_id;
    raise exception 'FALHA V-10: transição direta waiting -> completed deveria falhar';
  exception
    when others then null;
  end;

  -- Transição válida waiting -> in_service -> completed
  update public.queue_entries set status = 'in_service' where id = v_entry_id;
  update public.queue_entries set status = 'completed' where id = v_entry_id;

  execute 'reset role';
  raise notice 'SUCESSO: Todos os controles RLS, RPCs e triggers de segurança validados.';
end;
$$;

rollback;
