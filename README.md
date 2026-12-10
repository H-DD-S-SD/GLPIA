# GLPIA — Serveur MCP personnalisable pour GLPI (10 & 11)

Serveur [Model Context Protocol (MCP)](https://modelcontextprotocol.io) dédié à l'ITSM **GLPI** (REST v10 `/apirest.php` et v11 `/api.php/v1`), conçu pour être directement consommable par un LLM (**toutes les sorties sont normalisées en champs nommés avec libellés humains + identifiants, sans clés numériques brutes ni HTML**) et sécurisé par défaut (**lecture seule par défaut**, **écriture en 2 temps `plan → confirm`**).

L'accès HTTP et la couche métier GLPI sont découplés dans le paquet indépendant **[`@pablo/glpi-api`](https://forgejo.home.lab/pablo/glpi-api)** :
- `pablo/glpi-api` : client REST, session, cache, élévation profil/entité, recherche dynamique, normalisation LLM.
- `pablo/GLPIA` : serveur MCP (`stdio` et `httpStream`/SSE), approbation en 2 temps, isolation multi-utilisateur LibreChat, collecte d'événements SQLite dédupliqués, ressources MCP et configuration complète.

## Installation rapide (`install.sh`)

Prérequis : **Node.js >= 22.5.0** (module natif `node:sqlite`).

```bash
git clone https://forgejo.home.lab/pablo/GLPIA.git
cd GLPIA
./install.sh
```

Mode non-interactif (CI / script / serveur) :

```bash
./install.sh --non-interactive \
  --glpi-url https://glpi.exemple.fr \
  --glpi-version 11 \
  --app-token "$GLPI_APP_TOKEN" \
  --user-token "$GLPI_USER_TOKEN" \
  --transport httpStream --host 127.0.0.1 --port 8443 \
  --readonly true
```

Le script vérifie Node >= 22.5, configure `.npmrc` et `NODE_EXTRA_CA_CERTS` (pour `@pablo/glpi-api`), installe les dépendances, compile TypeScript, génère `.env` (permissions `600`) et valide la configuration effective via `node dist/index.js --print-config`.

## Démarrage & options CLI

```bash
# Stdio (Claude Desktop, Hermes, Cursor...)
npm start

# HTTP Stream / SSE (LibreChat, Docker, réseau)
npm run start:http

# Afficher la configuration effective (sans aucun secret)
node dist/index.js --print-config

# Surcharger des paramètres au lancement
node dist/index.js --http --host 127.0.0.1 --port 8443 --readwrite --tool-groups read,write,approval
```

## Personnalisation (`.env`)

Voir [`.env.example`](.env.example) pour la liste complète des paramètres exportés :
- **Client GLPI** : `GLPI_URL`, `GLPI_VERSION`, `GLPI_API_PREFIX`, `GLPI_APP_TOKEN`, `GLPI_USER_TOKEN`, `GLPI_USER_TOKEN_FROM_HEADER`, `GLPI_USERNAME`, `GLPI_PASSWORD`, `GLPI_VERIFY_TLS`, `GLPI_TIMEOUT_MS`, `GLPI_AUTO_ELEVATE_PROFILE`, `GLPI_PROFILE_PREFERENCE`, `GLPI_ACTIVE_ENTITY_ID`, `GLPI_ACTIVE_ENTITY_RECURSIVE`, `GLPI_CACHE_TTL`, `GLPI_CACHE_MAX_ENTRIES`.
- **Sorties LLM** : `GLPI_NAME_CACHE_TTL`, `GLPI_STRIP_HTML`, `GLPI_INCLUDE_RAW`, `GLPI_DEFAULT_LIMIT`, `GLPI_MAX_LIMIT`.
- **Sécurité & écritures** : `GLPI_READONLY` (`true` par défaut), `GLPI_HIDE_WRITE_TOOLS_IN_READONLY`, `GLPI_PENDING_TTL`, `GLPI_DEFAULT_FOLLOWUP_PRIVATE`.
- **Serveur MCP** : `MCP_SERVER_NAME`, `MCP_INSTRUCTIONS`, `MCP_TRANSPORT`, `MCP_HTTP_HOST` (`127.0.0.1` par défaut), `MCP_HTTP_PORT`, `MCP_HTTP_ENDPOINT`, `MCP_HTTP_STATELESS`, `MCP_AUTH_TOKEN`, `MCP_MAX_SCOPES`, `MCP_ENABLED_TOOL_GROUPS`, `MCP_DISABLED_TOOLS`, `MCP_EXPOSE_RESOURCES`.
- **Événements & logs** : `GLPI_DATA_DIR`, `GLPI_EVENT_POLL_INTERVAL`, `GLPI_EVENT_LOOKBACK`, `GLPI_EVENT_POLL_LIMIT`, `GLPI_EVENT_PRUNE_DAYS`, `LOG_LEVEL`.

## Outils MCP exposés (31 outils)

### Lecture (20 outils — groupe `read`)
| Outil | Rôle |
| --- | --- |
| `glpi_get_instance_info` | Diagnostic instance GLPI, session active, compteurs et `mcp_config` sans secrets |
| `glpi_search_tickets` | Recherche multicritère de tickets (statuts/types par code ou nom, dates, groupes, entité, catégorie) |
| `glpi_get_ticket` | Fiche complète d'un ticket (description texte clair, acteurs & groupes résolus, libellés) |
| `glpi_get_ticket_timeline` | Timeline chronologique unifiée (suivis, tâches, solutions, documents, validations) |
| `glpi_get_ticket_followups` | Suivis et notes privées d'un ticket |
| `glpi_get_ticket_tasks` | Tâches d'un ticket (état, technicien/groupe, durée, contenu) |
| `glpi_get_ticket_solutions` | Solutions d'un ticket (statut d'approbation, approbateur, contenu) |
| `glpi_get_ticket_documents` | Documents / pièces jointes liés à un ticket |
| `glpi_get_ticket_validations` | Demandes d'approbation (`TicketValidation`) d'un ticket |
| `glpi_get_ticket_history` | Journal d'audit décodé (action, champ, valeurs avant/après annotées) |
| `glpi_search_users` | Recherche utilisateurs par login, prénom, nom ou email |
| `glpi_get_user` | Fiche utilisateur normalisée (emails, téléphones, auth/LDAP, profil/entité/lieu) |
| `glpi_search_groups` | Recherche groupes GLPI avec rôles |
| `glpi_get_group` | Fiche détaillée d'un groupe GLPI |
| `glpi_search_entities` | Recherche entités GLPI (avec IDs garantis dont `0`) |
| `glpi_search_categories` | Recherche catégories ITIL |
| `glpi_search_assets` | Recherche matériel (Computer, Monitor, Printer, Phone, Peripheral, NetworkEquipment, Software) |
| `glpi_get_computer` | Fiche complète d'un poste informatique |
| `glpi_get_asset_info` | Vue synthétique d'un poste par serial/inventaire/nom + utilisateur + périphériques + consommables |
| `glpi_get_user_consumables` | Consommables attribués à un utilisateur (directs + via ses postes) |

