# Homebridge Intuis Energy

[![CI](https://img.shields.io/github/actions/workflow/status/Mangadonf/homebridge-intuis-energy/ci.yml?branch=main&style=for-the-badge&labelColor=555&logo=githubactions&logoColor=white&label=CI)](https://github.com/Mangadonf/homebridge-intuis-energy/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/Mangadonf/homebridge-intuis-energy/codeql.yml?branch=main&style=for-the-badge&labelColor=555&logo=github&logoColor=white&label=CodeQL)](https://github.com/Mangadonf/homebridge-intuis-energy/actions/workflows/codeql.yml)

Un plugin [Homebridge](https://homebridge.io) qui affiche dans **Apple Maison** la **consommation électrique** des radiateurs et du chauffe-eau **Intuis** (Muller Intuitiv with Netatmo), via **Matter** (iOS 27 ou plus récent).

> **Consommation uniquement, en lecture seule.** Les radiateurs Intuis sont déjà dans Maison grâce à leur intégration HomeKit native. Ce plugin n'y touche pas : il ne crée ni thermostat ni commande, ne publie aucun accessoire HomeKit (HAP), et demande à Intuis un jeton en lecture seule (`read_muller`). Il ajoute seulement des capteurs de consommation.

> **Construit avec l'IA, ouvertement.** Ce plugin a été écrit avec [Claude](https://claude.ai) (Anthropic) : j'ai décrit le besoin, testé et relu le résultat, Claude a écrit l'essentiel du code, des tests et de cette documentation. Lisez le code, consultez la section [Sécurité](#sécurité) et signalez toute anomalie.

## Sommaire

- [Ce que fait le plugin](#ce-que-fait-le-plugin)
- [Prérequis](#prérequis)
- [Étape 1 : vérifier le compte Intuis](#étape-1--vérifier-le-compte-intuis)
- [Étape 2 : installer et configurer](#étape-2--installer-et-configurer)
- [Étape 3 : ajouter le bridge Matter dans Maison](#étape-3--ajouter-le-bridge-matter-dans-maison)
- [Options](#options)
- [Limites](#limites)
- [Sécurité](#sécurité)
- [Développement](#développement)

## Ce que fait le plugin

- Un **capteur électrique Matter** par pièce chauffée (Intuis mesure par pièce : plusieurs radiateurs d'une même pièce sont additionnés) et un par **chauffe-eau** (module Aqua Manager `NMW`).
- Chaque capteur publie :
  - l'**énergie cumulée** (kWh), utilisée par Maison pour la section **Énergie** ;
  - l'énergie de chaque nouvelle période mesurée, avec ses horodatages, pour que Maison la range au bon moment ;
  - une **puissance moyenne** (W) sur le dernier créneau mesuré (option).
- Le compteur ne recule jamais, même après un redémarrage ou une correction tardive des données Intuis.

```
Cloud Intuis (lecture seule, HTTPS)
            │  homesdata, gethomemeasure, getroommeasure
            ▼
 Homebridge + ce plugin  ── Matter ──►  Apple Maison › Énergie
            (aucun accessoire HomeKit)

Radiateurs Intuis ── intégration HomeKit native ──► Apple Maison (inchangé)
```

## Prérequis

| | |
|---|---|
| Homebridge | **2.5 ou plus récent**, avec **Matter activé** sur le bridge qui fait tourner le plugin |
| Node.js | 20, 22, 24 ou 26 |
| Apple | iOS / iPadOS / macOS **27** ou plus récent, et un concentrateur domestique (HomePod, Apple TV) |
| Intuis | Un compte **Intuis Connect** (ou Muller Intuitiv) avec des radiateurs ou un chauffe-eau connectés |

## Étape 1 : vérifier le compte Intuis

Avant de toucher à Homebridge, vérifiez que le cloud Intuis renvoie bien vos consommations :

```bash
npm install -g homebridge-intuis-energy
INTUIS_USERNAME='vous@exemple.fr' INTUIS_PASSWORD='motdepasse' intuis-energy-probe
```

L'outil se connecte en lecture seule, liste vos logements, pièces et modules, puis la consommation des dernières 24 heures. Il n'affiche ni mot de passe ni jeton. Astuce : tapez une espace avant la commande pour qu'elle n'aille pas dans l'historique du shell (bash avec `HISTCONTROL=ignorespace`).

## Étape 2 : installer et configurer

1. Installez le plugin depuis l'interface Homebridge (onglet **Plugins**, recherchez `homebridge-intuis-energy`).
2. Renseignez l'e-mail et le mot de passe Intuis Connect.
3. **Recommandé : un child bridge dédié avec Matter activé.** Dans les réglages du plugin, activez le child bridge puis Matter pour ce child bridge. Dans `config.json`, cela donne :

```json
{
  "platform": "IntuisEnergy",
  "username": "vous@exemple.fr",
  "password": "motdepasse",
  "_bridge": {
    "username": "0E:AA:BB:CC:DD:EE",
    "port": 51920,
    "matter": { "port": 5541 }
  }
}
```

4. Redémarrez. Le log doit montrer :

```
[IntuisEnergy] Appareil : Salon (Radiateurs (2))
[IntuisEnergy] Appareil : Cellier (Chauffe-eau)
[IntuisEnergy] Relevé de la consommation toutes les 15 min (pas 1hour, 2 appareil(s)).
```

## Étape 3 : ajouter le bridge Matter dans Maison

1. Dans Maison : **+ › Ajouter un accessoire**, puis scannez le QR code **Matter** du child bridge (affiché dans l'interface Homebridge et dans le log, avec un code d'appairage manuel).
2. Les capteurs n'ont pas de tuile dans les pièces : c'est le comportement d'Apple pour un capteur électrique relié par un bridge. Leurs données apparaissent dans **Maison › Énergie**.
3. Le premier relevé ne contient que les dernières heures. L'historique se construit ensuite au fil des relevés.

## Options

| Option | Type | Défaut | Description |
|---|---|---|---|
| `username` | string | **obligatoire** | E-mail du compte Intuis Connect. |
| `password` | string | **obligatoire** | Mot de passe Intuis Connect. |
| `homeId` | string | premier logement | Seulement si le compte a plusieurs logements. |
| `pollInterval` | integer | `15` | Minutes entre deux relevés (5 à 1440). |
| `scale` | string | `1hour` | Résolution demandée à Intuis : `1hour`, `30min` ou `5min`. |
| `lookbackHours` | integer | `36` | Fenêtre relue à chaque relevé pour prendre les données tardives (2 à 72). |
| `exposePower` | boolean | `true` | Publier une puissance moyenne (W). |
| `excludeRooms` | string[] | | Pièces à ignorer (nom ou identifiant). |
| `namePrefix` | string | | Préfixe des noms dans Maison, par exemple `Conso `. |
| `clientId` / `clientSecret` | string | app Intuis Connect | Avancé : à laisser vide. |
| `debug` | boolean | `false` | Détail de chaque relevé dans le log. |

## Limites

- **Pas de temps réel.** Intuis remonte les mesures avec du retard (de quelques dizaines de minutes à plusieurs heures, parfois un jour). La puissance affichée est une **moyenne sur le dernier créneau mesuré**, pas une mesure instantanée.
- **Par pièce, pas par radiateur** : c'est ainsi qu'Intuis mesure.
- Certaines pièces en **fil pilote** ne remontent aucune consommation : le plugin le signale dans le log et cesse de les interroger. Excluez-les avec `excludeRooms`.
- **API non officielle.** Le cloud Intuis n'a pas d'API publique documentée : le plugin utilise celle de l'application mobile, comme les intégrations Home Assistant et Jeedom. Intuis peut la modifier sans prévenir.
- Si vous changez de **type de contrat** dans l'application (base, heures creuses…), Intuis range les mesures sous un autre type : le plugin les lit tous.

## Sécurité

- **Lecture seule** : jeton limité à `read_muller`, uniquement des appels de lecture. Aucune commande n'est envoyée aux radiateurs ni au chauffe-eau. Aucun accessoire HomeKit n'est publié : l'intégration native d'Intuis n'est pas touchée.
- **Données minimales** : le plugin ne parle qu'aux deux serveurs Intuis, en HTTPS, refuse toute redirection (le mot de passe et le jeton ne peuvent pas partir ailleurs) et plafonne la taille des réponses. Aucune télémétrie.
- **Identifiants** : le mot de passe reste dans le `config.json` de Homebridge, les jetons restent en mémoire. Ni l'un ni les autres ne sont jamais écrits dans les logs.
- **Fichier local** : `intuis-energy.json` dans le dossier de Homebridge (compteurs d'énergie, aucun identifiant), lisible par le seul utilisateur Homebridge.
- **Chaîne d'approvisionnement** :
  - aucune dépendance à l'exécution ; dépendances de développement en versions exactes dans `package-lock.json` ;
  - scripts d'installation désactivés ;
  - publication par GitHub Actions via **npm trusted publishing** (OIDC, aucun jeton stocké) avec **provenance signée**, puis **mise en attente** : npm analyse chaque version et le mainteneur l'approuve avec 2FA ;
  - chaque GitHub Action est épinglée à un commit, permissions minimales, et CodeQL, Dependabot, la revue des dépendances et OpenSSF Scorecard tournent en continu.
- **Vérifier ce que vous installez** :
  ```bash
  npm audit signatures
  ```

Pour signaler une vulnérabilité, voir [SECURITY.md](SECURITY.md). N'ouvrez pas de ticket public.

## Développement

```bash
npm ci
npm test        # compile en TypeScript puis lance les tests (node --test, fast-check)
```

Le code est dans `src/` :

- `intuisClient.ts` : client du cloud Intuis (authentification, logements, mesures) ;
- `energyTracker.ts` : transforme des mesures tardives et révisables en compteur cumulé monotone ;
- `platform.ts` : plateforme Homebridge, accessoires Matter `ElectricalSensor` ;
- `probe.ts` : outil de vérification du compte.

Références sur l'API Intuis : [intuis-connect](https://github.com/antoine-pyre/intuis-connect) (Home Assistant), [Opaland/Netatmo](https://github.com/Opaland/Netatmo) (notes sur l'API). Merci à leurs auteurs.

## Licence

MIT
