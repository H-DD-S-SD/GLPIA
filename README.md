# GLPIA — Serveur MCP multi-utilisateur pour GLPI (10 & 11)

Dépôt public : <https://github.com/H-DD-S-SD/GLPIA> (miroir homelab : `forgejo.home.lab/pablo/GLPIA`).

Serveur [Model Context Protocol (MCP)](https://modelcontextprotocol.io) dédié à l'ITSM **GLPI** (REST v10 `/apirest.php` et v11 `/api.php/v1`), conçu pour être directement consommable par un LLM (**sorties normalisées en champs nommés avec libellés humains + identifiants, sans clés numériques brutes ni HTML**) et sécurisé par défaut (**multi-utilisateur strict sans compte de service**, **lecture seule globale par défaut**, **option lecture seule côté frontend**, **écriture en 2 temps `plan → confirm`**).

L'accès HTTP et la couche métier GLPI sont découplés dans le paquet indépendant **[`@pablo/glpi-api`](https://github.com/H-DD-S-SD/glpi-api)** (`v0.2.1`) :
- `pablo/glpi-api` : client REST, session, cache, élévation profil/entité, recherche dynamique, normalisation LLM, couverture complète tickets / KB / problèmes / changements / parc / référentiels.
- `pablo/GLPIA` : serveur MCP (`httpStream`/SSE par défaut et `stdio`), isolation multi-utilisateur stricte par `user_token` (sessions, caches et files d'approbation isolés avec éviction LRU + TTL d'inactivité), durcissement lecture seule côté frontend, approbation en 2 temps et ressources MCP.

Endpoints HTTP exposés :
- Streamable HTTP : `http://<hôte>:8443/mcp`
- SSE : `http://<hôte>:8443/sse`
- Santé : `http://<hôte>:8443/health`

## Architecture multi-utilisateur (zéro `user_token` dans `.env`)

**GLPIA ne stocke aucun `user_token` ni compte de service dans `.env`.**

1. Le serveur ne configure que `GLPI_URL`, `GLPI_VERSION` et `GLPI_APP_TOKEN` (le client API de l'instance GLPI).
2. Chaque utilisateur saisit **sa propre clé API personnelle GLPI** (*GLPI > Préférences > Accès distant > Clé API*) dans le frontend MCP (ex. LibreChat `customUserVars`).
3. Le frontend transmet la clé sur chaque requête HTTP via :
   - `Authorization: Bearer <user_token>` (ou `user_token <user_token>` / `X-API-Key`) quand `MCP_AUTH_TOKEN` est vide ;
   - ou `X-GLPI-User-Token: <user_token>` / `User-Token: <user_token>` (toujours acceptés, y compris quand `MCP_AUTH_TOKEN` protège l'endpoint).
4. Sans `user_token`, la découverte MCP (`initialize`, `tools/list`, `glpi://config`, `glpi_get_instance_info`) fonctionne normalement, et tout appel à des données GLPI renvoie une erreur explicite `MISSING_USER_TOKEN` (`401`).
5. Chaque utilisateur dispose de son propre `GlpiClient`, de sa session GLPI (`session_token` soumis exactement à ses droits GLPI), de son cache de lecture et de sa file d'approbation `*_plan`, nettoyés automatiquement après `MCP_SCOPE_IDLE_TTL` secondes d'inactivité (`killSession`).

### Option lecture seule côté frontend

En complément du verrou global `GLPI_READONLY`, le frontend peut durcir une connexion ou un connecteur en lecture seule :
- **En-tête HTTP** : `X-GLPI-Readonly: true` (ou `1` / `yes` / `on`)
- **Paramètre d'URL** : `/mcp?readonly=true`

Ce paramètre peut **uniquement durcir** vers la lecture seule (il ne peut jamais affaiblir un serveur démarré avec `GLPI_READONLY=true`).

### Exemple LibreChat (`librechat.yaml`)

```yaml
mcpServers:
  glpi:
    type: streamable-http
    url: http://127.0.0.1:8443/mcp
    headers:
      Authorization: "Bearer {{GLPI_API_KEY}}"
    customUserVars:
      GLPI_API_KEY:
        title: "Clé API personnelle GLPI"
        description: "GLPI > Préférences > Accès distant > Clé API"

  # Optionnel : second connecteur forcé en lecture seule côté frontend
  glpi-readonly:
    type: streamable-http
    url: http://127.0.0.1:8443/mcp?readonly=true
    headers:
      Authorization: "Bearer {{GLPI_API_KEY}}"
      X-GLPI-Readonly: "true"
    customUserVars:
      GLPI_API_KEY:
        title: "Clé API personnelle GLPI (lecture seule)"
```

## Déploiement

### Option A — Archive autonome `.tar.gz` (serveurs **sans VPN homelab**, Docker ou Node.js)

Les releases (GitHub et Forgejo) publient une archive autonome **`glpia-v<version>-standalone.tar.gz`** (et son `.sha256`) qui **embarque `@pablo/glpi-api` et `@pablo/forgejo-updater` dans `./vendor/*.tgz`**, avec `Dockerfile`, `compose.yaml`, `install.sh`, `package.json` et `package-lock.json` prêts à l'emploi — **aucun accès à `forgejo.home.lab` ni au VPN homelab n'est nécessaire** sur le serveur cible.

```bash
tar -xzf glpia-v0.4.2-standalone.tar.gz
cd glpia-0.4.2

# Déploiement Docker Compose (recommandé, aucun Node.js local requis)
./install.sh --docker
# ou manuellement :
cp .env.example .env   # renseigner GLPI_URL, GLPI_VERSION, GLPI_APP_TOKEN
docker compose up -d --build

# Ou en Node.js natif (Node.js >= 22.5.0)
./install.sh
npm run start:http
```

Pour générer cette archive manuellement depuis un clone homelab : `npm run bundle` (sortie dans `release/`).

### Option B — Docker Compose depuis un clone Git

```bash
git clone https://github.com/H-DD-S-SD/GLPIA.git
cd GLPIA
./install.sh --docker
```

Build manuel :

```bash
cp .env.example .env
docker compose up -d --build
```

Points importants Docker :
- `compose.yaml` lie le port sur `127.0.0.1:${MCP_HTTP_PORT:-8443}` par défaut (`MCP_HTTP_BIND=127.0.0.1`). Pour exposer sur le LAN ou vers un autre conteneur (`host.docker.internal`), définir `MCP_HTTP_BIND=0.0.0.0` dans `.env` (ou `--bind 0.0.0.0`).
- Les données SQLite sont persistées dans le volume Docker `glpia_data` (`/app/data`).
- Le `HEALTHCHECK` intégré sonde `http://127.0.0.1:8443/health`.

> **LibreChat en Docker / Protection SSRF :** utilisez `http://host.docker.internal:8443/mcp` si LibreChat tourne dans Docker, et autorisez la cible dans `librechat.yaml` (`mcpSettings.allowedAddresses: ["host.docker.internal:8443", "localhost:8443", "127.0.0.1:8443"]`).

### Option C — Node.js natif (`install.sh`)

Prérequis : **Node.js >= 22.5.0** (module natif `node:sqlite`).

```bash
git clone https://github.com/H-DD-S-SD/GLPIA.git
cd GLPIA
./install.sh
```

Mode non-interactif (CI / script / serveur, compatible `--docker` ou natif) :

```bash
./install.sh --non-interactive \
  --glpi-url https://glpi.exemple.fr \
  --glpi-version 11 \
  --app-token "$GLPI_APP_TOKEN" \
  --transport httpStream --host 127.0.0.1 --port 8443 \
  --readonly true
```

## Démarrage, mise à jour & options CLI

```bash
# HTTP Stream / SSE multi-utilisateur (défaut)
npm start
# ou explicitement :
npm run start:http

# Transport stdio (CLI local / inspection)
node dist/index.js --stdio

# Afficher la configuration effective (sans aucun secret)
node dist/index.js --print-config

# Construire l'archive autonome .tar.gz (+ .sha256) embarquant @pablo/glpi-api
npm run bundle

# Vérifier / appliquer une mise à jour depuis les releases Forgejo (--forgejo-url / FORGEJO_URL)
node dist/index.js --update --check
node dist/index.js --update

# Surcharger des paramètres au lancement
node dist/index.js --http --host 127.0.0.1 --port 8443 --readwrite --tool-groups read,write,approval
```

## Dépannage — « le paramètre app_token est manquant »

GLPI renvoie `ERROR_APP_TOKEN_PARAMETERS_MISSING` quand la requête ne porte aucun en-tête `App-Token` : c'est **toujours** que `GLPI_APP_TOKEN` est vide au démarrage du processus GLPIA (pas un problème de clé utilisateur).

1. Contrôler la valeur chargée, jamais le `.env` sur disque :
   ```bash
   # Docker
   docker compose exec glpia node dist/index.js --print-config   # "has_app_token": true attendu
   # Node natif
   node dist/index.js --print-config
   ```
2. **Docker** : après édition du `.env`, recréer le conteneur — `docker compose restart` ne recharge pas `env_file` :
   ```bash
   docker compose up -d --force-recreate
   ```
3. **Node natif** : redémarrer le service (`systemctl --user restart glpia.service`).
4. `--app-token` passé à `install.sh` alors qu'un `.env` existait : le flag est ignoré (`.env` conservé) — utiliser `--force-env` ou éditer `.env`.

Depuis GLPIA 0.4.2, l'outil en échec renvoie un diagnostic `GLPI_APP_TOKEN_MISSING` / `GLPI_APP_TOKEN_INVALID` avec ces étapes, et le serveur journalise un avertissement au démarrage si le jeton est absent.

## Personnalisation (`.env`)

Voir [`.env.example`](.env.example) pour la liste complète des paramètres :
- **Client GLPI** : `GLPI_URL`, `GLPI_VERSION`, `GLPI_API_PREFIX`, `GLPI_APP_TOKEN`, `GLPI_VERIFY_TLS`, `GLPI_TIMEOUT_MS`, `GLPI_AUTO_ELEVATE_PROFILE`, `GLPI_PROFILE_PREFERENCE`, `GLPI_ACTIVE_ENTITY_ID`, `GLPI_ACTIVE_ENTITY_RECURSIVE`, `GLPI_CACHE_TTL`, `GLPI_CACHE_MAX_ENTRIES`.
- **Sorties LLM** : `GLPI_NAME_CACHE_TTL`, `GLPI_STRIP_HTML`, `GLPI_INCLUDE_RAW`, `GLPI_DEFAULT_LIMIT`, `GLPI_MAX_LIMIT`.
- **Périmètre applicatif** : `GLPI_DEFAULT_CATEGORY_ID` (ID de catégorie ITIL pour `scope:"app"` et le preset `app` ; vide = non configuré, `scope` renvoie alors `INVALID_INPUT`).
- **Sécurité & écritures** : `GLPI_READONLY` (`true` par défaut), `GLPI_HIDE_WRITE_TOOLS_IN_READONLY`, `GLPI_PENDING_TTL`, `GLPI_DEFAULT_FOLLOWUP_PRIVATE`.
- **Serveur MCP** : `MCP_SERVER_NAME`, `MCP_INSTRUCTIONS`, `MCP_TRANSPORT` (`httpStream` par défaut), `MCP_HTTP_HOST` (`127.0.0.1` par défaut), `MCP_HTTP_BIND` (`127.0.0.1` pour Docker Compose), `MCP_HTTP_PORT`, `MCP_HTTP_ENDPOINT`, `MCP_HTTP_STATELESS`, `MCP_AUTH_TOKEN`, `MCP_MAX_SCOPES` (`200`), `MCP_SCOPE_IDLE_TTL` (`1800`s), `MCP_ENABLED_TOOL_GROUPS`, `MCP_DISABLED_TOOLS`, `MCP_EXPOSE_RESOURCES`.
- **Événements & logs** : `GLPI_DATA_DIR`, `GLPI_EVENT_POLL_INTERVAL` (`0`), `GLPI_EVENT_LOOKBACK`, `GLPI_EVENT_POLL_LIMIT`, `GLPI_EVENT_PRUNE_DAYS`, `LOG_LEVEL`.

## Outils MCP exposés (57 outils — 100 % de `@pablo/glpi-api`)

### Lecture (35 outils — groupe `read`)
| Outil | Rôle |
| --- | --- |
| `glpi_get_instance_info` | Diagnostic instance GLPI, session active, compteurs, mode lecture seule effectif et `mcp_config` sans secrets |
| `glpi_whoami` | Identité GLPI complète de l'utilisateur courant (profil actif, profils, entités) + `can_write`, `readonly`, `readonly_source`, `write_entity` |
| `glpi_search_tickets` | Recherche multicritère de tickets (statuts/types par code ou nom, `mine`: requester/assignee/observer/any (any = OR des trois rôles), `statuses` accepte `open` (1-4) / `closed` (5-6), dates, groupes, entité, catégorie). `query_in`: `title` (défaut) / `description` / `both` (OR) ; `scope:"app"` restreint à `GLPI_DEFAULT_CATEGORY_ID` ; pagination `limit`/`offset` avec `count`, `total`, `has_more` ; `compact`, `enrich`, `include_content` pour économiser tokens/appels ; tri par défaut `date_mod DESC` |
| `glpi_get_ticket` | Fiche complète d'un ticket (description texte clair, acteurs & groupes résolus, libellés) |
| `glpi_get_ticket_timeline` | Timeline chronologique unifiée (suivis, tâches, solutions, documents, validations) |
| `glpi_get_ticket_followups` | Suivis et notes privées d'un ticket |
| `glpi_get_ticket_tasks` | Tâches d'un ticket (état, technicien/groupe, durée, contenu) |
| `glpi_get_ticket_solutions` | Solutions d'un ticket (statut d'approbation, approbateur, contenu) |
| `glpi_get_ticket_documents` | Documents / pièces jointes liés à un ticket |
| `glpi_get_ticket_validations` | Demandes d'approbation (`TicketValidation`) d'un ticket |
| `glpi_get_ticket_history` | Journal d'audit décodé (action, champ, valeurs avant/après annotées) |
| `glpi_get_ticket_linked_items` | Équipements/actifs (`Item_Ticket`) liés à un ticket |
| `glpi_get_ticket_links` | Relations ticket-à-ticket (`Ticket_Ticket` : lié, doublon, parent, enfant) |
| `glpi_search_knowbase` | Recherche dans la base de connaissances (`KnowbaseItem`) |
| `glpi_get_knowbase_item` | Lecture d'un article complet de la base de connaissances |
| `glpi_search_problems` | Recherche de problèmes ITIL (`Problem`) |
| `glpi_get_problem` | Fiche détaillée d'un problème ITIL |
| `glpi_search_changes` | Recherche de changements ITIL (`Change`) |
| `glpi_get_change` | Fiche détaillée d'un changement ITIL |
| `glpi_search_users` | Recherche utilisateurs par login, prénom, nom ou email |
| `glpi_get_user` | Fiche utilisateur normalisée (emails, téléphones, auth/LDAP, profil/entité/lieu) |
| `glpi_search_groups` | Recherche groupes GLPI avec rôles |
| `glpi_get_group` | Fiche détaillée d'un groupe GLPI |
| `glpi_search_entities` | Recherche entités GLPI (avec IDs garantis dont `0`) |
| `glpi_search_categories` | Recherche catégories ITIL |
| `glpi_search_locations` | Recherche lieux / sites GLPI (`Location`) |
| `glpi_search_suppliers` | Recherche fournisseurs (`Supplier`) |
| `glpi_search_contracts` | Recherche contrats (`Contract`) |
| `glpi_search_assets` | Recherche matériel (Computer, Monitor, NetworkEquipment, Printer, Phone, Peripheral, Software, Rack, Enclosure, PDU, Cluster, Appliance) |
| `glpi_get_asset` | Fiche générique normalisée d'un équipement par `itemtype` et `id` |
| `glpi_get_computer` | Fiche complète d'un poste informatique |
| `glpi_get_computer_software` | Logiciels et versions installés sur un poste informatique |
| `glpi_get_asset_info` | Vue synthétique d'un poste par serial/inventaire/nom + utilisateur + périphériques + consommables |
| `glpi_get_user_consumables` | Consommables attribués à un utilisateur (directs + via ses postes) |
| `glpi_get_search_fields` | Découverte des options de recherche (`listSearchOptions`) d'un itemtype GLPI ; `query` filtre, `compact:true` réduit à `{id,name,field}` |

### Écriture sécurisée en 2 temps (17 outils — groupe `write`, exige écriture autorisée)
| Outil | Rôle |
| --- | --- |
| `glpi_create_ticket_plan` | Prépare la création d'un ticket. `preset:"app"` = incident, priorité normale, entité 0, catégorie `GLPI_DEFAULT_CATEGORY_ID`, demandeur = utilisateur courant (surchargeable). `requester_query` (nom/login) résout le demandeur via `glpi_search_users` ; ambigu ou introuvable → `INVALID_INPUT` |
| `glpi_update_ticket_plan` | Prépare la modification d'un ticket (diff avant → après) |
| `glpi_add_followup_plan` | Prépare un suivi public ou une note privée |
| `glpi_update_followup_plan` | Prépare la modification d'un suivi existant |
| `glpi_add_task_plan` | Prépare une tâche (`TicketTask`) |
| `glpi_update_task_plan` | Prépare la modification d'une tâche existante |
| `glpi_add_solution_plan` | Prépare une solution (`ITILSolution`) + clôture optionnelle |
| `glpi_resolve_ticket_plan` | Prépare la résolution complète en un seul plan/confirmation : solution + statut cible (défaut résolu, `status:6` pour clore) + suivi optionnel ; refuse un ticket clos ; le résultat détaille chaque effet réussi/en échec |
| `glpi_add_validation_plan` | Prépare une demande d'approbation (`TicketValidation`) |
| `glpi_update_validation_plan` | Prépare la réponse à une demande d'approbation (accord/refus/commentaire) |
| `glpi_assign_ticket_plan` | Prépare l'assignation utilisateurs/groupes (`assignee`, `requester`, `observer`) |
| `glpi_unassign_ticket_plan` | Prépare le retrait d'utilisateurs/groupes d'un ticket |
| `glpi_link_ticket_item_plan` | Prépare la liaison d'un équipement (`Item_Ticket`) à un ticket |
| `glpi_unlink_ticket_item_plan` | Prépare la suppression d'une liaison équipement-ticket |
| `glpi_link_tickets_plan` | Prépare un lien entre deux tickets (lié, doublon, parent, enfant) |
| `glpi_upload_ticket_document_plan` | Prépare l'envoi et l'attachement d'un document (`base64`) à un ticket |
| `glpi_delete_ticket_plan` | Prépare la mise à la corbeille ou la purge définitive d'un ticket |

### Approbation (3 outils — groupe `approval`)
- `glpi_pending_actions` : liste les actions préparées en attente pour la session courante.
- `glpi_confirm_action` : exécute une action préparée (`pending_id`), ou plusieurs déjà en attente (`pending_ids`, libellé `pending_id` OU `pending_ids`). Réponse groupée compacte par défaut (`verbose:true` pour le détail). Codes d'erreur distincts `PENDING_NOT_FOUND`, `PENDING_EXPIRED`, `PENDING_ALREADY_USED`.
- `glpi_cancel_action` : annule une action préparée sans appeler GLPI ; en cas de refus renvoie `{cancelled:false, reason}`.

### Événements (2 outils — groupe `events`)
- `glpi_events_pending` : liste les événements non consommés en base SQLite (alimentés par le collecteur de polling `GLPI_EVENT_POLL_INTERVAL > 0` ; vide par défaut).
- `glpi_events_consume` : marque des IDs d'événements comme consommés.

### Ressources MCP (`MCP_EXPOSE_RESOURCES=true`)
- `glpi://config` : configuration effective du serveur MCP (sans secrets).
- `glpi://tickets/{id}` : fiche normalisée d'un ticket (avec `user_token` utilisateur).
- `glpi://tickets/{id}/timeline` : timeline chronologique d'un ticket (avec `user_token` utilisateur).
- `glpi://events/pending` : événements en attente.

## Format des erreurs (unifié pour les agents MCP)

Toutes les erreurs d'outil — y compris les erreurs de paramètres (validation du schéma) — arrivent dans **la même enveloppe** MCP : résultat `isError: true` et texte JSON avec exactement les clés :

```json
{ "error": "INVALID_INPUT", "status": null, "message": "…", "details": null }
```

- `error` : `INVALID_INPUT` (paramètres invalides, dates/statuts inconnus, valeurs contradictoires), `PENDING_NOT_FOUND` / `PENDING_EXPIRED` / `PENDING_ALREADY_USED`, `READ_ONLY`, ou un code GLPI (`GLPI_APP_TOKEN_INVALID`, …).
- `status` : code HTTP GLPI quand applicable, sinon `null`. `details` : détail GLPI brut ou `null`.
- Seules exceptions **protocolaires** (pas des erreurs d'outil) : outil inconnu (`-32601`), erreur serveur interne.
- Les appels nominaux ne portent pas `isError`.

## Tests

```bash
npm run typecheck
npm run build
npm test
npm run smoke
npm run test:integration
npm run test:http
```
