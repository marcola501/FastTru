-- ============================================================================
-- BarberQueue — Etapa 2: Schema Postgres, RLS, Triggers, Realtime e Storage
-- Requisitos cobertos: RF09, RF10, RF11, RF12, RF13, RNF07
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Função auxiliar de verificação de assinatura ativa (RF13 / RNF07)
-- ----------------------------------------------------------------------------
create or replace function public.is_subscription_active(
  p_status text,
  p_period_end timestamptz
)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(p_status, 'inactive') in ('active', 'trialing')
     and (p_period_end is null or p_period_end > now());
$$;

-- ----------------------------------------------------------------------------
-- 2. Tabelas Relacionais (RF10)
-- ----------------------------------------------------------------------------

-- 2.1 barbershops
create table if not exists public.barbershops (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null unique references auth.users(id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  slogan text not null default '',
  address text not null default '',
  phone text not null default '',
  hours text not null default 'Ter a Sáb · 09h às 20h',
  barbers_count integer not null default 2 check (barbers_count between 1 and 20),
  is_open boolean not null default true,
  theme_id text not null default 'amber' check (theme_id in ('amber', 'copper', 'emerald', 'crimson', 'steel', 'champagne')),
  show_products_tab boolean not null default true,
  logo_url text,
  stripe_customer_id text unique,
  subscription_status text not null default 'inactive' check (
    subscription_status in (
      'inactive',
      'trialing',
      'active',
      'past_due',
      'canceled',
      'unpaid',
      'incomplete',
      'incomplete_expired'
    )
  ),
  subscription_plan text check (subscription_plan is null or subscription_plan in ('monthly', 'yearly')),
  current_period_end timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_barbershops_slug on public.barbershops(slug);
create index if not exists idx_barbershops_owner_id on public.barbershops(owner_id);
create index if not exists idx_barbershops_stripe_customer_id on public.barbershops(stripe_customer_id);

-- 2.2 services
create table if not exists public.services (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid not null references public.barbershops(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  category text not null check (category in ('Cabelo', 'Barba', 'Combo', 'Acabamento')),
  price numeric(10, 2) not null default 0 check (price >= 0),
  duration_min integer not null default 30 check (duration_min between 1 and 480),
  description text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_services_barbershop_id on public.services(barbershop_id);

-- 2.3 products
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid not null references public.barbershops(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  category text not null check (category in ('Finalizadores', 'Barba', 'Cabelo', 'Acessórios')),
  price numeric(10, 2) not null default 0 check (price >= 0),
  stock text not null default 'in_stock' check (stock in ('in_stock', 'low_stock', 'out_of_stock')),
  description text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_products_barbershop_id on public.products(barbershop_id);

-- 2.4 queue_entries
create table if not exists public.queue_entries (
  id uuid primary key default gen_random_uuid(),
  barbershop_id uuid not null references public.barbershops(id) on delete cascade,
  client_name text not null check (char_length(btrim(client_name)) between 1 and 80),
  service_id uuid references public.services(id) on delete set null,
  note text not null default '' check (char_length(note) <= 200),
  status text not null default 'waiting' check (status in ('waiting', 'in_service', 'completed', 'removed')),
  joined_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz
);

create index if not exists idx_queue_entries_shop_status_joined
  on public.queue_entries(barbershop_id, status, joined_at);

-- ----------------------------------------------------------------------------
-- 3. Triggers de Segurança de Cobrança e Catálogo Inicial (RNF07)
-- ----------------------------------------------------------------------------

-- 3.1 Bloqueia alteração de colunas sensíveis de cobrança pelo cliente/dono;
--     somente SUPABASE_SERVICE_ROLE_KEY (ou superuser de migração) pode alterá-las.
create or replace function public.enforce_barbershop_billing_integrity()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_jwt_role text := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    ''
  );
  v_is_privileged boolean := (
    v_jwt_role = 'service_role'
    or current_user in ('postgres', 'supabase_admin', 'service_role')
  );
begin
  if not v_is_privileged then
    if tg_op = 'INSERT' then
      if new.stripe_customer_id is not null
         or coalesce(new.subscription_status, 'inactive') <> 'inactive'
         or new.subscription_plan is not null
         or new.current_period_end is not null then
        raise exception 'Colunas de assinatura/cobrança só podem ser definidas pelo servidor (service_role).';
      end if;
    elsif tg_op = 'UPDATE' then
      if new.owner_id is distinct from old.owner_id then
        raise exception 'Não é permitido transferir owner_id pelo cliente.';
      end if;

      if new.stripe_customer_id is distinct from old.stripe_customer_id
         or new.subscription_status is distinct from old.subscription_status
         or new.subscription_plan is distinct from old.subscription_plan
         or new.current_period_end is distinct from old.current_period_end then
        raise exception 'Colunas de assinatura/cobrança só podem ser atualizadas via Webhook autenticado (service_role).';
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_enforce_barbershop_billing_integrity on public.barbershops;
create trigger trg_enforce_barbershop_billing_integrity
  before insert or update on public.barbershops
  for each row
  execute function public.enforce_barbershop_billing_integrity();

-- 3.2 Semeia cortes e produtos padrão ao cadastrar nova barbearia
create or replace function public.seed_default_barbershop_catalog()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.services (barbershop_id, name, category, price, duration_min, description)
  values
    (new.id, 'Corte Clássico / Degradê', 'Cabelo', 55.00, 35, 'Corte na tesoura ou máquina com acabamento na navalha.'),
    (new.id, 'Barba Completa na Toalha Quente', 'Barba', 45.00, 25, 'Modelagem com vapor de toalha quente, navalha e balm.'),
    (new.id, 'Combo Corte + Barba', 'Combo', 90.00, 55, 'Pacote completo de corte personalizado e barba alinhada.'),
    (new.id, 'Pezinho & Sobrancelha', 'Acabamento', 25.00, 15, 'Contorno limpo na navalha e alinhamento de sobrancelha.');

  insert into public.products (barbershop_id, name, category, price, stock, description)
  values
    (new.id, 'Pomada Matte Efeito Seco 85g', 'Finalizadores', 58.00, 'in_stock', 'Fixação alta sem brilho para textura natural o dia todo.'),
    (new.id, 'Óleo para Barba Cedro & Bergamota 30ml', 'Barba', 49.00, 'in_stock', 'Hidrata os fios e acalma a pele com aroma amadeirado leve.');

  return new;
end;
$$;

drop trigger if exists trg_seed_default_barbershop_catalog on public.barbershops;
create trigger trg_seed_default_barbershop_catalog
  after insert on public.barbershops
  for each row
  execute function public.seed_default_barbershop_catalog();

-- ----------------------------------------------------------------------------
-- 4. Row Level Security (RLS) Obrigatório em 100% das Tabelas (RNF07)
-- ----------------------------------------------------------------------------

alter table public.barbershops enable row level security;
alter table public.services enable row level security;
alter table public.products enable row level security;
alter table public.queue_entries enable row level security;

-- 4.1 Policies: barbershops
drop policy if exists "barbershops_select_public" on public.barbershops;
create policy "barbershops_select_public"
  on public.barbershops
  for select
  to anon, authenticated
  using (true);

drop policy if exists "barbershops_insert_owner" on public.barbershops;
create policy "barbershops_insert_owner"
  on public.barbershops
  for insert
  to authenticated
  with check ((select auth.uid()) = owner_id);

drop policy if exists "barbershops_update_owner" on public.barbershops;
create policy "barbershops_update_owner"
  on public.barbershops
  for update
  to authenticated
  using (
    (select auth.uid()) = owner_id
    and public.is_subscription_active(subscription_status, current_period_end)
  )
  with check (
    (select auth.uid()) = owner_id
    and public.is_subscription_active(subscription_status, current_period_end)
  );

drop policy if exists "barbershops_delete_owner" on public.barbershops;
create policy "barbershops_delete_owner"
  on public.barbershops
  for delete
  to authenticated
  using ((select auth.uid()) = owner_id);

-- 4.2 Policies: services
drop policy if exists "services_select_public" on public.services;
create policy "services_select_public"
  on public.services
  for select
  to anon, authenticated
  using (true);

drop policy if exists "services_insert_owner" on public.services;
create policy "services_insert_owner"
  on public.services
  for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = services.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "services_update_owner" on public.services;
create policy "services_update_owner"
  on public.services
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = services.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  )
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = services.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "services_delete_owner" on public.services;
create policy "services_delete_owner"
  on public.services
  for delete
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = services.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

-- 4.3 Policies: products
drop policy if exists "products_select_public" on public.products;
create policy "products_select_public"
  on public.products
  for select
  to anon, authenticated
  using (true);

drop policy if exists "products_insert_owner" on public.products;
create policy "products_insert_owner"
  on public.products
  for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = products.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "products_update_owner" on public.products;
create policy "products_update_owner"
  on public.products
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = products.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  )
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = products.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "products_delete_owner" on public.products;
create policy "products_delete_owner"
  on public.products
  for delete
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = products.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

-- 4.4 Policies: queue_entries
-- Público lê apenas fila ativa ('waiting' / 'in_service'); dono lê todos os registros da própria barbearia (estatísticas do dia)
drop policy if exists "queue_entries_select_public_active" on public.queue_entries;
create policy "queue_entries_select_public_active"
  on public.queue_entries
  for select
  to anon, authenticated
  using (status in ('waiting', 'in_service'));

drop policy if exists "queue_entries_select_owner_history" on public.queue_entries;
create policy "queue_entries_select_owner_history"
  on public.queue_entries
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
    )
  );

