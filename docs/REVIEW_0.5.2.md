# Revue de simplification et de conformité — 0.5.2

Date : 20 novembre 2026. Base examinée : `b461116`.

## Mise en œuvre des corrections

Les six constats ci-dessous ont été traités dans les modifications issues de cette
revue. Les liens des constats pointent vers la base examinée pour conserver leur sens.

- DIM 10 est traité indépendamment des anciens échos simples et du filtre F454.
  Les plans de mouvement sont typés : cible, référence ou identification ; les
  constantes actives sont regroupées dans `lib/blindConstants.ts`.
- Les consignes WHO 4 sont normalisées au demi-degré, avec filtrage WHO/WHERE.
  Le thermostat est extrait dans `lib/OwnThermostatAccessory.ts` et son décodeur
  pur dans `lib/OwnTemperatureProtocol.ts`. Les échos Matter sont comparés après
  normalisation pour éviter des commandes en double.
- Le rallumage des variateurs utilise WHAT 1 ; les retours du bus déterminent
  la luminosité. Une position de volet calculée par durée est marquée estimée.
- La resynchronisation HAP après écriture et la traduction des erreurs sont
  partagées. Le point d'import `lib/OwnAccessory.ts` reste disponible comme façade.
- Les anciens exports de temporisation sont explicitement dépréciés. Les
  conversions de température sont regroupées en un test de **1 001 valeurs**.

Validation après modification : **458 tests réussis** sur Homebridge 2.5.0,
puis les mêmes tests compilés sur Homebridge 2.4.0, avec Node 26. Les six sondes
de la revue passent également. Compilation, lint et préparation du paquet validés.

## Bilan

Les trames de base des fonctions prises en charge suivent globalement les
documents Legrand. Les principaux risques restants se trouvent dans leur
interprétation et dans les états intermédiaires du contrôleur.

- Compilation, ESLint et suite existante : **1 436 tests réussis** sous Node 26.13.1
  et Homebridge 2.5.0.
- Six sondes complémentaires ont reproduit les comportements décrits ci-dessous.
  Elles comprennent des simulations de retours réseau et une intercalation
  synthétique lors de la finalisation d'une écriture HAP.
- Parmi les 1 436 tests existants, **1 000** vérifient des aller-retours
  encodage/décodage de température. Ce total ne mesure donc pas la couverture
  des transitions de moteur et des échanges réseau.
- Aucun essai sur passerelle physique pendant cette revue.

## Constats prioritaires

### P1 — Un retour DIM 10 peut être perdu dans le filtrage des anciens échos

