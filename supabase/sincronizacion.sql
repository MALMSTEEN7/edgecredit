-- EdgeCredit · Envíos marcados (sincronización con señal mala)
--
-- Problema: con señal mala el servidor puede guardar un cambio y la respuesta no llegar al
-- celular. El celular cree que falló y, al combinarse con la versión del servidor, podía contar
-- su propio cambio dos veces (p. ej. un préstamo sumado dos veces en «Préstamos»).
--
-- Solución: cada envío lleva una marca (write_token) y el servidor guarda las 6 últimas en
-- write_tokens. Si el celular ve su marca en una fila del servidor, sabe que su envío sí quedó.
-- Es compatible con versiones anteriores de la app (que no envían marca).
-- Se puede ejecutar varias veces sin problema.

alter table public.clients     add column if not exists write_token text, add column if not exists write_tokens text[] not null default '{}';
alter table public.routes      add column if not exists write_token text, add column if not exists write_tokens text[] not null default '{}';
alter table public.route_state add column if not exists write_token text, add column if not exists write_tokens text[] not null default '{}';

create or replace function public.track_write_token() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.write_token is not null and new.write_token is distinct from old.write_token then
      new.write_tokens := (array[left(new.write_token, 40)] || coalesce(old.write_tokens, '{}'))[1:6];
    else
      new.write_tokens := coalesce(old.write_tokens, '{}');
    end if;
  else
    new.write_tokens := case when new.write_token is null then '{}'::text[] else array[left(new.write_token, 40)] end;
  end if;
  return new;
end $$;

drop trigger if exists clients_write_token on public.clients;
create trigger clients_write_token before insert or update on public.clients for each row execute function public.track_write_token();
drop trigger if exists routes_write_token on public.routes;
create trigger routes_write_token before insert or update on public.routes for each row execute function public.track_write_token();
drop trigger if exists route_state_write_token on public.route_state;
create trigger route_state_write_token before insert or update on public.route_state for each row execute function public.track_write_token();
