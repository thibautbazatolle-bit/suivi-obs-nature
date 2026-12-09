#!/usr/bin/env python3
"""
Prépare les listes d'espèces de l'application à partir du fichier TAXREF du MNHN.

Usage :
    python3 scripts/build_taxref.py chemin/vers/TAXREF_vXX.zip   (ou le .txt extrait)

Produit dans docs/data/taxref/ :
    index.json         arborescence des catégories, effectifs, version TAXREF
    <categorie>.json   une liste d'espèces par catégorie "feuille"

Chaque espèce est un tableau compact : [cd_ref, nom_scientifique, nom_vernaculaire, famille]

Filtres appliqués :
    - rang espèce (RANG = ES)
    - nom valide uniquement (CD_NOM == CD_REF)
    - présente en France métropolitaine (colonne FR, voir STATUTS_FR_GARDES)
A relancer à chaque nouvelle version de TAXREF (une fois par an).
"""
import json
import re
import sys
import zipfile
from datetime import date
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "data" / "taxref"
GENRES_LIGNEUX = ROOT / "scripts" / "genres_ligneux.txt"

# Statuts biogéographiques TAXREF conservés pour la France métropolitaine.
# P présent, E endémique, S subendémique, C cryptogène, I introduit, J introduit envahissant,
# M domestique / introduit non établi, B occasionnel, D douteux.
# Exclus : A absent, Q mentionné par erreur, W disparu, X éteint, Y introduit éteint, Z endémique éteint.
STATUTS_FR_GARDES = {"P", "E", "S", "C", "I", "J", "M", "B", "D"}

# Habitat TAXREF : 1 marin, 2 eau douce, 3 terrestre, 4 marin et eau douce, 5 marin et terrestre,
# 6 eau saumâtre, 7 continental (terrestre et/ou eau douce), 8 continental (terrestre et eau douce)
HABITATS_MARINS = {"1", "4", "5", "6"}
HABITATS_CONTINENTAUX = {"2", "3", "4", "5", "7", "8"}

RHOPALOCERES = {"Papilionidae", "Pieridae", "Nymphalidae", "Lycaenidae", "Riodinidae", "Hesperiidae"}
FAMILLES_HERBES = {"Poaceae", "Cyperaceae", "Juncaceae"}

# Arborescence affichée dans l'application. "rule" = nom d'une fonction de classement ci-dessous.
ARBRE = [
    {"id": "animaux", "label": "Animaux", "icon": "🦊", "children": [
        {"id": "oiseaux", "label": "Oiseaux", "icon": "🐦"},
        {"id": "mammiferes", "label": "Mammifères", "icon": "🦔"},
        {"id": "insectes", "label": "Insectes", "icon": "🐞", "children": [
            {"id": "rhopaloceres", "label": "Rhopalocères", "icon": "🦋", "hint": "papillons de jour"},
            {"id": "heteroceres", "label": "Hétérocères", "icon": "🌙", "hint": "papillons de nuit"},
            {"id": "libellules", "label": "Libellules", "icon": "🪰", "hint": "libellules et demoiselles"},
            {"id": "orthopteres", "label": "Orthoptères", "icon": "🦗", "hint": "criquets, sauterelles, grillons"},
            {"id": "autres_insectes", "label": "Autres insectes", "icon": "🐝"},
        ]},
        {"id": "araignees", "label": "Araignées", "icon": "🕷️"},
        {"id": "reptiles", "label": "Reptiles", "icon": "🦎"},
        {"id": "amphibiens", "label": "Amphibiens", "icon": "🐸"},
        {"id": "mollusques", "label": "Mollusques", "icon": "🐌", "children": [
            {"id": "mollusques_continentaux", "label": "Terrestres et eau douce", "icon": "🐌"},
            {"id": "mollusques_marins", "label": "Marins", "icon": "🐚"},
        ]},
        {"id": "autres_animaux", "label": "Autres animaux", "icon": "🦀", "hint": "poissons, crustacés, mille-pattes…"},
    ]},
    {"id": "vegetaux", "label": "Végétaux", "icon": "🌿", "children": [
        {"id": "arbres", "label": "Arbres et arbustes", "icon": "🌳"},
        {"id": "fleurs", "label": "Plantes à fleurs", "icon": "🌼", "hint": "plantes herbacées"},
        {"id": "herbes", "label": "Herbes", "icon": "🌾", "hint": "graminées, joncs, laîches"},
        {"id": "fougeres", "label": "Fougères et prêles", "icon": "🌱"},
        {"id": "mousses", "label": "Mousses", "icon": "🟩", "hint": "mousses et hépatiques"},
    ]},
]


def lire_taxref(chemin: Path) -> pd.DataFrame:
    kwargs = dict(sep="\t", dtype=str, keep_default_na=False, encoding="utf-8")
    if chemin.suffix.lower() == ".zip":
        with zipfile.ZipFile(chemin) as z:
            candidats = [n for n in z.namelist() if re.search(r"TAXREF[^/]*\.txt$", n, re.I)]
            # le fichier principal (pas les fichiers annexes "statuts", "habitats"...)
            candidats.sort(key=lambda n: z.getinfo(n).file_size, reverse=True)
            if not candidats:
                sys.exit(f"Aucun fichier TAXREF*.txt dans {chemin}. Contenu : {z.namelist()}")
            nom = candidats[0]
            print(f"Lecture de {nom} dans le zip…")
            with z.open(nom) as f:
                return pd.read_csv(f, **kwargs), nom
    return pd.read_csv(chemin, **kwargs), chemin.name


