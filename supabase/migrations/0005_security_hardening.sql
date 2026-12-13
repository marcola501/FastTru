-- ============================================================================
-- BarberQueue — Migration 0005: Hardening Completo de Segurança (Pentest)
-- Remediações cobertas:
--   V-01: joined_at/id server-side, sanitização Unicode invisível/bidi, teto 60 ativos
--   V-03: Isolamento multi-tenant estrito (revoga SELECT/INSERT anônimo direto),
--         RPCs SECURITY DEFINER por slug e tabela shop_realtime_ticks sem PII
--   V-05: Coluna stripe_subscription_id protegida + tabela stripe_events idempotente
--   V-09: CHECK estrito de logo_url + bloqueio de listagem pública no bucket shop-logos
--   V-10: Revogação de DELETE direto em barbershops, CHECKs de tamanho de texto e
--         máquina de estados server-side em queue_entries (BEFORE UPDATE)
--   B-01: Colunas de snapshot histórico de serviço/preço/duração em queue_entries
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Snapshots históricos em public.queue_entries (B-01)
-- ----------------------------------------------------------------------------
alter table public.queue_entries
  add column if not exists service_name_snapshot text,
  add column if not exists service_price_snapshot numeric(10, 2),
  add column if not exists service_duration_snapshot integer;

update public.queue_entries q
set service_name_snapshot = coalesce(q.service_name_snapshot, s.name, 'Corte'),
    service_price_snapshot = coalesce(q.service_price_snapshot, s.price, 0),
    service_duration_snapshot = coalesce(q.service_duration_snapshot, s.duration_min, 30)
from public.services s
where q.service_id = s.id
  and (
    q.service_name_snapshot is null
    or q.service_price_snapshot is null
    or q.service_duration_snapshot is null
  );

update public.queue_entries
set service_name_snapshot = coalesce(service_name_snapshot, 'Corte'),
    service_price_snapshot = coalesce(service_price_snapshot, 0),
    service_duration_snapshot = coalesce(service_duration_snapshot, 30)
where service_name_snapshot is null
   or service_price_snapshot is null
   or service_duration_snapshot is null;

-- ----------------------------------------------------------------------------
-- 2. Rastreio de assinatura e idempotência de Webhooks Stripe (V-05)
-- ----------------------------------------------------------------------------
alter table public.barbershops
  add column if not exists stripe_subscription_id text unique;

create index if not exists idx_barbershops_stripe_subscription_id
  on public.barbershops(stripe_subscription_id);

create table if not exists public.stripe_events (
  id text primary key,
  event_type text not null,
  processed_at timestamptz not null default now()
);

alter table public.stripe_events enable row level security;
revoke all on table public.stripe_events from anon, authenticated;

-- Atualiza trigger de integridade de cobrança para proteger também stripe_subscription_id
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
         or new.stripe_subscription_id is not null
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
         or new.stripe_subscription_id is distinct from old.stripe_subscription_id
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

revoke execute on function public.enforce_barbershop_billing_integrity() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Limites de texto, validação de logo_url, Storage e bloqueio de DELETE (V-09, V-10)
-- ----------------------------------------------------------------------------
update public.barbershops
set slogan = left(coalesce(slogan, ''), 140),
    address = left(coalesce(address, ''), 160),
    phone = left(coalesce(phone, ''), 40),
    hours = left(coalesce(hours, ''), 80),
    logo_url = case
      when logo_url is null then null
      when logo_url ~ '^https://[a-z0-9-]+\.supabase\.co/storage/v1/object/public/shop-logos/[0-9a-f-]{36}/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$'
        then logo_url
      else null
    end;

update public.services
set description = left(coalesce(description, ''), 240);

update public.products
set description = left(coalesce(description, ''), 240);

alter table public.barbershops
  drop constraint if exists barbershops_slogan_length_check,
  drop constraint if exists barbershops_address_length_check,
  drop constraint if exists barbershops_phone_length_check,
  drop constraint if exists barbershops_hours_length_check,
  drop constraint if exists barbershops_logo_url_safe_check;

alter table public.barbershops
  add constraint barbershops_slogan_length_check check (char_length(slogan) <= 140),
  add constraint barbershops_address_length_check check (char_length(address) <= 160),
  add constraint barbershops_phone_length_check check (char_length(phone) <= 40),
  add constraint barbershops_hours_length_check check (char_length(hours) <= 80),
  add constraint barbershops_logo_url_safe_check check (
    logo_url is null
    or logo_url ~ '^https://[a-z0-9-]+\.supabase\.co/storage/v1/object/public/shop-logos/[0-9a-f-]{36}/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$'
  );

