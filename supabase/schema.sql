-- Schéma Supabase de "Suivi obs nature"
-- À coller une fois dans Supabase > SQL Editor > New query, puis "Run".

-- 1. Une ligne par espèce et par année : première et dernière observation
create table if not exists public.especes_annee (
  user_id        uuid not null default auth.uid() references auth.users on delete cascade,
  annee          int  not null,
  cd_ref         int  not null,             -- identifiant TAXREF du nom valide
  nom_sci        text not null,
  nom_vern       text,
  categorie      text not null,             -- ex. "rhopaloceres", "arbres"
  premiere_date  date not null,
  premiere_dept  text,
  premiere_lieu  text,
  derniere_date  date not null,
  derniere_dept  text,
  derniere_lieu  text,
  updated_at     timestamptz not null default now(),
  primary key (user_id, annee, cd_ref)
);

-- 2. Mémoire des lieux saisis (pour l'autocomplétion)
create table if not exists public.lieux (
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  dept       text not null default '',
  lieu       text not null,
  nb         int  not null default 1,
  dernier    timestamptz not null default now(),
  primary key (user_id, dept, lieu)
);

-- 3. Sécurité : chaque compte ne voit et ne modifie que ses propres données
alter table public.especes_annee enable row level security;
alter table public.lieux enable row level security;

drop policy if exists "mes especes" on public.especes_annee;
create policy "mes especes" on public.especes_annee
  for all using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "mes lieux" on public.lieux;
create policy "mes lieux" on public.lieux
  for all using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- 4. Enregistrer une observation : ne garde que la première et la dernière de l'année.
--    Opération commutative : l'ordre d'arrivée des observations (hors ligne) n'a pas d'importance.
create or replace function public.enregistrer_observation(
  p_cd_ref int, p_nom_sci text, p_nom_vern text, p_categorie text,
  p_date date, p_dept text, p_lieu text
) returns public.especes_annee
language plpgsql security invoker set search_path = '' as $$
declare
  r public.especes_annee;
begin
  insert into public.especes_annee as e
    (user_id, annee, cd_ref, nom_sci, nom_vern, categorie,
     premiere_date, premiere_dept, premiere_lieu, derniere_date, derniere_dept, derniere_lieu)
  values
    (auth.uid(), extract(year from p_date)::int, p_cd_ref, p_nom_sci, p_nom_vern, p_categorie,
     p_date, nullif(p_dept, ''), nullif(p_lieu, ''), p_date, nullif(p_dept, ''), nullif(p_lieu, ''))
  on conflict (user_id, annee, cd_ref) do update set
    premiere_date = case when excluded.premiere_date < e.premiere_date then excluded.premiere_date else e.premiere_date end,
    premiere_dept = case when excluded.premiere_date < e.premiere_date then excluded.premiere_dept else e.premiere_dept end,
    premiere_lieu = case when excluded.premiere_date < e.premiere_date then excluded.premiere_lieu else e.premiere_lieu end,
    derniere_date = case when excluded.derniere_date > e.derniere_date then excluded.derniere_date else e.derniere_date end,
    derniere_dept = case when excluded.derniere_date > e.derniere_date then excluded.derniere_dept else e.derniere_dept end,
    derniere_lieu = case when excluded.derniere_date > e.derniere_date then excluded.derniere_lieu else e.derniere_lieu end,
    updated_at = now()
  returning * into r;

  if coalesce(p_lieu, '') <> '' then
    insert into public.lieux as l (user_id, dept, lieu)
    values (auth.uid(), coalesce(p_dept, ''), p_lieu)
    on conflict (user_id, dept, lieu) do update set nb = l.nb + 1, dernier = now();
  end if;

  return r;
end $$;

revoke execute on function public.enregistrer_observation(int, text, text, text, date, text, text) from public, anon;
grant execute on function public.enregistrer_observation(int, text, text, text, date, text, text) to authenticated;
