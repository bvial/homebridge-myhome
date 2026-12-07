# Revues après simplification — conformité OpenWebNet

20 novembre 2026. Périmètre : arbre de travail après les corrections de la
[première revue](REVIEW_0.5.2.md), sur la base de version 0.5.2.

## 0.5.3 — préparation de la version stable

L'utilisateur a confirmé les derniers essais physiques et l'affichage Maison :
STOP mural, inversion et activité du chauffage. Avec la calibration, les positions
intermédiaires, les commandes de lampe et les échanges de thermostat déjà vérifiés,
les scénarios terrain retenus sont validés sur son installation F454/HomeKit.

La version locale et le verrouillage passent à **0.5.3** ; le changelog regroupe
les corrections des deux bêtas. Les fonctions de la stable reprennent celles de
la bêta 2 validée. La publication stable n'est pas effectuée par cette préparation.

Validation finale : **554 tests réussis sous Homebridge 2.5.0**, puis **554 tests
JavaScript compilés réussis sous Homebridge 2.4.0**, avec Node 26. Compilation,
lint, diff et création du paquet validés. Les **23 modules JavaScript d'exécution**
de l'archive stable sont identiques octet pour octet à ceux de la bêta 2 publiée
et testée sur l'installation. Le numéro de version et les métadonnées de publication
sont mis à jour ; aucune nouvelle modification de logique n'est introduite après
les essais terrain.

## 0.5.3-beta.2 — publication et essais sur Raspberry Pi

La version locale et le verrouillage npm sont passés à **0.5.3-beta.2**. Le
changelog distingue désormais la bêta 1 publiée des correctifs préparés pour la
bêta 2 : préambule STOP F454, activité des actionneurs de thermostat DIM 20,
traces explicites du STOP de calibration et réduction
du message de keep-alive réussi (au plus toutes les dix minutes, avec une nouvelle
confirmation après échec ou reconnexion).

Validation de cette préparation, après ajout de DIM 20, sous Node 26 : **554 tests réussis sous
Homebridge 2.5.0**, puis **554 tests JavaScript compilés réussis sous Homebridge
2.4.0**. Compilation, lint, vérification du diff et préparation du paquet npm
validés. La préparation n'avait créé ni commit ni tag Git. La publication npm a
ensuite été confirmée : `beta` pointe vers `0.5.3-beta.2`, tandis que `latest`
reste sur `0.5.2`. L'archive téléchargée a la même empreinte que le paquet préparé.

Le journal `homebridge-8.log.txt` confirme le chargement de la bêta 2 à 19:49:39.
Les **dix calibrations** atteignent un STOP envoyé par le plugin, acquitté par la
passerelle, puis reçu sur le monitoring, avec référence `0%, calibrated`.
Pour le volet 88 : descente à 19:49:45, STOP temporisé à 19:50:21, ACK et deux
retours STOP à cette même seconde. Le préambule STOP est correctement corrélé et
n'annule plus la calibration.

Les demandes de pourcentage du 88 sont également exécutées. Plusieurs cibles
successives sont reçues pendant le déplacement : la première séquence se termine
sur **48 %**, avec STOP à 19:51:27 et ACK à 19:51:28 ; la demande suivante rapporte
une estimation au repos de 48 %. Après un ajustement à 47 %, la seconde séquence
se termine sur une consigne **79 %**, avec STOP/ACK/retours bus à 19:51:45.
Aucun refus, timeout ou échec de calibration n'apparaît dans cette capture.
Ces valeurs sont des consignes et estimations temporelles ; la concordance avec
les positions physiques a ensuite été confirmée par l'utilisateur : le volet 88
était complètement fermé après calibration et les positions intermédiaires lui
paraissaient correctes. La calibration avec STOP temporisé et le contrôle en
pourcentage du volet 88 sont donc validés sur cette installation avec la bêta 2.

### Derniers scénarios — STOP mural, inversion et activité chauffage

Le journal `homebridge-9.log.txt` confirme les échanges suivants sous la bêta 2 :

- **STOP mural :** une descente vers 18 % est interrompue par la séquence murale
  STOP/UP/STOP à 19:58:19. Aucun nouvel ordre WHO 2 du plugin n'est envoyé avant
  la nouvelle consigne de 19:59:12 ; les mouvements muraux intermédiaires restent
  des retours de bus, sans reprise de l'ancienne cible automatique.
- **Inversion :** à 19:59:25, une cible 81 % remplace la descente alors que
  l'estimation est à 47 %. Le plugin envoie STOP, attend son ACK, puis envoie UP.
  La cible est ensuite ajustée à 78 %. Le STOP final et son ACK arrivent à
  19:59:36, avec les deux retours de monitoring.
- **Chauffage :** la consigne 24,5 °C est acquittée puis confirmée par la centrale.
  À 20:00:23, `*#4*1#1*20*1##` déclenche `update CurrentHeatingCoolingState (1)`.
  Après retour à une consigne plus basse puis au programme automatique, l'activité
  reste active jusqu'au retour réel `*#4*1#1*20*0##` à 20:00:36, qui déclenche
  `update CurrentHeatingCoolingState (0)`. La consigne automatique 20 °C est reçue
  à 20:00:38. Les retours de l'actionneur ne sont plus signalés introuvables.