-- INSERT público permitido apenas com status = 'waiting', sem horários de início/conclusão,
-- serviço pertencente à mesma barbearia, is_open = true e assinatura ativa.
drop policy if exists "queue_entries_insert_public_when_open" on public.queue_entries;
create policy "queue_entries_insert_public_when_open"
  on public.queue_entries
  for insert
  to anon, authenticated
  with check (
    status = 'waiting'
    and started_at is null
    and completed_at is null
    and service_id is not null
    and exists (
      select 1
      from public.barbershops b
      join public.services s
        on s.id = queue_entries.service_id
       and s.barbershop_id = b.id
      where b.id = queue_entries.barbershop_id
        and b.is_open = true
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

-- UPDATE e DELETE restritos exclusivamente ao dono autenticado com assinatura ativa
drop policy if exists "queue_entries_update_owner" on public.queue_entries;
create policy "queue_entries_update_owner"
  on public.queue_entries
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  )
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "queue_entries_delete_owner" on public.queue_entries;
create policy "queue_entries_delete_owner"
  on public.queue_entries
  for delete
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

-- ----------------------------------------------------------------------------
-- 5. Supabase Realtime (RF11)
-- ----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'barbershops'
  ) then
    alter publication supabase_realtime add table public.barbershops;
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'queue_entries'
  ) then
    alter publication supabase_realtime add table public.queue_entries;
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. Supabase Storage: bucket público `shop-logos` (RF12 / RNF07)
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'shop-logos',
  'shop-logos',
  true,
  524288,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "shop_logos_select_public" on storage.objects;
create policy "shop_logos_select_public"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'shop-logos');

drop policy if exists "shop_logos_insert_owner" on storage.objects;
create policy "shop_logos_insert_owner"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'shop-logos'
    and exists (
      select 1
      from public.barbershops b
      where b.id::text = (storage.foldername(name))[1]
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "shop_logos_update_owner" on storage.objects;
create policy "shop_logos_update_owner"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'shop-logos'
    and exists (
      select 1
      from public.barbershops b
      where b.id::text = (storage.foldername(name))[1]
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  )
  with check (
    bucket_id = 'shop-logos'
    and exists (
      select 1
      from public.barbershops b
      where b.id::text = (storage.foldername(name))[1]
        and b.owner_id = (select auth.uid())
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

drop policy if exists "shop_logos_delete_owner" on storage.objects;
create policy "shop_logos_delete_owner"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'shop-logos'
    and exists (
      select 1
      from public.barbershops b
      where b.id::text = (storage.foldername(name))[1]
        and b.owner_id = (select auth.uid())
    )
  );