### Écriture sécurisée en 2 temps (6 outils — groupe `write`, exige `GLPI_READONLY=false`)
| Outil | Rôle |
| --- | --- |
| `glpi_create_ticket_plan` | Prépare la création d'un ticket |
| `glpi_update_ticket_plan` | Prépare la modification d'un ticket (diff avant → après) |
| `glpi_add_followup_plan` | Prépare un suivi public ou une note privée |
| `glpi_add_task_plan` | Prépare une tâche (`TicketTask`) |
| `glpi_add_solution_plan` | Prépare une solution (`ITILSolution`) + clôture optionnelle |
| `glpi_assign_ticket_plan` | Prépare l'assignation utilisateurs/groupes (`assignee`, `requester`, `observer`) |

### Approbation (3 outils — groupe `approval`)
- `glpi_pending_actions` : liste les actions préparées en attente.
- `glpi_confirm_action` : exécute une action préparée (`pending_id`) après validation humaine.
- `glpi_cancel_action` : annule une action préparée sans appeler GLPI.

### Événements (2 outils — groupe `events`)
- `glpi_events_pending` : liste les événements non consommés détectés par polling.
- `glpi_events_consume` : marque des IDs d'événements comme consommés.

### Ressources MCP (`MCP_EXPOSE_RESOURCES=true`)
- `glpi://config` : configuration effective du serveur MCP (sans secrets).
- `glpi://tickets/{id}` : fiche normalisée d'un ticket.
- `glpi://tickets/{id}/timeline` : timeline chronologique d'un ticket.
- `glpi://events/pending` : événements en attente.

## Tests

```bash
npm run typecheck
npm run build
npm test
npm run smoke
npm run test:integration
npm run test:http
```