alter table public.services
  drop constraint if exists services_description_length_check;
alter table public.services
  add constraint services_description_length_check check (char_length(description) <= 240);

alter table public.products
  drop constraint if exists products_description_length_check;
alter table public.products
  add constraint products_description_length_check check (char_length(description) <= 240);

-- Impede exclusão direta de barbearia pelo cliente (evita órfãos com assinatura Stripe ativa)
drop policy if exists "barbershops_delete_owner" on public.barbershops;

-- Impede listagem pública de todos os objetos do bucket shop-logos (mantendo URL pública direta intacta)
drop policy if exists "shop_logos_select_public" on storage.objects;

-- ----------------------------------------------------------------------------
-- 4. Hardening da Fila: sanitização Unicode, FIFO imutável, teto 60 e state machine (V-01, V-10, B-01)
-- ----------------------------------------------------------------------------
create or replace function public.sanitize_queue_text(p_raw text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select btrim(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          coalesce(p_raw, ''),
          E'[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF]+',
          '',
          'g'
        ),
        '[[:cntrl:]<>]+',
        ' ',
        'g'
      ),
      '\s+',
      ' ',
      'g'
    )
  );
$$;

create or replace function public.guard_queue_entry_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_clean_name text;
  v_clean_note text;
  v_active_count integer;
  v_recent_burst integer;
  v_service_name text;
  v_service_price numeric(10, 2);
  v_service_duration integer;
begin
  if new.barbershop_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(new.barbershop_id::text, 0));
  end if;

  -- V-01: Valores críticos de ordenação FIFO e estado inicial impostos 100% no servidor
  new.id := gen_random_uuid();
  new.joined_at := now();
  new.status := 'waiting';
  new.started_at := null;
  new.completed_at := null;

  v_clean_name := public.sanitize_queue_text(new.client_name);
  v_clean_note := public.sanitize_queue_text(new.note);

  if char_length(v_clean_name) < 2 or char_length(v_clean_name) > 48 then
    raise exception 'Informe um nome válido entre 2 e 48 caracteres.'
      using errcode = '22023';
  end if;

  if char_length(v_clean_note) > 80 then
    raise exception 'A observação deve ter no máximo 80 caracteres.'
      using errcode = '22023';
  end if;

  new.client_name := v_clean_name;
  new.note := v_clean_note;

  -- Valida serviço pertencente à mesma barbearia e grava snapshot histórico (B-01)
  select s.name, s.price, s.duration_min
    into v_service_name, v_service_price, v_service_duration
  from public.services s
  where s.id = new.service_id
    and s.barbershop_id = new.barbershop_id;

  if not found then
    raise exception 'Serviço inválido para esta barbearia.'
      using errcode = '22023';
  end if;

  new.service_name_snapshot := v_service_name;
  new.service_price_snapshot := v_service_price;
  new.service_duration_snapshot := v_service_duration;

  -- Teto máximo de fila ativa por barbearia (V-01)
  select count(*)
    into v_active_count
  from public.queue_entries q
  where q.barbershop_id = new.barbershop_id
    and q.status in ('waiting', 'in_service');

  if v_active_count >= 60 then
    raise exception 'A fila atingiu o limite máximo de 60 clientes ativos. Aguarde o andamento dos atendimentos.'
      using errcode = 'P0001';
  end if;

  -- Bloqueia duplicidade ativa (mesmo nome já aguardando ou em atendimento)
  if exists (
    select 1
    from public.queue_entries q
    where q.barbershop_id = new.barbershop_id
      and q.status in ('waiting', 'in_service')
      and lower(q.client_name) = lower(v_clean_name)
  ) then
    raise exception 'Já existe um cliente com este nome na fila ativa. Aguarde ou acrescente o sobrenome.'
      using errcode = 'P0001';
  end if;

  -- Cooldown de 60s para reentrada do mesmo nome na mesma barbearia
  if exists (
    select 1
    from public.queue_entries q
    where q.barbershop_id = new.barbershop_id
      and lower(q.client_name) = lower(v_clean_name)
      and q.joined_at > (now() - interval '60 seconds')
  ) then
    raise exception 'Entrada recente já registrada para este nome. Aguarde 1 minuto antes de tentar novamente.'
      using errcode = 'P0001';
  end if;

  -- Rate limit anti-flood: máximo de 5 entradas em janela móvel de 15 segundos por barbearia
  select count(*)
    into v_recent_burst
  from public.queue_entries q
  where q.barbershop_id = new.barbershop_id
    and q.joined_at > (now() - interval '15 seconds');

  if v_recent_burst >= 5 then
    raise exception 'Muitas entradas seguidas na fila. Aguarde alguns segundos e tente novamente.'
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke execute on function public.guard_queue_entry_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_queue_entry_insert on public.queue_entries;
create trigger trg_guard_queue_entry_insert
  before insert on public.queue_entries
  for each row
  execute function public.guard_queue_entry_insert();

