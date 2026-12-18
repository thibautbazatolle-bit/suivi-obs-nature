# Obs nature

Carnet personnel des espèces animales et végétales observées dans l'année, basé sur le référentiel **TAXREF** du MNHN.
L'application est faite pour le téléphone, s'installe depuis le navigateur et fonctionne hors ligne.

## Organisation

| Dossier | Contenu |
|---|---|
| `docs/` | L'application (HTML/CSS/JS, sans étape de compilation), publiée par GitHub Pages |
| `docs/data/taxref/` | Listes d'espèces par catégorie, générées depuis TAXREF |
| `scripts/build_taxref.py` | Prépare les listes à partir du zip TAXREF |
| `scripts/genres_ligneux.txt` | Genres classés dans « Arbres et arbustes » (modifiable) |
| `supabase/schema.sql` | Tables, règles de sécurité et fonction d'enregistrement |

## Stockage des observations

- Chaque saisie est enregistrée **immédiatement sur le téléphone**, puis envoyée à Supabase dès que le réseau est là.
- La base garde **toutes les observations** (table `observations`) : une par espèce, jour et département (les doublons sont fusionnés).
- La table `especes_annee` (première et dernière observation par espèce et par an) est recalculée automatiquement.
- L'onglet **Bilan** compare les années : carte du nombre d'espèces par département et nombre d'espèces par mois, filtrables par groupe.
- Les lieux saisis sont mémorisés pour l'autocomplétion.

## Mettre à jour TAXREF (une fois par an)

1. Télécharger le zip TAXREF sur le site de l'INPN.
2. `python3 scripts/build_taxref.py chemin/vers/TAXREF_vXX.zip`
3. Dans `docs/sw.js`, incrémenter `VERSION` (pour que les téléphones rechargent les listes), puis commit et push.

## Configurer Supabase

1. Supabase > SQL Editor : exécuter `supabase/schema.sql`, puis `supabase/migration_2_observations.sql`.
2. Supabase > Authentication > URL Configuration : mettre l'adresse GitHub Pages de l'application dans *Site URL*.
3. Supabase > Authentication > Email Templates > *Magic Link* : ajouter `{{ .Token }}` dans le message, pour recevoir un code à 6 chiffres
   (indispensable sur iPhone quand l'app est installée sur l'écran d'accueil).
4. Recopier l'URL du projet et la clé *anon / publishable* dans `docs/config.js`.

## Tester en local

```
cd docs && python3 -m http.server 8000
```

## Carte

`docs/carte-departements.js` contient les contours simplifiés des départements, issus de
[france-geojson](https://github.com/gregoiredavid/france-geojson) (données IGN / Etalab, Licence Ouverte).