Aucun refus ni timeout n'apparaît dans cette capture. Ces échanges confirment les
chemins de contrôle et la mise à jour d'activité. L'utilisateur a ensuite confirmé
les observations physiques et l'affichage dans Maison de ces derniers scénarios.

## Essai lampe / thermostat — activité DIM 20 corrigée et observée sous bêta 2

La prise en charge a été ajoutée au correctif local de la bêta 2. Le décodeur
représente séparément les sorties individuelles `Z#N`, avec un routage exact par
zone. Les états des sorties connues sont combinés : un OFF ne masque pas un autre
ON. La saison observée détermine chauffage/refroidissement ; si elle manque, la
lecture existante est réutilisée avec au maximum trois tentatives. Les commandes
de consigne et le mode choisi restent indépendants de ces états d'activité.

Si un état global DIM 19 est disponible, il reste prioritaire sur les seuls
retours partiels. Les changements d'actionneur déclenchent sa relecture protégée,
avec une seule requête en cours et une nouvelle lecture uniquement si des sorties
ont changé pendant la précédente. Un refus n'entraîne pas de boucle de reprises.
Les notifications HAP et les indicateurs d'activité Matter sont couverts par les
tests utilisant leurs bibliothèques réelles. L'essai matériel de la bêta 2 décrit
ci-dessus confirme ensuite la réception et le traitement des transitions ON/OFF.

Les paragraphes suivants décrivent le constat initial.

Le journal `homebridge-6.log.txt` (19:10–19:14) montre :

- lampe 32 : états OFF/ON reçus du bus à 19:10:30/34, puis commandes du plugin
  OFF/ON à 19:10:38/39, chacune acquittée et confirmée sur le monitoring ;
- thermostat : mesure 20,3 °C, mode manuel chauffage et consigne 22 °C à 19:13:26,
  puis retour au programme automatique à 19:13:44 et consigne 20 °C à 19:13:49 ;
- aucune commande WHO 4 sortante dans cette capture : elle valide les retours de
  thermostat, pas encore une écriture depuis Maison.

Le défaut reproduit : `*#4*1#1*20*1##` et sa variante OFF sont signalés
`Accessory not found`. WHO 4 §1.5.8 / §1.9.1 définit pourtant `1#1` comme l'actionneur
1 de la zone 1 et les valeurs 0/1 comme OFF/ON. Le routage du thermostat n'accepte
que la sonde et l'adresse centrale ; le décodeur classe également DIM 20 en
diagnostic. L'activité n'est actuellement actualisée que par DIM 19, absent de
ce journal. Le rejeu local confirme qu'un état d'activité initialement OFF reste
OFF après ce retour ON, même avec saison chauffage et mode manuel connus.

Cette lacune peut affecter l'indication « chauffage en cours » sans empêcher les
retours de température, de mode et de consigne ci-dessus. La prise en charge des
états d'actionneur doit distinguer l'activité de chaque sortie et la saison ; une
simple suppression de `#1` dans toutes les adresses ne serait pas une correction.
L'utilisateur a confirmé que les modifications du thermostat avaient été faites
sur la centrale/le thermostat mural.

### Essai suivant — commandes depuis Maison confirmées

Le journal `homebridge-7.log.txt` confirme ensuite le sens Maison → centrale :

| Action | Envoi | Confirmation |
| --- | --- | --- |
| Chauffage manuel à 20 °C | 19:33:22, `*#4*#0#1*#14*0200*1##` | ACK puis `*4*110#0200*#0#1##` |
| Consigne 20,5 °C | 19:33:36, `*#4*#0#1*#14*0205*1##` | ACK puis `*4*110#0205*#0#1##` |
| Retour automatique | 19:34:37, `*4*3100*#0#1##` | ACK puis programme `1101` à 19:34:40 et consigne 20 °C à 19:34:45 |

L'actionneur indique OFF ; cela est cohérent avec une température mesurée de
20,7–20,8 °C, supérieure aux consignes demandées. Aucun refus/timeout n'apparaît
dans ces trois échanges. Les notifications DIM 20 sont encore ignorées dans la
version installée lors de cet essai ; leur correction locale reste à valider sur
le Raspberry avec la bêta 2. Aucun nouveau défaut de commande n'est établi par
cette capture.

## Retour terrain — STOP préparatoire F454, correctif local

La version **0.5.3-beta.1** a été publiée puis chargée sur Homebridge **2.5.0** sur
Raspberry Pi. Le journal utilisateur du 20 novembre, 18:28, montre une F454 et
dix volets initialement fermés. Les dix calibrations sont annulées avant leurs ACK
avec `Wall control overrides the automatic movement`, malgré la séquence suivante :