create or replace function public.guard_queue_entry_update()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.id is distinct from old.id
     or new.barbershop_id is distinct from old.barbershop_id
     or new.client_name is distinct from old.client_name
     or new.service_id is distinct from old.service_id
     or new.note is distinct from old.note
     or new.joined_at is distinct from old.joined_at
     or new.service_name_snapshot is distinct from old.service_name_snapshot
     or new.service_price_snapshot is distinct from old.service_price_snapshot
     or new.service_duration_snapshot is distinct from old.service_duration_snapshot then
    raise exception 'Campos de identificação, horário de chegada e snapshot da fila são imutáveis.'
      using errcode = 'P0001';
  end if;

  if old.status in ('completed', 'removed') then
    raise exception 'Atendimento já finalizado não pode ser alterado.'
      using errcode = 'P0001';
  end if;

  if old.status = 'waiting' and new.status = 'in_service' then
    new.started_at := now();
    new.completed_at := null;
  elsif old.status = 'waiting' and new.status = 'removed' then
    new.started_at := null;
    new.completed_at := now();
  elsif old.status = 'in_service' and new.status in ('completed', 'removed') then
    new.started_at := coalesce(old.started_at, now());
    new.completed_at := now();
  else
    raise exception 'Transição de status inválida na fila (% -> %).', old.status, new.status
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke execute on function public.guard_queue_entry_update() from public, anon, authenticated;

drop trigger if exists trg_guard_queue_entry_update on public.queue_entries;
create trigger trg_guard_queue_entry_update
  before update on public.queue_entries
  for each row
  execute function public.guard_queue_entry_update();

-- ----------------------------------------------------------------------------
-- 5. Isolamento Multi-Tenant Estrito + Realtime sem PII (V-03)
-- ----------------------------------------------------------------------------

-- 5.1 Restringe SELECT direto nas tabelas apenas ao proprietário autenticado
drop policy if exists "barbershops_select_public" on public.barbershops;
drop policy if exists "barbershops_select_owner" on public.barbershops;
create policy "barbershops_select_owner"
  on public.barbershops
  for select
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "services_select_public" on public.services;
drop policy if exists "services_select_owner" on public.services;
create policy "services_select_owner"
  on public.services
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = services.barbershop_id
        and b.owner_id = (select auth.uid())
    )
  );

drop policy if exists "products_select_public" on public.products;
drop policy if exists "products_select_owner" on public.products;
create policy "products_select_owner"
  on public.products
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.barbershops b
      where b.id = products.barbershop_id
        and b.owner_id = (select auth.uid())
    )
  );

drop policy if exists "queue_entries_select_public_active" on public.queue_entries;
drop policy if exists "queue_entries_select_owner_history" on public.queue_entries;
drop policy if exists "queue_entries_select_authenticated" on public.queue_entries;
drop policy if exists "queue_entries_select_owner" on public.queue_entries;
create policy "queue_entries_select_owner"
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

-- Remove INSERT público direto em queue_entries (entrada pública ocorre exclusivamente via RPC join_public_queue)
drop policy if exists "queue_entries_insert_public_when_open" on public.queue_entries;
drop policy if exists "queue_entries_insert_owner" on public.queue_entries;
create policy "queue_entries_insert_owner"
  on public.queue_entries
  for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.barbershops b
      where b.id = queue_entries.barbershop_id
        and b.owner_id = (select auth.uid())
        and b.is_open = true
        and public.is_subscription_active(b.subscription_status, b.current_period_end)
    )
  );