**Code :** [OwnBlindController.ts:384–404](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnBlindController.ts#L384-L404).

La corrélation utilise uniquement la direction. Une trame DIM 10 « arrêté »
peut ainsi être assimilée à l'écho d'un ancien STOP et abandonnée avant de lire
sa position ou son indication de refus/désactivation.

Reproduction : UP acquitté → STOP acquitté sans écho → nouvel UP acquitté →
`*#2*2*10*10*60*0*14##`, dans la fenêtre de conservation de l'ancien STOP.
Le contrôleur conserve `moving: opening`, `position: 50`, `targetPosition: 100`
au lieu de prendre en compte l'arrêt à 60 % et le refus.

**Référence :** WHO 2, §2.1 et §3.0.2 : DIM 10 transporte un état détaillé,
distinct de la traduction d'une commande `1000#WHAT`.

**Correction proposée :** séparer la corrélation des échos simples du traitement
des mesures DIM 10 ; les données d'état et de défaut doivent être examinées
avant d'écarter une trame sur sa seule direction.

### P2 — Les consignes WHO 4 ne respectent pas toujours le pas de 0,5 °C

**Code :** [OwnAccessory.ts:786–797](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L786-L797) et
[OwnMatterBridge.ts:353–372](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnMatterBridge.ts#L353-L372).

Une demande à 21,1 °C pour la zone `#1` produit
`*#4*#1*#14*0211*1##`. La commande de réglage manuel des zones documentée
accepte un pas de **0,5 °C**, alors que les mesures de température utilisent
le dixième de degré. La borne HAP `minStep: 0.5` ne protège pas les autres
appels, notamment les incréments Matter de 0,1 °C.

**Référence :** WHO 4, §1.4.1, page 8.

**Correction proposée :** normaliser les consignes à 0,5 °C dans le chemin métier
commun, avant construction de la trame, et retourner cette consigne normalisée
aux adaptateurs. Conserver la précision de 0,1 °C pour les mesures reçues.

### P2 — Un simple rallumage peut imposer 20 % au variateur

**Code :** [OwnAccessory.ts:406–419](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L406-L419),
[OwnAccessory.ts:459–469](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L459-L469).

Reproduction : niveau 70 % → retour OFF `*#1*11*1*100*0##` → commande
`power: true`. Le retour OFF remplace la luminosité mémorisée par zéro, puis
le rallumage convertit ce zéro en WHAT 2 : `*1*2*11##`, soit 20 %.

Les trames émises sont valides, mais « allumer » est transformé en une nouvelle
consigne de luminosité. C'est une anomalie de traduction de l'action utilisateur.

**Référence :** WHO 1 v1.2, §3.2.2 : ON utilise WHAT 1 et reçoit en retour le
niveau du variateur ; §3.2.5 : WHAT 2 est une consigne explicite à 20 %.

**Correction proposée :** utiliser le ON générique pour l'action marche/arrêt
et traiter séparément les écritures explicites de luminosité.

### P2 — Une estimation temporelle reste étiquetée « mesurée »

**Code :** [OwnBlindController.ts:448–458](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnBlindController.ts#L448-L458).

Après `*#2*2*10*10*50*0*0##`, un mouvement UP suivi uniquement d'un ACK
conserve la confiance `measured`. Pourtant, la nouvelle position est calculée
par l'estimateur. Seule la confiance `calibrated` est actuellement rétrogradée
à `estimated` au démarrage du mouvement.

**Correction proposée :** appliquer la même transition à `measured` dès que
la position progresse par calcul temporel. Un nouveau retour absolu pourra
de nouveau établir une position mesurée. Ces niveaux de confiance sont une
convention du plugin, pas des états définis par OpenWebNet.

### P2 — Les réponses de statut du thermostat ne filtrent pas leur adresse

**Code :** [OwnAccessory.ts:807–824](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L807-L824),
[OwnAccessory.ts:860–863](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L860-L863).

Le routage du monitoring filtre WHO/WHERE, mais le callback des requêtes de
statut appelle directement `onData`. Une réponse de zone 2 à 28 °C reçue dans
ce callback remplace ainsi la température de zone 1 précédemment à 21 °C.

Ce défaut de robustesse devient visible si une session renvoie plusieurs
adresses ou un paquet inattendu ; la sonde injecte explicitement ce cas.

**Correction proposée :** vérifier WHO et `checkWhere` à l'entrée du décodeur
du thermostat, comme pour les lumières, volets, contacts et compteurs.

### P3 — La finalisation HAP peut restaurer une ancienne cible

**Code :** [OwnAccessory.ts:509–511](https://github.com/bvial/homebridge-myhome/blob/b461116/lib/OwnAccessory.ts#L509-L511).

Dans une simulation qui intercale un STOP entre l'ACK et la fin des promesses
de l'écriture HAP, le contrôleur termine à 55 %, mais la valeur stockée dans
`TargetPosition` revient à 80 %. HAP réapplique la valeur demandée après `onSet`.
Une lecture via le getter rétablit ensuite la cible du contrôleur.

Cette intercalation est synthétique : elle démontre une fragilité du contrat
asynchrone, sans établir qu'un paquet TCP réel arrive à cet instant précis.

**Correction proposée :** partager le mécanisme de resynchronisation après
écriture déjà utilisé pour les lumières et les thermostats, puis vérifier
également le chemin des mises à jour synchrones des abonnés.

## Simplifications recommandées

| Priorité | Simplification | Bénéfice attendu |
|---|---|---|
| 1 | Décodeurs purs par WHO avec contrôle d'adresse, puis application des événements métier | Centralise la conformité ; réduit les regex et les chemins de routage divergents |
| 1 | Distinguer explicitement dans les volets les commandes, leurs acquittements et les mesures matérielles | Évite de déduire un écho à partir d'un état détaillé |
| 2 | Remplacer les combinaisons `calibration/reference/jog` par des plans de mouvement typés : cible, référence, identification | Réduit les combinaisons d'états impossibles tout en conservant l'ordre des commandes |
| 2 | Extraire le thermostat de `OwnAccessory.ts` en commençant par son décodeur et l'encodage de consigne | Réduit un fichier de 1 383 lignes et sépare mesures, commandes et présentation HAP |
| 2 | Unifier les traductions d'erreurs de transport et la resynchronisation HAP après écriture | Évite les correctifs appliqués à certains accessoires seulement |
| 3 | Regrouper les constantes actives des volets et retirer ou déprécier explicitement les anciennes | Douze constantes/alias liés à l'ancien contrôleur sont déclarés dans `utils.ts` sans usage interne ; les durées actuelles restent souvent littérales |
| 3 | Regrouper les 1 000 cas de conversion dans un test tabulaire, en conservant toutes les assertions | Allège les sorties de tests et rend les régressions réseau plus visibles |

Les invariants à conserver pendant ces extractions sont : priorité du STOP,
ordre par appareil, annulation avant écriture, ACK distinct de la position
physique, prise en charge des pourcentages temporisés et identifiants HAP stables.
Le blocage général des pourcentages sur une référence incertaine, corrigé en
0.5.1, ne doit pas réapparaître lors de la simplification.

## État de conformité vérifié

| Domaine | Conclusion |
|---|---|
| WHO 0 | Activation adressée à un module et scénario 1–20 ; cohérent avec le périmètre pris en charge |
| WHO 1 | Échelles WHAT 2–10 et DIM 1 100–200 correctes ; traduction de ON à corriger |
| WHO 2 | UP/DOWN/STOP, DIM 10 et sens 0 %=fermé / 100 %=ouvert corrects ; interprétation des retours et confiance à corriger |
| WHO 4 | OFF 303, AUTO de zone 311, programmes et états fan-coil cohérents ; pas des consignes et filtrage des réponses à corriger |
| WHO 25 | Polarité contact/IR, paramètres `#0`/`#1` et adresses `3N` cohérents |
| WHO 18 | Puissance active DIM 113, adresses `5N`/`7N#0` et conservation de zéro watt cohérentes |
| Authentification | SHA-1/SHA-256, encodage des digests et preuve serveur cohérents avec HMAC v1.1 |
| HAP/Matter | Adaptateurs exercés avec les bibliothèques réelles ; tests supplémentaires nécessaires pour les intercalations et limites de résolution |

Le calcul de position par durée, le filtrage de paquets fantômes F454 et les
politiques de calibration sont des choix du plugin. Ils ne constituent pas
des prescriptions de la spécification OpenWebNet.

Les relais/interphones WHO 7 historiques restent un périmètre matériel à
valider ; le PDF vidéo consulté ne permet pas de les déclarer entièrement
conformes. La couverture de quelques fonctions ne vaut pas implémentation
complète de tous les WHO.

## Sources

- [Portail officiel Legrand](https://developer.legrand.com/local-interoperability/)
- [WHO 1 v1.2](https://static.developer.legrand.com/files/2024/05/WHO_1.pdf)
- [WHO 2 v1.0](https://developer.legrand.com/uploads/2019/12/WHO_2.pdf)
- [WHO 4 v2.0.0](https://developer.legrand.com/uploads/2019/12/WHO_4.pdf)
- [WHO 0](https://developer.legrand.com/uploads/2019/12/WHO_0.pdf),
  [WHO 25](https://developer.legrand.com/uploads/2019/12/WHO_25.pdf),
  [WHO 18](https://developer.legrand.com/uploads/2019/12/WHO_18.pdf)
- [HMAC v1.1](https://developer.legrand.com/uploads/2019/12/Hmac.pdf)
- [Homebridge 2.5.0](https://github.com/homebridge/homebridge/releases/tag/v2.5.0)
- [Revue historique de la version 0.5.0](PROTOCOL_REVIEW.md)
