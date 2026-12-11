-- ============================================================================
-- BarberQueue — Etapa 3 (RF14): Blindagem Anti-Spam na Fila Pública
-- - Sanitização e validação estrita de client_name (2..48) e note (0..80)
-- - Bloqueio de duplicidade ativa / cooldown por nome na mesma barbearia
-- - Rate limit contra rajadas (flood) de inserções seguidas por barbearia
-- ============================================================================

-- 1. Normaliza eventuais registros existentes antes de estreitar constraints
update public.queue_entries
set client_name = left(
      coalesce(
        nullif(btrim(regexp_replace(regexp_replace(client_name, '[[:cntrl:]<>]+', ' ', 'g'), '\s+', ' ', 'g')), ''),
        'Cliente'
      ),
      48
    ),
    note = left(
      btrim(regexp_replace(regexp_replace(coalesce(note, ''), '[[:cntrl:]<>]+', ' ', 'g'), '\s+', ' ', 'g')),
      80
    );

-- 2. Atualiza CHECK constraints de tamanho em public.queue_entries (RF14)
alter table public.queue_entries
  drop constraint if exists queue_entries_client_name_check;

alter table public.queue_entries
  add constraint queue_entries_client_name_check
  check (char_length(btrim(client_name)) between 2 and 48);

alter table public.queue_entries
  drop constraint if exists queue_entries_note_check;

alter table public.queue_entries
  add constraint queue_entries_note_check
  check (char_length(note) <= 80);

-- 3. Índice para janelas de rate-limit por barbearia e ordenação temporal
create index if not exists idx_queue_entries_shop_joined_at
  on public.queue_entries (barbershop_id, joined_at desc);

-- 4. Trigger BEFORE INSERT: sanitização, anti-duplicidade e rate limit (RF14)
create or replace function public.guard_queue_entry_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_clean_name text;
  v_clean_note text;
  v_recent_burst integer;
begin
  -- Serializa inserções concorrentes na mesma barbearia para evitar corrida em rajadas
  if new.barbershop_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(new.barbershop_id::text, 0));
  end if;

  -- Sanitização: remove caracteres de controle e '<'/'>', colapsa espaços e aplica trim
  v_clean_name := btrim(
    regexp_replace(
      regexp_replace(coalesce(new.client_name, ''), '[[:cntrl:]<>]+', ' ', 'g'),
      '\s+',
      ' ',
      'g'
    )
  );

  v_clean_note := btrim(
    regexp_replace(
      regexp_replace(coalesce(new.note, ''), '[[:cntrl:]<>]+', ' ', 'g'),
      '\s+',
      ' ',
      'g'
    )
  );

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
  new.joined_at := coalesce(new.joined_at, now());

  -- Bloqueia duplicidade ativa (mesmo nome já aguardando ou em atendimento na barbearia)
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

-- Impede chamada direta via PostgREST RPC (/rest/v1/rpc/guard_queue_entry_insert)
revoke execute on function public.guard_queue_entry_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_queue_entry_insert on public.queue_entries;
create trigger trg_guard_queue_entry_insert
  before insert on public.queue_entries
  for each row
  execute function public.guard_queue_entry_insert();