-- 5.2 Tabela leve de sinalização Realtime sem PII nem dados financeiros
create table if not exists public.shop_realtime_ticks (
  barbershop_id uuid primary key references public.barbershops(id) on delete cascade,
  updated_at timestamptz not null default now(),
  event_source text not null default 'queue' check (
    event_source in ('barbershops', 'services', 'products', 'queue')
  )
);

alter table public.shop_realtime_ticks enable row level security;

drop policy if exists "shop_realtime_ticks_select_public" on public.shop_realtime_ticks;
create policy "shop_realtime_ticks_select_public"
  on public.shop_realtime_ticks
  for select
  to anon, authenticated
  using (true);

revoke insert, update, delete on table public.shop_realtime_ticks from anon, authenticated;

insert into public.shop_realtime_ticks (barbershop_id, updated_at, event_source)
select b.id, now(), 'barbershops'
from public.barbershops b
on conflict (barbershop_id) do nothing;

create or replace function public.touch_shop_realtime_tick()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_shop_id uuid;
  v_source text;
begin
  if tg_table_name = 'barbershops' then
    if tg_op = 'DELETE' then
      return old;
    end if;
    v_shop_id := new.id;
    v_source := 'barbershops';
  else
    v_shop_id := coalesce(new.barbershop_id, old.barbershop_id);
    v_source := case tg_table_name
      when 'services' then 'services'
      when 'products' then 'products'
      else 'queue'
    end;
  end if;

  if v_shop_id is not null and exists (select 1 from public.barbershops where id = v_shop_id) then
    insert into public.shop_realtime_ticks (barbershop_id, updated_at, event_source)
    values (v_shop_id, clock_timestamp(), v_source)
    on conflict (barbershop_id) do update
      set updated_at = excluded.updated_at,
          event_source = excluded.event_source;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke execute on function public.touch_shop_realtime_tick() from public, anon, authenticated;

drop trigger if exists trg_touch_realtime_barbershops on public.barbershops;
create trigger trg_touch_realtime_barbershops
  after insert or update on public.barbershops
  for each row
  execute function public.touch_shop_realtime_tick();

drop trigger if exists trg_touch_realtime_services on public.services;
create trigger trg_touch_realtime_services
  after insert or update or delete on public.services
  for each row
  execute function public.touch_shop_realtime_tick();

drop trigger if exists trg_touch_realtime_products on public.products;
create trigger trg_touch_realtime_products
  after insert or update or delete on public.products
  for each row
  execute function public.touch_shop_realtime_tick();

drop trigger if exists trg_touch_realtime_queue_entries on public.queue_entries;
create trigger trg_touch_realtime_queue_entries
  after insert or update or delete on public.queue_entries
  for each row
  execute function public.touch_shop_realtime_tick();

do $$
begin
  if exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'barbershops'
  ) then
    alter publication supabase_realtime drop table public.barbershops;
  end if;

  if exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'queue_entries'
  ) then
    alter publication supabase_realtime drop table public.queue_entries;
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'shop_realtime_ticks'
  ) then
    alter publication supabase_realtime add table public.shop_realtime_ticks;
  end if;
end;
$$;