def premier(val: str) -> str:
    return val.strip()


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    df, nom_fichier = lire_taxref(Path(sys.argv[1]))
    df.columns = [c.strip().upper() for c in df.columns]
    print(f"{len(df):,} lignes, colonnes : {', '.join(df.columns)}")

    m = re.search(r"v?(\d+(?:\.\d+)?)", nom_fichier, re.I)
    version = m.group(1) if m else "?"

    for col in ["REGNE", "CLASSE", "ORDRE", "FAMILLE", "GROUP2_INPN", "CD_NOM", "CD_REF", "RANG", "LB_NOM", "NOM_VERN", "FR"]:
        if col not in df.columns:
            sys.exit(f"Colonne manquante dans TAXREF : {col}")
    if "HABITAT" not in df.columns:
        df["HABITAT"] = ""

    df = df[(df.RANG == "ES") & (df.CD_NOM == df.CD_REF) & (df.FR.isin(STATUTS_FR_GARDES))].copy()
    print(f"{len(df):,} espèces valides présentes en France métropolitaine")

    genres_ligneux = {
        l.split("#")[0].strip() for l in GENRES_LIGNEUX.read_text(encoding="utf-8").splitlines()
    } - {""}
    df["GENRE"] = df.LB_NOM.str.split(" ").str[0]

    # Pour contrôle : groupes rencontrés
    print("\nGROUP2_INPN par règne :")
    print(df.groupby(["REGNE", "GROUP2_INPN"]).size().to_string())

    a = df.REGNE == "Animalia"
    p = df.REGNE == "Plantae"
    g2 = df.GROUP2_INPN
    insecte = a & ((df.CLASSE == "Insecta") | (g2 == "Insectes"))
    lepido = insecte & (df.ORDRE == "Lepidoptera")
    mollusque = a & ((g2 == "Mollusques") | (df.get("PHYLUM", "") == "Mollusca"))
    marin = df.HABITAT.isin(HABITATS_MARINS)
    continental = df.HABITAT.isin(HABITATS_CONTINENTAUX) | (df.HABITAT == "")

    oiseaux = a & ((df.CLASSE == "Aves") | (g2 == "Oiseaux"))
    mammiferes = a & ((df.CLASSE == "Mammalia") | (g2 == "Mammifères"))
    reptiles = a & (g2 == "Reptiles")
    amphibiens = a & ((df.CLASSE == "Amphibia") | (g2 == "Amphibiens"))
    araignees = a & (df.ORDRE == "Araneae")

    plantes_vasc = p & g2.isin(["Angiospermes", "Gymnospermes"])
    herbes = p & (g2 == "Angiospermes") & df.FAMILLE.isin(FAMILLES_HERBES)
    arbres = p & ((g2 == "Gymnospermes") | ((g2 == "Angiospermes") & df.GENRE.isin(genres_ligneux)))
    fougeres = p & (g2.str.contains("Foug", na=False) | g2.str.contains("Ptéridophyte", na=False) | g2.str.contains("Lycop", na=False))
    mousses = p & (g2.str.contains("Mousse", na=False) | g2.str.contains("Hépatique", na=False)
                   | g2.str.contains("Anthoc", na=False))

    regles = {
        "oiseaux": oiseaux,
        "mammiferes": mammiferes,
        "rhopaloceres": lepido & df.FAMILLE.isin(RHOPALOCERES),
        "heteroceres": lepido & ~df.FAMILLE.isin(RHOPALOCERES),
        "libellules": insecte & (df.ORDRE == "Odonata"),
        "orthopteres": insecte & (df.ORDRE == "Orthoptera"),
        "autres_insectes": insecte & ~df.ORDRE.isin(["Lepidoptera", "Odonata", "Orthoptera"]),
        "araignees": araignees,
        "reptiles": reptiles,
        "amphibiens": amphibiens,
        "mollusques_continentaux": mollusque & continental,
        "mollusques_marins": mollusque & marin,
        "autres_animaux": a & ~(oiseaux | mammiferes | insecte | araignees | reptiles | amphibiens | mollusque),
        "arbres": arbres,
        "herbes": herbes,
        "fleurs": plantes_vasc & ~arbres & ~herbes,
        "fougeres": fougeres,
        "mousses": mousses,
    }

    OUT.mkdir(parents=True, exist_ok=True)
    for f in OUT.glob("*.json"):
        f.unlink()

    effectifs = {}
    for cat, masque in regles.items():
        sous = df[masque].sort_values("LB_NOM")
        especes = [
            [int(r.CD_REF), r.LB_NOM, premier(r.NOM_VERN), r.FAMILLE]
            for r in sous.itertuples(index=False)
        ]
        effectifs[cat] = len(especes)
        (OUT / f"{cat}.json").write_text(
            json.dumps(especes, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )

    def completer(noeuds):
        for n in noeuds:
            if "children" in n:
                completer(n["children"])
                n["n"] = sum(c["n"] for c in n["children"])
            else:
                n["file"] = f"{n['id']}.json"
                n["n"] = effectifs[n["id"]]

    arbre = json.loads(json.dumps(ARBRE))
    completer(arbre)
    index = {"version": version, "source": nom_fichier, "generated": date.today().isoformat(), "tree": arbre}
    (OUT / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")

    print("\nEffectifs par catégorie :")
    for cat, n in effectifs.items():
        print(f"  {cat:26s} {n:6d}")
    total = sum(f.stat().st_size for f in OUT.glob("*.json"))
    print(f"\nFichiers écrits dans {OUT} ({total / 1e6:.1f} Mo)")


if __name__ == "__main__":
    main()