```text
OUT *2*2*85##
IN  *2*1000#0*85##
IN  *2*0*85##
IN  *2*1000#2*85##
ACK
IN  *2*2*85##
```

Pour le volet 83, la copie STOP normale arrive même après la descente étendue et
l'ACK. Le journal a révélé un comportement matériel absent des simulations
précédentes : le STOP préparatoire d'une commande UP/DOWN. Une
[analyse indépendante des firmwares MyHome](https://github.com/OpenWebNet-HA/own-firmware-oracle/blob/main/findings/vdk-emulator-audit.md)
décrit également ce préambule. Cette source complète l'observation terrain ; ce
n'est pas une exigence déduite du seul PDF WHO 2.

Les dix séquences ont été conservées dans
[f454Startup.ts](../test/fixtures/f454Startup.ts), avec seulement les trames moteur
et les ACK. Elles échouaient toutes avant correction. Leur horodatage original
n'étant précis qu'à la seconde, les tests préservent l'ordre avec un espacement
simulé, sans prétendre reproduire la latence exacte.

**Correction :** corréler une paire STOP étendu/normal à la dernière transmission
de mouvement si elle débute avant ACK/mouvement, depuis l'état arrêté, dans la
seconde suivant l'envoi et sans intervention bus plus récente. La copie normale
peut suivre la descente ou l'ACK. Les STOP répétés, les autres STOP, les DIM 10 et
les NACK conservent leur traitement. Les deux représentations des échos de commande
sont suivies séparément pour qu'une copie retardée ne relance pas un mouvement
annulé. Une cible remplacée reste prioritaire, même si elle attend la transmission
déjà envoyée de la cible précédente.

Ce préambule ne valide aucune position absolue. La référence temporisée n'est
établie qu'à la fin du parcours complet avec son STOP, ou par un retour matériel
explicite. La reprise HomeKit à 50 % après calibration est également testée.

**Validation locale : 536 tests réussis sous Homebridge 2.5.0 / Node 26**, dont
les dix traces et les protections STOP/refus/inversion ; les **536 tests compilés
passent également sous Homebridge 2.4.0**. Compilation, lint, diff et préparation
du paquet validés. Le correctif n'est pas encore publié et n'a pas encore été
essayé sur le Raspberry Pi.

### Second essai matériel — volet 88 ouvert avant redémarrage

Le journal suivant, toujours sous **0.5.3-beta.1**, confirme le même préambule à
18:39:28 sur le volet 88 ouvert : STOP étendu, STOP normal, descente étendue, ACK
(environ 466 ms après envoi), puis descente normale. L'annulation intervient dès
le STOP préparatoire ; elle n'est donc pas propre à un volet déjà fermé.

Aucune autre trame du volet 88 n'est journalisée jusqu'à 18:41:01, soit environ
93 secondes. La connexion monitor reçoit pourtant des réponses WHO 13 à 18:40:01,
18:40:31 et 18:41:01. Cela établit que la connexion TCP continue de recevoir des
trames, pas que l'actionneur a forcément signalé sa butée. Les trames sont loguées
avant le filtrage du contrôleur : l'absence de STOP final n'est pas expliquée par
le seul filtre d'échos. Le modèle d'actionneur et son éventuelle temporisation
restent à préciser pour expliquer l'absence de retour au moment de l'arrêt physique.

La bêta 1 n'envoie pas non plus le STOP temporisé, puisque son opération a été
annulée. Un test ciblé supplémentaire rejoue la nouvelle trace depuis 100 % avec
une durée **simulée** de 20 s, sans aucun retour de fin de course. Le correctif
local envoie son STOP à 21 s, attend l'ACK et établit alors la référence temporisée.
Ce test, la compilation et le lint passent. Il ne mesure pas le temps de course
réel du volet 88 et ne constitue pas un essai matériel du correctif.

### Essai aux boutons muraux — STOP retardés des volets 88 et 89

Le journal suivant (`homebridge-5.log.txt`, 18:53–18:59) contient bien les STOP
sur la même connexion monitor, sans commande WHO 2 sortante du plugin :

| Volet | Dernier départ en descente | STOP reçu | Délai |
| --- | --- | --- | --- |
| 88 | 18:54:05 | 18:56:07 | 122 s |
| 89 | 18:56:48 | 18:58:51 | 123 s |

Les STOP liés aux manipulations murales sont également reçus au début de chaque
séquence. Les deux retours tardifs sont compatibles avec une temporisation de
l'actionneur d'environ deux minutes ; ils ne mesurent pas la durée du mouvement
mécanique. Le modèle du module n'est pas identifié dans ces trames. Cet essai
confirme la réception des STOP par le monitor et explique pourquoi la capture
précédente, arrêtée 93 secondes après le départ, ne montrait pas ce retour tardif.
Le STOP du plugin en fin de calibration reste fondé sur la durée de course
configurée et sa marge d'une seconde, indépendamment de cette temporisation.

## Historique — clôture de la revue simulée avant l'essai matériel

Après les corrections des cinquième et sixième passes, la revue a repris les
chemins de notification, les promesses et timers des volets, les adresses et
requêtes WHO 4, la découverte, le watchdog, la file de commandes et les projections
HAP/Matter. Aucun nouveau défaut confirmé ni simplification supplémentaire
justifiée n'a été retenu dans ce périmètre.

Les vérifications de protocole portent sur les fonctions prises en charge :
UP/DOWN/STOP et DIM 10 (WHO 2), adresses sonde/centrale et consignes au demi-degré
avec M=1/2/3 (WHO 4). Les politiques de temporisation, de cache et de reconnexion
restent des choix du plugin, distincts du format OpenWebNet.

Validation finale sous Node 26 :

- **512 tests réussis sous Homebridge 2.5.0**, dont les régressions HAP distant,
  Matter réel, annulations, refus et pourcentages sur référence incertaine ;
- **512 tests JavaScript compilés réussis sous Homebridge 2.4.0** dans une
  installation isolée ;
- les quatre sondes de la cinquième passe passent après correction ;
- compilation, lint, vérification du diff et préparation du paquet npm validés.

Les changements sont locaux, sur la base 0.5.2. Aucun essai sur passerelle physique
n'a été réalisé ; ce bilan ne constitue pas une certification de tout OpenWebNet.

## Sixième passe — reprise du monitoring corrigée

La revue après les corrections de la cinquième passe a reproduit un défaut du
watchdog : après trois sondes échouées, un événement valide sur le monitoring ne
réinitialisait pas `nbCheck`. Si un backoff était déjà programmé, son timer restait
actif et pouvait fermer une connexion redevenue fonctionnelle.

**Code :** [OwnNet.ts](../lib/OwnNet.ts), réception `packet` de `OwnMonitor` et
`resetCheck()`.

Deux tests ont échoué avant correction (`pass6-reproduction.log`) : reprise avant
programmation de la reconnexion et reprise pendant le backoff. Ils passent
désormais. Le trafic reçu remet à zéro les échecs et le backoff ; la prochaine
période d'inactivité lance une sonde normale plutôt qu'une reconnexion prématurée.
La suite conserve les cas de panne persistante et d'arrêt avec sonde en attente.

Il s'agit d'une correction de gestion de connexion ; la requête WHO 13 utilisée
par le watchdog reste inchangée.

## Cinquième passe — corrections appliquées

Les deux défauts ci-dessous sont corrigés. `notify()` isole les exceptions de
l'adaptateur du pilotage moteur ; le rendu HAP, la sauvegarde et la publication
ne s'empêchent plus mutuellement. La sauvegarde différée de la plateforme protège
également son timer et conserve le lot échoué pour le prochain checkpoint, STOP
ou arrêt, sans boucle de reprise illimitée.

`temperatureAddresses()` centralise les rôles sonde/commande WHO 4 et fournit
l'adresse de sonde au filtrage de découverte, y compris pour les placeholders en
cache. Les tests conservent une autre sonde dont le numéro ressemble à l'adresse
centrale, pour empêcher une déduplication trop large.

Les quatre sondes de reproduction passent. Huit tests durables supplémentaires
couvrent ces corrections, dont les erreurs au départ, à l'ACK, au checkpoint et à
l'ACK du STOP, l'erreur de rendu HAP et la reprise du lot de cache. La suite passe
alors de **502 à 510 tests réussis**. Les sections suivantes décrivent les constats
avant correction ; les numéros de lignes se rapportent à cet ancien état.

Revue de l'arbre après la quatrième passe. **502 tests réussis** à nouveau sous
Homebridge **2.5.0** avec Node 26 ; compilation et lint validés. Quatre sondes
supplémentaires dans `review-fifth-pass.cjs` échouent sur les deux points suivants
(`review-fifth-pass.log`). Les sondes utilisent les services HAP réels et des
échanges réseau simulés. Les erreurs de persistance sont injectées ; aucun essai
sur passerelle physique n'a été effectué.

### P1 — Une erreur de notification peut supprimer le STOP temporisé du volet

**Code :** [OwnBlindController.ts](../lib/OwnBlindController.ts), `notify()`
(lignes 163–168), callback `done` de `send()` (364–381), `observe()` et timer de
`schedule()` ; [OwnHapAccessories.ts](../lib/OwnHapAccessories.ts), callback du
contrôleur (166–176) ; [OwnNet.ts](../lib/OwnNet.ts), `completeCommand()`.

Reproduction avec `blindPosition: 50`, `time: 20`, `calibrateOnStart: false` et
une consigne HomeKit de 80 % :

1. UP est envoyé, puis la passerelle répond ACK. Une exception unique de
   `platform.persistAccessory` survient pendant la notification de cet ACK.
2. Six secondes simulées plus tard, seule la trame `*2*1*2##` a été envoyée.
   La promesse HomeKit est toujours en attente, le contrôleur reste en phase
   `starting` et annonce encore `moving: opening`. Le slot TCP est pourtant libéré.
3. La seconde sonde laisse l'ACK réussir, puis injecte l'erreur lors du checkpoint
   à 60 %. L'exception sort du callback du timer et le suivi n'est pas reprogrammé.
   À l'échéance de 80 %, aucun STOP n'est envoyé non plus.

**Cause :** `notify()` appelle directement le callback de l'adaptateur, qui enchaîne
affichage HAP, persistance et publication. Dans le premier cas, l'exception quitte
`observe()` avant `schedule()` et quitte `send().done` avant `resolve()`.
`completeCommand()` l'intercepte, mais ne peut pas terminer la promesse interne au
contrôleur. Dans le second cas, elle interrompt la reprogrammation du timer.
L'estimation de position reste calculable à la lecture ; cela ne prouve pas qu'un
timer de contrôle est encore actif.

**Correction recommandée :** isoler les effets de notification à une frontière
commune, garantir la finalisation des transmissions et la programmation du suivi
indépendamment de la persistance. Dans l'adaptateur, une sauvegarde échouée ne
doit pas empêcher la publication de l'état. Déplacer seulement `resolve()` ne
suffirait pas à protéger le chemin du timer.

**Référence :** WHO 2 §3.0.1 et §3.0.2 : UP et STOP sont des commandes distinctes.
La trame UP ne contient pas la cible 80 % ; l'absence du STOP compromet donc le
positionnement temporisé. Il s'agit du contrat d'exécution du plugin, pas d'un
mauvais encodage des valeurs WHAT.

### P2 — La découverte du thermostat confond adresse de sonde et de commande

**Code :** [OwnPlatform.ts](../lib/OwnPlatform.ts), `buildConfiguredAddrSet()`
(573–594), réconciliation du cache et filtrage des résultats dans
`runAutoDiscovery()` ; [OwnThermostatAccessory.ts](../lib/OwnThermostatAccessory.ts),
`address`, `updateStatus()` et `checkWhere()`.

Configuration minimale : `autoDiscover: true`, `autoDiscoverMaxAddr: 1`,
`thermostats: [{ id: 1, zone: 1, where: "#1" }]`. La sonde répond à `*#4*1##`
avec `*#4*1*0*0200##`, suivi d'un ACK.

Les deux sondes de découverte obtiennent deux contrôleurs pour cette sonde :
le thermostat configuré avec `address: #1` et un placeholder avec `address: #0#1`.
Le doublon est créé lors d'une découverte nouvelle et conservé lorsqu'il existe
déjà en cache. Avec la même configuration sans `where` explicite, les deux
scénarios témoins conservent correctement un seul contrôleur.

**Cause :** le helper générique enregistre `item.where ?? String(item.id)` pour
tous les types. Pour WHO 4, `where` est l'adresse de commande centrale, tandis
que le scanner interroge la sonde numérique et que le contrôleur configuré traite
déjà les réponses à cette adresse via `id`. Comparer `#1` à `1` ne détecte donc
pas cette prise en charge existante.

**Correction recommandée :** utiliser l'adresse de sonde réellement interrogée
pour la déduplication WHO 4 et partager cette résolution avec le contrôleur.
Conserver l'adresse de commande distincte ; supprimer globalement les `#` des
adresses ne serait pas une normalisation correcte.

**Référence :** WHO 4 §1.2, page 6 : `1` = sonde maître de la zone 1 ; `#1` =
zone 1 via la centrale. Les deux adresses ont des rôles différents au sein du
même thermostat configuré.

### Simplifications utiles

- Une frontière de notification commune pour protéger le pilotage des volets,
  plutôt que des protections dispersées autour de chaque `notify()`.
- Une résolution explicite des adresses de sonde et de commande WHO 4, réutilisée
  par le contrôleur et la découverte.

Les échanges UP/DOWN/STOP, les champs DIM 10 et les adresses WHO 4 ont été
rapprochés des documents officiels. Aucun nouveau mauvais encodage de trame n'a
été établi dans cette passe. Les deux défauts ont ensuite été corrigés comme
indiqué en tête de section.

## Quatrième passe — corrections appliquées

Les deux points sont corrigés. Le contrôleur distingue le mouvement observé sur
le bus du mouvement déduit d'un ACK et applique une politique commune à tous les
chemins d'erreur. Le transport protège ses listeners asynchrones et centralise
l'appel des callbacks de fin, y compris lors de l'annulation et de l'arrêt.

Les descriptions suivantes retracent les constats avant correction. Les trois
sondes passent désormais ; les scénarios ont aussi été ajoutés à la suite de tests.

Validation finale de cette passe : **502 tests réussis** sous Homebridge **2.5.0**,
puis les mêmes tests compilés sous **2.4.0**, avec Node 26. Compilation, lint,
vérification du diff et préparation du paquet npm validés.

Cette passe examine l'arbre validé à **490 tests**. Trois sondes complémentaires
reproduisent les deux cas ci-dessous. Elles utilisent des messages simulés et,
pour les callbacks, des exceptions injectées ; aucun essai matériel n'a été fait.

### P2 — Un NACK du STOP efface un mouvement mural plus récent

**Code :** [OwnBlindController.ts](../lib/OwnBlindController.ts), `stop()` et
`markFault()`.

Reproduction : montée murale depuis 50 %, demande STOP à 55 %, nouvel événement
mural UP pendant l'attente, puis NACK de la commande STOP. L'appelant reçoit bien
une erreur, mais le contrôleur passe à `moving: stopped` et reste à 55 % alors
que la dernière observation du bus indiquait une montée. Aucun STOP confirmé
n'a été reçu.

Le chemin DIM 10 traite déjà le refus sans effacer le mouvement annoncé. Le
chemin NACK passe encore par `markFault()` avec arrêt inconditionnel de
l'estimateur. Il ne tient pas compte de l'observation murale plus récente.

**À corriger :** distinguer le résultat de la commande rejetée de l'observation
du moteur également dans ce chemin, en conservant le suivi borné du mouvement
récent. Un NACK ne constitue pas un retour d'état STOP.

### P2 — Les erreurs de callbacks TCP asynchrones ne sont pas isolées

**Code :** [OwnNet.ts](../lib/OwnNet.ts), listeners `connected` et `packet` dans
`executeCommand()`.

Les deux sondes terminent d'abord l'appel à `executeCommand`, puis déclenchent
la connexion ou la réponse comme le ferait un événement TCP ultérieur. Un
callback `started` ou `packet` lève alors une exception.

Résultat : l'exception sort du listener, `activeCommands` reste à 1 et le callback
de fin n'est pas appelé à cet instant. Le nettoyage dépend encore d'un événement
ultérieur ou du timeout. Le `try/catch` entourant `connect()` ne protège que la
phase synchrone d'installation ; des mocks qui se connectent immédiatement
peuvent masquer cette différence.

**À corriger :** isoler les callbacks dans les listeners asynchrones et passer
par la finalisation unique de la commande en cas d'exception. Vérifier la
libération du slot, l'appel unique du callback de fin et la poursuite de la file.

### Simplification réalisée

Centraliser la politique de finalisation des erreurs et la conservation des
observations de mouvement. Les deux points portent sur les chemins d'échec ;
aucun nouveau mauvais encodage de trame n'a été établi dans les cas examinés.
Le point NACK est à rapprocher des échanges UP/DOWN/STOP du document WHO 2,
notamment §3.0.1 et §3.0.2. Le point callbacks concerne le contrat d'exécution
Node.js, et non le format OpenWebNet.

## Troisième passe — corrections appliquées

Les trois constats sont corrigés : les consignes génériques utilisent M=3 et leurs
ACK/échos conservent la saison courante ; la lecture de saison possède un garde
distinct et des reprises bornées ; les commandes sont revalidées après `started`
avant toute écriture. Des tests de régression couvrent ces cas et leurs annulations.

Validation après cette passe : **490 tests réussis** sous Homebridge **2.5.0**,
puis les mêmes tests compilés sous **2.4.0** avec Node 26. Les trois sondes de
reproduction passent également. Compilation, lint et préparation npm validés.

Les descriptions suivantes retracent les constats avant correction.

Cette passe porte sur les modifications après la validation à **475 tests**.
Trois sondes supplémentaires reproduisaient les cas ci-dessous avant correction.
Les points des passes précédentes restent documentés dans l'historique plus bas.

### P2 — Une consigne générique en attente peut réimposer l'ancienne saison

**Code :** [OwnThermostatAccessory.ts](../lib/OwnThermostatAccessory.ts),
[OwnTemperatureProtocol.ts](../lib/OwnTemperatureProtocol.ts).

Reproduction : mode manuel générique avec saison chauffage connue ; demande de
23 °C dont la connexion est encore en préparation ; réception de `*4*0*1##`
indiquant refroidissement ; fin de connexion et ACK de la demande en attente.
Le plugin envoie `*#4*#1*#14*0230*1##` puis revient à `heat`, alors qu'il venait
d'afficher `cool`. `observeSeason` ne rend pas cette écriture obsolète et la
consigne a déjà figé le mode chauffage au moment de sa création.

**Référence :** WHO 4 §1.4.1 : le champ M distingue chauffage (1), refroidissement
(2) et générique (3). La trame est valide, mais l'action « régler la température »
modifie ici implicitement le choix de saison.

**Correction recommandée :** conserver le mode générique pour les seules écritures
de consigne (`M=3`) et réserver M=1/2 à un choix explicite de mode. Le résultat
de la commande doit également préserver la saison observée depuis son envoi.

### P2 — Une lecture de saison invalidée ne récupère pas automatiquement

**Code :** [OwnThermostatAccessory.ts](../lib/OwnThermostatAccessory.ts),
[OwnStatusGuard.ts](../lib/OwnStatusGuard.ts).

Reproduction : WHAT 310 sans saison connue lance `*#4*1##`. Une mesure de
température arrive ensuite sur le monitoring et invalide tout le garde. La
réponse de saison `*4*0*1##` arrive sur la connexion de commande et est ignorée.
Après l'ACK et une minute simulée, le mode est toujours indéfini et aucune
nouvelle requête n'a été lancée.

La sonde ne fournit pas de copie ultérieure de la saison sur le monitoring.
C'est un cas de récupération : si une telle copie arrive, elle peut résoudre
l'état. Le problème est la dépendance à cet événement supplémentaire après
abandon d'une réponse de commande, sans relance prévue.

**Correction recommandée :** distinguer les informations qui rendent une lecture
de saison obsolète des simples mesures de température. Consommer uniquement les
champs pertinents pour cette lecture et prévoir une récupération bornée si elle
est abandonnée, tout en protégeant les nouveaux choix de mode.

### P2 — Une annulation réentrante peut laisser partir une commande obsolète

**Code :** [OwnNet.ts](../lib/OwnNet.ts),
[OwnBlindController.ts](../lib/OwnBlindController.ts).

Le transport vérifie `shouldSend`, appelle `started`, puis écrit la trame.
Le callback `started` publie un état et peut exécuter des abonnés synchrones.
Dans la sonde, un abonné détruit le contrôleur à cet instant : la demande est
rejetée et `online` devient faux, mais `*2*1*2##` est tout de même écrit.

Ce cas teste explicitement la réentrance d'un callback, pas une arrivée TCP
intercalée au milieu d'une pile JavaScript synchrone.

**Correction recommandée :** revalider annulation, génération et expiration après
`started`, immédiatement avant l'écriture effective, avec une seule fonction de
validation partagée dans le transport.

### Simplifications réalisées pour cette passe

- Distinguer l'intention de contrôle générique du mode HAP projeté (`heat`/`cool`).
- Cibler les gardes de requête sur les données qu'ils protègent, sans recopier une
  machine complète de récupération dans chaque accessoire.
- Centraliser le contrôle final d'envoi des commandes dans `OwnClient`.

Les sources officielles restent celles listées en fin de document, notamment
WHO 4 §1.4.1 et §1.5.6. Aucun essai sur passerelle physique n'a été effectué.

## Historique — bilan de la deuxième passe, corrigée

### Corrections appliquées

Les quatre points de cette passe sont corrigés et couverts par des tests durables :

- toutes les transmissions de volet, y compris STOP, peuvent échouer dès le refus
  matériel ; un ACK tardif ne remplace pas cet échec et le mouvement rapporté reste suivi ;
- `OwnStatusGuard` protège les requêtes de tous les contrôleurs concernés, avec
  distinction explicite entre source monitoring et source requête ;
- le mode manuel générique 310 et la saison sont des événements typés. Une saison
  inconnue est demandée à la sonde ; une ancienne réponse ne peut réactiver un mode abandonné ;
- le scanner réutilise les décodeurs des accessoires ; la base HAP et les types de
  configuration sont extraits dans `OwnAccessoryBase.ts` et `OwnConfig.ts`.

Les sections suivantes décrivent les constats **avant correction**. Les références
de code indiquent les modules concernés ; leur organisation a évolué avec l'extraction.

Les six constats de la première revue ont leurs corrections et leurs tests.
La validation précédente de cet arbre comptait **458 tests réussis** sous
Homebridge 2.5.0 et 2.4.0, avec les conversions regroupées en table.

Cette seconde passe ajoute **cinq sondes ciblées**, qui reproduisent les quatre
points ci-dessous. Elles injectent des réponses de passerelle ; aucun essai sur
passerelle physique n'a été réalisé. Les cinq sondes passent après correction.

Validation finale : **475 tests réussis** sur Homebridge **2.5.0**, puis les mêmes
tests compilés sur **2.4.0**, sous Node 26. Compilation, lint, vérification du diff
et contenu du paquet npm validés. Les tests couvrent aussi le refus STOP transmis
à HomeKit, le suivi du mouvement après refus, et la résolution de saison via Matter.

## P1 — Refus matériel du STOP : résultat erroné et mouvement effacé

**Code :** [OwnBlindController.ts](../lib/OwnBlindController.ts), méthodes `send`, `stop`, `onData` et `markFault`.

Deux sondes reproduisent deux effets liés :

1. Après une montée, réception de `*#2*2*10*11*60*0*14##` : le matériel déclare
   **montée, 60 %, commande non exécutée**. Le plugin remplace pourtant le
   mouvement observé par `stopped`, via `markFault()`.
2. Une demande STOP est en attente ; cette même trame de refus arrive avant
   l'ACK TCP. L'ACK suivant résout quand même la promesse de `stop()` avec succès.
   `cancel()` rejette l'opération de mouvement, mais le STOP public attend une
   promesse de transmission distincte qui ne reçoit pas ce refus.

**Référence :** WHO 2, §2.1 et §3.0.2 : `shutterStatus=11` signifie montée ;
`shutterInfo=14` signifie commande non exécutée. Ces champs décrivent deux
informations distinctes. L'ACK de passerelle ne doit pas masquer un refus
matériel déjà reçu pendant la commande.

**À modifier :** conserver le mouvement explicitement rapporté même lorsqu'une
commande échoue ; faire parvenir le refus à l'action STOP en attente. Le retour
de commande, l'intention de mouvement et l'état observé doivent avoir des
responsabilités distinctes.

## P2 — Une ancienne réponse de statut peut annuler visuellement un ON confirmé

**Code :** [OwnHapAccessories.ts](../lib/OwnHapAccessories.ts) et [OwnAccessoryBase.ts](../lib/OwnAccessoryBase.ts), requêtes de statut.

Reproduction :

1. Requête `*#1*11##` encore en attente.
2. Envoi de `*1*1*11##`, ACK reçu et événement ON confirmé sur le monitoring.
3. Arrivée tardive de la réponse OFF de la première requête.

Le callback appelle directement `onData` et remet `snapshot().on` à `false`.
Le contrôle d'adresse est correct, mais l'antériorité de la requête n'est pas
prise en compte. Les volets et thermostats possèdent déjà des gardes de révision
pour leurs requêtes de statut.

**Référence :** WHO 1 v1.2, §3.3 : la réponse de statut et l'événement de
monitoring sont des messages d'état ; leur contexte de réception doit permettre
au client de protéger une observation plus récente.

**À modifier :** invalider une ancienne requête après une nouvelle commande ou
un événement du monitoring, tout en laissant les véritables événements muraux
modifier l'état. Mutualiser ce mécanisme avec les autres contrôleurs.

## P2 — Le mode manuel générique WHO 4 reste ignoré

**Code :** [OwnTemperatureProtocol.ts](../lib/OwnTemperatureProtocol.ts) et [OwnThermostatAccessory.ts](../lib/OwnThermostatAccessory.ts).

Reproduction : `*4*110*#1##` → `*4*111*#1##` → `*4*310*#1##`.
Le dernier message est décodé en simple diagnostic et le thermostat reste en
`auto`, alors que le protocole annonce explicitement un mode manuel générique.
Les écritures de consigne peuvent alors rester refusées à tort comme si un
programme était encore actif.

**Référence :** WHO 4, §1.4.1, page 9 : 110 = manuel chauffage,
210 = manuel refroidissement, **310 = manuel générique**.

**À modifier :** représenter ce mode dans les événements métier et utiliser la
saison connue ou une requête d'état pour déterminer sa projection chauffage/
refroidissement. Le décodeur ne doit pas inventer cette saison à partir du seul
code 310.

## P3 — La découverte accepte un paquet correspondant sans vérifier son type d'état

**Code :** [scanHelper.ts](../lib/scanHelper.ts), sélection des réponses via `STATE_DECODERS`.

La sonde fournit `*25*21#1*31##` lors de la requête `*#25*31##`, puis un ACK.
Le scanner déclare un contact trouvé, alors que le profil contacts/IR WHO 25
documente les WHAT **31/32**, pas 21.

Il s'agit d'un test de robustesse avec réponse inattendue, pas d'une affirmation
que toutes les passerelles renvoient ce paquet sur leur session de commande.

**Référence :** WHO 25, tables WHAT/WHERE, page 4.

**À modifier :** réutiliser les décodeurs de chaque fonction pour reconnaître
une réponse d'état valide, en complément du contrôle WHO/WHERE. Le scanner doit
appliquer le même vocabulaire que les accessoires qu'il crée.

## Plan de simplification réalisé

1. **Un seul mécanisme de résultat pour UP, DOWN et STOP.** Le traitement
   particulier de `stop()` explique pourquoi certains refus ne parviennent pas
   à son appelant.
2. **Un garde commun pour les requêtes de statut.** Il remplacerait les variantes
   locales et éviterait d'oublier un type d'accessoire.
3. **Une base HAP indépendante des accessoires concrets.** `OwnHapAccessories.ts`
   reste à 970 lignes et contient la base, les configurations et six adaptateurs.
   Le thermostat importe ce module pour accéder à la base. Une extraction de
   `OwnAccessory` et des types partagés réduirait ce couplage.
4. **Des événements de protocole typés pour les modes connus.** Le cas 310 montre
   qu'un message de contrôle valide peut encore disparaître derrière le type
   trop général `diagnostic`.

Les pourcentages temporisés, l'ordre par appareil, la priorité STOP et les
identifiants HAP doivent rester couverts pendant ces changements.

## Références officielles

- [WHO 1 v1.2](https://static.developer.legrand.com/files/2024/05/WHO_1.pdf)
- [WHO 2 v1.0](https://developer.legrand.com/uploads/2019/12/WHO_2.pdf)
- [WHO 4 v2.0.0](https://developer.legrand.com/uploads/2019/12/WHO_4.pdf)
- [WHO 25](https://developer.legrand.com/uploads/2019/12/WHO_25.pdf)

Cette revue distingue conformité des trames, interprétation des états et
politiques du plugin. Elle ne constitue pas une certification de toute la
spécification OpenWebNet.