-- 5.3 RPCs públicas SECURITY DEFINER filtradas estritamente por slug (V-03)
create or replace function public.get_public_shop_bundle(p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_shop public.barbershops%rowtype;
  v_available boolean;
  v_services jsonb;
  v_products jsonb;
  v_queue jsonb;
begin
  if v_slug = '' or v_slug !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    return null;
  end if;

  select *
    into v_shop
  from public.barbershops b
  where b.slug = v_slug;

  if not found then
    return null;
  end if;

  v_available := public.is_subscription_active(v_shop.subscription_status, v_shop.current_period_end);

  if not v_available then
    return jsonb_build_object(
      'shop',
      jsonb_build_object(
        'id', v_shop.id,
        'slug', v_shop.slug,
        'name', v_shop.name,
        'is_available', false
      ),
      'services', '[]'::jsonb,
      'products', '[]'::jsonb,
      'queue', '[]'::jsonb
    );
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', s.id,
        'barbershop_id', s.barbershop_id,
        'name', s.name,
        'category', s.category,
        'price', s.price,
        'duration_min', s.duration_min,
        'description', s.description
      )
      order by s.created_at asc
    ),
    '[]'::jsonb
  )
    into v_services
  from public.services s
  where s.barbershop_id = v_shop.id;

  if v_shop.show_products_tab then
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'barbershop_id', p.barbershop_id,
          'name', p.name,
          'category', p.category,
          'price', p.price,
          'stock', p.stock,
          'description', p.description
        )
        order by p.created_at asc
      ),
      '[]'::jsonb
    )
      into v_products
    from public.products p
    where p.barbershop_id = v_shop.id;
  else
    v_products := '[]'::jsonb;
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', q.id,
        'barbershop_id', q.barbershop_id,
        'client_name', q.client_name,
        'service_id', q.service_id,
        'status', q.status,
        'joined_at', q.joined_at,
        'started_at', q.started_at,
        'service_name_snapshot', q.service_name_snapshot,
        'service_price_snapshot', q.service_price_snapshot,
        'service_duration_snapshot', q.service_duration_snapshot
      )
      order by q.joined_at asc
    ),
    '[]'::jsonb
  )
    into v_queue
  from public.queue_entries q
  where q.barbershop_id = v_shop.id
    and q.status in ('waiting', 'in_service');

  return jsonb_build_object(
    'shop',
    jsonb_build_object(
      'id', v_shop.id,
      'slug', v_shop.slug,
      'name', v_shop.name,
      'slogan', v_shop.slogan,
      'address', v_shop.address,
      'phone', v_shop.phone,
      'hours', v_shop.hours,
      'barbers_count', v_shop.barbers_count,
      'is_open', v_shop.is_open,
      'theme_id', v_shop.theme_id,
      'show_products_tab', v_shop.show_products_tab,
      'logo_url', v_shop.logo_url,
      'is_available', true
    ),
    'services', v_services,
    'products', v_products,
    'queue', v_queue
  );
end;
$$;

revoke all on function public.get_public_shop_bundle(text) from public;
grant execute on function public.get_public_shop_bundle(text) to anon, authenticated;

create or replace function public.join_public_queue(
  p_slug text default null,
  p_client_name text default '',
  p_service_id uuid default null,
  p_note text default '',
  p_barbershop_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_shop public.barbershops%rowtype;
  v_inserted public.queue_entries%rowtype;
begin
  if v_slug = '' and p_barbershop_id is null then
    raise exception 'Barbearia não informada para entrada na fila.'
      using errcode = '22023';
  end if;

  if v_slug <> '' and p_barbershop_id is not null then
    select *
      into v_shop
    from public.barbershops b
    where b.slug = v_slug
      and b.id = p_barbershop_id;
  elsif v_slug <> '' then
    select *
      into v_shop
    from public.barbershops b
    where b.slug = v_slug;
  else
    select *
      into v_shop
    from public.barbershops b
    where b.id = p_barbershop_id;
  end if;

  if not found then
    raise exception 'Barbearia não encontrada.'
      using errcode = 'P0002';
  end if;

  if not public.is_subscription_active(v_shop.subscription_status, v_shop.current_period_end) then
    raise exception 'Esta barbearia está temporariamente indisponível para entradas online.'
      using errcode = 'P0001';
  end if;

  if not v_shop.is_open then
    raise exception 'A fila desta barbearia está fechada no momento.'
      using errcode = 'P0001';
  end if;

  if p_service_id is null then
    raise exception 'Selecione um corte ou serviço válido.'
      using errcode = '22023';
  end if;

  insert into public.queue_entries (
    barbershop_id,
    client_name,
    service_id,
    note,
    status
  )
  values (
    v_shop.id,
    p_client_name,
    p_service_id,
    coalesce(p_note, ''),
    'waiting'
  )
  returning * into v_inserted;

  return jsonb_build_object(
    'id', v_inserted.id,
    'barbershop_id', v_inserted.barbershop_id,
    'client_name', v_inserted.client_name,
    'service_id', v_inserted.service_id,
    'status', v_inserted.status,
    'joined_at', v_inserted.joined_at,
    'service_name_snapshot', v_inserted.service_name_snapshot,
    'service_price_snapshot', v_inserted.service_price_snapshot,
    'service_duration_snapshot', v_inserted.service_duration_snapshot
  );
end;
$$;

revoke all on function public.join_public_queue(text, text, uuid, text, uuid) from public;
grant execute on function public.join_public_queue(text, text, uuid, text, uuid) to anon, authenticated;
