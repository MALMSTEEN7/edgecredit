-- EdgeCredit · Fotos y firmas de los clientes aparte de la ficha
--
-- Antes la foto iba dentro de la ficha del cliente (clients.data.photoData, ~27 KB de texto):
-- viajaba con cada abono, se repetía en cada renovación y era casi todo el peso de la descarga.
-- Ahora la ficha guarda solo una referencia corta (clients.data.photo = '<huella>.jpg') y la foto
-- está en esta tabla. El id es la huella (SHA-256) del contenido: la misma foto es una sola fila
-- aunque esté en varias cartulinas, y no se cambia (una foto nueva es otra fila). El celular la
-- baja solo cuando la necesita y la guarda.
--
-- La firma del cliente (al crear la cartulina) va igual: clients.data.signature = '<huella>.png'
-- en lugar de clients.data.signatureData, en esta misma tabla.
--
-- Es una tabla (y no archivos de Storage) para que las fotos sigan entrando en los respaldos de
-- la base de datos y en el respaldo semanal (respaldo.sql).
--
-- Quién ve una foto o firma: el admin todas; el trabajador (con acceso y en horario) las de su
-- ruta, las que usa una cartulina o solicitud que él puede ver (si el admin pasa un cliente a otra ruta,
-- su foto se ve en la ruta nueva) y las que él mismo subió.
-- Se puede ejecutar varias veces sin problema.

create table if not exists public.client_photos (
  id text primary key check (id ~ '^[0-9a-f]{32}\.(jpg|png|webp)$'),
  route_id text,
  data text not null check (data like 'data:image/%' and length(data) <= 1500000),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

alter table public.client_photos enable row level security;

-- Buscar qué cartulinas usan una foto o firma (permiso de lectura) sin recorrer todos los clientes.
create index if not exists clients_photo_idx on public.clients ((data->>'photo'));
create index if not exists clients_signature_idx on public.clients ((data->>'signature'));

drop policy if exists client_photos_select on public.client_photos;
create policy client_photos_select on public.client_photos
  for select to authenticated
  using (
    (select public.is_admin())
    or (
      (select public.worker_can_access())
      and (
        route_id = (select public.my_route())
        or created_by = (select auth.uid())
        -- Estas consultas ya quedan limitadas a la ruta del trabajador (RLS de cada tabla).
        or exists (select 1 from public.clients c where c.data->>'photo' = client_photos.id)
        or exists (select 1 from public.clients c where c.data->>'signature' = client_photos.id)
        or exists (select 1 from public.pending_requests r where r.data->>'photo' = client_photos.id)
      )
    )
  );

drop policy if exists client_photos_insert on public.client_photos;
create policy client_photos_insert on public.client_photos
  for insert to authenticated
  with check (
    created_by = (select auth.uid())
    and (
      (select public.is_admin())
      or (route_id = (select public.my_route()) and (select public.worker_can_access()))
    )
  );

-- Sin políticas de cambio ni de borrado para la app: una foto no se reemplaza (la nueva es otra fila).
revoke update, delete, truncate on public.client_photos from anon, authenticated;
revoke all on public.client_photos from anon;
