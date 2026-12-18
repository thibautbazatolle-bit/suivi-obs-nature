-- Migration 2 (déc. 2026) : on garde désormais toutes les observations.
-- Une observation = une espèce, un jour, un département (les doublons sont fusionnés).
-- La table especes_annee (1re / dernière par an) reste tenue à jour pour compatibilité.

create table if not exists public.observations (
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  cd_ref     int  not null,
  date       date not null,
  dept       text not null default '',
  nom_sci    text not null,
  nom_vern   text,
  categorie  text not null,
  lieu       text,
  created_at timestamptz not null default now(),
  primary key (user_id, cd_ref, date, dept)
);
create index if not exists observations_user_date on public.observations (user_id, date);

alter table public.observations enable row level security;
drop policy if exists "mes observations" on public.observations;
create policy "mes observations" on public.observations
  for all using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Reprise de l'existant : 1re et dernière observation de chaque espèce
insert into public.observations (user_id, cd_ref, date, dept, nom_sci, nom_vern, categorie, lieu)
select user_id, cd_ref, premiere_date, coalesce(premiere_dept, ''), nom_sci, nom_vern, categorie, premiere_lieu from public.especes_annee
union
select user_id, cd_ref, derniere_date, coalesce(derniere_dept, ''), nom_sci, nom_vern, categorie, derniere_lieu from public.especes_annee
on conflict do nothing;

-- Recalcule la ligne especes_annee d'une espèce à partir des observations
create or replace function public.recalculer_espece(p_annee int, p_cd_ref int)
returns void language plpgsql security invoker set search_path = '' as $$
declare f public.observations; l public.observations;
begin
  select * into f from public.observations
   where user_id = auth.uid() and cd_ref = p_cd_ref and extract(year from date) = p_annee
   order by date, created_at limit 1;
  if not found then
    delete from public.especes_annee where user_id = auth.uid() and annee = p_annee and cd_ref = p_cd_ref;
    return;
  end if;
  select * into l from public.observations
   where user_id = auth.uid() and cd_ref = p_cd_ref and extract(year from date) = p_annee
   order by date desc, created_at desc limit 1;
  insert into public.especes_annee as e (user_id, annee, cd_ref, nom_sci, nom_vern, categorie,
     premiere_date, premiere_dept, premiere_lieu, derniere_date, derniere_dept, derniere_lieu)
  values (auth.uid(), p_annee, p_cd_ref, f.nom_sci, f.nom_vern, f.categorie,
     f.date, nullif(f.dept, ''), f.lieu, l.date, nullif(l.dept, ''), l.lieu)
  on conflict (user_id, annee, cd_ref) do update set
     premiere_date = excluded.premiere_date, premiere_dept = excluded.premiere_dept, premiere_lieu = excluded.premiere_lieu,
     derniere_date = excluded.derniere_date, derniere_dept = excluded.derniere_dept, derniere_lieu = excluded.derniere_lieu,
     updated_at = now();
end $$;

-- Enregistrer une observation (même signature qu'avant : les anciennes versions de l'app continuent de marcher)
create or replace function public.enregistrer_observation(
  p_cd_ref int, p_nom_sci text, p_nom_vern text, p_categorie text,
  p_date date, p_dept text, p_lieu text
) returns public.especes_annee
language plpgsql security invoker set search_path = '' as $$
declare r public.especes_annee;
begin
  insert into public.observations as o (user_id, cd_ref, date, dept, nom_sci, nom_vern, categorie, lieu)
  values (auth.uid(), p_cd_ref, p_date, coalesce(p_dept, ''), p_nom_sci, p_nom_vern, p_categorie, nullif(p_lieu, ''))
  on conflict (user_id, cd_ref, date, dept) do update set lieu = coalesce(excluded.lieu, o.lieu);

  perform public.recalculer_espece(extract(year from p_date)::int, p_cd_ref);

  if coalesce(p_lieu, '') <> '' then
    insert into public.lieux as l (user_id, dept, lieu)
    values (auth.uid(), coalesce(p_dept, ''), p_lieu)
    on conflict (user_id, dept, lieu) do update set nb = l.nb + 1, dernier = now();
  end if;

  select * into r from public.especes_annee
   where user_id = auth.uid() and annee = extract(year from p_date)::int and cd_ref = p_cd_ref;
  return r;
end $$;

-- Supprimer une observation (p_date renseignée) ou toutes celles d'une espèce pour une année (p_date nulle)
create or replace function public.supprimer_observations(p_annee int, p_cd_ref int, p_date date default null, p_dept text default null)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.observations
   where user_id = auth.uid() and cd_ref = p_cd_ref and extract(year from date) = p_annee
     and (p_date is null or (date = p_date and dept = coalesce(p_dept, '')));
  perform public.recalculer_espece(p_annee, p_cd_ref);
end $$;

revoke execute on function public.recalculer_espece(int, int) from public, anon;
revoke execute on function public.enregistrer_observation(int, text, text, text, date, text, text) from public, anon;
revoke execute on function public.supprimer_observations(int, int, date, text) from public, anon;
grant execute on function public.recalculer_espece(int, int) to authenticated;
grant execute on function public.enregistrer_observation(int, text, text, text, date, text, text) to authenticated;
grant execute on function public.supprimer_observations(int, int, date, text) to authenticated;
