# GLPIA — Serveur MCP complet pour GLPI

Serveur MCP (Model Context Protocol) en TypeScript permettant à un agent IA
d'interagir avec GLPI : **lecture** riche, **écriture sécurisée par
confirmation utilisateur** en deux temps, et **événements GLPI** injectés dans
le contexte de l'agent avec **déduplication garantie**.

## Déploiement sur PC local & configuration dans l'UI LibreChat

L'UI de LibreChat (**MCP Settings → +**) n'accepte que des serveurs distants/URL
(**Streamable HTTP** ou **SSE**) — les serveurs `stdio` ne sont ajoutables que
via `librechat.yaml`. GLPIA expose directement ces deux endpoints HTTP :
- Streamable HTTP : `http://<hôte>:8443/mcp`
- SSE : `http://<hôte>:8443/sse`
- Santé : `http://<hôte>:8443/health`

### 1. Lancer GLPIA sur votre PC local

#### Option A — Avec Docker Compose (recommandé si LibreChat tourne en Docker)

```bash
git clone https://forgejo.home.lab/pablo/GLPIA.git
cd GLPIA
cp .env.example .env
# Éditer .env : GLPI_URL, GLPI_VERSION, GLPI_APP_TOKEN, GLPI_USER_TOKEN (et MCP_AUTH_TOKEN optionnel)
docker compose up -d --build
```

#### Option B — En Node.js natif (Node.js ≥ 22.5 requis pour `node:sqlite`)

```bash
git clone https://forgejo.home.lab/pablo/GLPIA.git
cd GLPIA
cp .env.example .env
# Éditer .env (MCP_TRANSPORT=httpStream déjà actif dans .env.example)
npm install
npm run build
npm run start:http
```

### 2. Ajouter GLPIA depuis l'interface UI de LibreChat

Dans LibreChat : **MCP Settings** (panneau latéral) → **+** (**Add MCP**) :

| Champ LibreChat UI | Valeur |
|---|---|
| **Name** | `GLPIA` |
| **Description** | `Serveur MCP GLPI (tickets, suivis, actifs, confirmation 2 temps)` |
| **MCP Server URL** | `http://localhost:8443/mcp` (LibreChat natif) **ou** `http://host.docker.internal:8443/mcp` (LibreChat dans Docker sur Windows/macOS) |
| **Transport** | `Streamable HTTPS` *(ou `SSE` avec `/sse`)* |
| **Authentication** | Voir les 2 modes ci-dessous (`API Key` par utilisateur recommandé, ou `None`) |
| **I trust this application** | Coché → **Create** |

#### Modes d'authentification dans LibreChat UI

1. **Mode recommandé — Chaque utilisateur fournit sa clé GLPI (`user_token`) :**
   - Dans `.env` : renseignez `GLPI_URL`, `GLPI_VERSION` et **`GLPI_APP_TOKEN`** (requis par l'API GLPI), puis laissez `GLPI_USER_TOKEN=` et `MCP_AUTH_TOKEN=` **vides**.
   - Dans LibreChat UI : **Authentication → API Key**, cochez **Each user provides their own key** (ou clé partagée), **Header Format → `Bearer`** *(ou **Custom** `X-GLPI-User-Token`)*.
   - Quand LibreChat demande la clé à l'utilisateur, saisissez le **User-Token GLPI** (visible dans GLPI : *Préférences utilisateur → Clé d'accès distant / API token*).
   - GLPIA isole la session GLPI, le cache de lecture et les confirmations d'écriture en attente par utilisateur.
2. **Mode clé serveur partagée (`GLPI_USER_TOKEN` dans `.env`) :**
   - Renseignez `GLPI_APP_TOKEN` et `GLPI_USER_TOKEN` dans `.env`.
   - Dans LibreChat UI : `None (Auto-detect)` si `MCP_AUTH_TOKEN` est vide, **ou** `API Key` → `Bearer` avec la valeur de `MCP_AUTH_TOKEN` (et optionnellement l'en-tête personnalisé `X-GLPI-User-Token` pour surcharger le compte GLPI).

> **Protection SSRF de LibreChat :** si LibreChat bloque les adresses locales/privées
> (`localhost`, `127.0.0.1`, `host.docker.internal`), vérifiez dans votre `librechat.yaml`
> que `mcpSettings.allowedAddresses` autorise la cible exacte `host:port`, par exemple :
> ```yaml
> mcpSettings:
>   allowedAddresses:
>     - "host.docker.internal:8443"
>     - "localhost:8443"
>     - "127.0.0.1:8443"
> ```

## Architecture

```
Agent IA (client MCP, ex. Hermes)
   │  MCP (tools + resources + notifications)
   ▼
MCP Server (FastMCP TS)
   │  - validation args (Zod)
   │  - approval (human-in-the-loop, 2 phases)
   │  - journalisation / erreurs normalisées
   ▼
GLPI Service Layer          <-- logique métier, agnostique MCP
   ▼
GlpiClient                  <-- SEULE couche qui parle HTTP à GLPI (remplaçable)
   │  GLPI 10 : /apirest.php + SessionToken
   │  GLPI 11 : /api.php/v1 (SessionToken) ou /api.php/v2 (OAuth2)
   ▼
API GLPI

Pipeline événementiel :
GLPI ─▶ Collecteur (polling date_mod) ─▶ EventStore SQLite ─▶ glpi_events_pending
      (webhook optionnel)                                      └─▶ notification MCP
```

### Responsabilités des couches

| Couche | Fichiers | Rôle |
|---|---|---|
| MCP (outils) | `src/mcp/tools.ts` | expose les outils, validation, read-only, écritures stagées |
| Approbation | `src/mcp/approval.ts` | 2 phases : préparation (pending) puis confirmation |
| Description | `src/mcp/describe.ts` | résumés lisibles « avant → après » pour les boîtes de dialogue |
| Ressources | `src/mcp/resources.ts` | tickets/timeline/événements en contexte + notification |
| Service layer | `src/service/service.ts` | logique métier typée (tickets, users, assets…) |
| Résolution des noms | `src/glpi/resolve.ts` | identifiants GLPI → libellés (`users_id` + `users_id_name`), cache dédié |
| Mapper de champs | `src/glpi/searchMap.ts` | noms lisibles → ids numériques via `/listSearchOptions` |
| Client GLPI | `src/glpi/client.ts` | transport HTTP + auth (10/11, Session/OAuth2) + erreurs + cache de lecture |
| Événements | `src/events/*` | store SQLite, collecteur polling, dédup, curseur |

## Résolution des identifiants (contexte lisible)

Toute réponse de lecture garde **l'intégralité des données GLPI** et reçoit en
plus un champ frère suffixé `_name` à côté de chaque identifiant résoluble :

```json
{
  "id": 123,
  "users_id_recipient": 1,
  "users_id_recipient_name": "rdupont (Robin DUPONT)",
  "itilcategories_id": 7,
  "itilcategories_id_name": "Application(s) constructeur > DBS",
  "entities_id": 3,
  "entities_id_name": "CAR LOVERS > PORSCHE ROUEN"
}
```

- Libellé d'un utilisateur : `login (Prénom NOM)` — le login sert à retrouver le
  compte LDAP / l'adresse mail.
- Groupes, entités et catégories ITIL sont résolus par leur nom (chemin complet
  pour entités/catégories) ; les listes déroulantes d'actifs (localisation,
  état, fabricant, type de poste…) également.
- Les colonnes numériques des réponses `search/*` (`"4"`, `"5"`…) sont
  identifiées via `/listSearchOptions` puis résolues de la même façon.
- Les rattachements polymorphes (`items_id` + `itemtype`) ne sont **pas**
  devinés : leur cible dépend du champ voisin.
- Résolution *best effort* : une cible inaccessible est simplement laissée sous
  forme d'identifiant, sans faire échouer la lecture.
- Les boîtes de confirmation affichent aussi les noms (`123 — rdupont (Robin
  DUPONT)`) au lieu d'identifiants nus.

## Cache de lecture

- `GLPI_CACHE_TTL` (secondes, défaut `30`) : une même lecture (même endpoint,
  mêmes paramètres) n'est pas rejouée dans la fenêtre. `0` désactive le cache.
- Couvre les fiches (`Ticket/1`), les sous-éléments (suivis, tâches…), les
  options de recherche et les libellés d'utilisateurs/groupes.
- **Toute écriture vide le cache** : après une confirmation, la lecture suivante
  repart de GLPI (aucune lecture périmée).
- Les objets rendus sont des **copies** : l'enrichissement ne pollue pas le cache.
- Le collecteur d'événements bypasse volontairement le cache (il doit voir
  chaque nouvelle modification) ; il désactive aussi l'enrichissement sur son
  lot de 200 tickets pour ne pas multiplier les appels.

## Sécurité des écritures (principe fondamental)

Aucun outil d'écriture n'appelle GLPI directement. Chaque écriture suit un flux
en **2 temps** :

1. L'agent prépare l'action avec un outil `_plan`
   (`glpi_add_followup_plan`, `glpi_update_ticket_plan`, ...). Le serveur
   **ne modifie rien**, il retourne un `action_id` + un **résumé lisible**
   de ce qui sera envoyé (champ par champ, avant → après).
2. Après validation explicite de l'utilisateur, un seul outil exécute réellement
   l'action : `glpi_confirm_action(action_id)`.

- `glpi_cancel_action(action_id)` abandonne sans rien modifier.
- Une action en attente **expire** (TTL configurable) si non confirmée.
- Même si un LLM appelait un outil `_plan` « en direct », il ne produirait
  qu'une action en attente — jamais une mutation silencieuse.
- `glpi_pending_actions` liste les actions en attente.
- Mode lecture seule : `GLPI_READONLY=true` désactive toutes les écritures.

## Événements & déduplication

- **Collecteur** : polling de `date_mod` (curseur persistant + fenêtre glissante
  pour tolérer les écritures simultanées). Brique remplaçable par un Webhook
  GLPI 11 sans changer le reste (mêmes événements, même dédup).
- **Empreinte** sha256 `(itemtype, items_id, recordKey, occurred_at, type)`.
  `INSERT OR IGNORE` garanti : jamais deux fois le même événement, même après
  redémarrage (store SQLite persistant).
- **Consommation** : l'agent lit `glpi_events_pending`, présente l'activité,
  puis marque les événements consommés via `glpi_events_consume`.
- **Notification** : quand de nouveaux événements arrivent, le serveur émet
  `notifications/resources/updated` sur `glpi://events/pending` pour les
  clients abonnés, afin d'injecter l'info dans le contexte de l'agent.

## Configuration (fichier `.env`, voir `.env.example`)

```
GLPI_URL=                 # ex. https://glpi.lsgroup.fr (sans / final)
GLPI_VERSION=10           # 10 (apirest.php) ou 11 (api.php/v1 ou v2)
GLPI_APP_TOKEN=           # App-Token (Configuration > Générale > API)
GLPI_USER_TOKEN=          # User-Token (ou GLPI_USERNAME + GLPI_PASSWORD)
GLPI_API_V2=false         # true pour GLPI 11 /api.php/v2 (OAuth2)
GLPI_OAUTH_CLIENT_ID=     # si API v2
GLPI_OAUTH_CLIENT_SECRET= #
GLPI_VERIFY_TLS=false     # false pour un GLPI intranet à CA privée
MCP_TRANSPORT=stdio       # stdio ou httpStream
GLPI_EVENT_POLL_INTERVAL=15
GLPI_PENDING_TTL=300
GLPI_CACHE_TTL=30          # TTL du cache de lecture (s), 0 = désactivé
GLPI_READONLY=false
```

> Note TLS : `GLPI_VERIFY_TLS=false` utilise un `Agent` `undici` dédié sur `GlpiClient` pour accepter les certificats autosignés / CA internes sans désactiver TLS globalement.

## Développement

```bash
npm install
npm run build          # tsc -> dist/
npm run dev            # démarre en stdio via tsx
npm test               # tests unitaires (store, approval, collector, résolution, cache)
node test/smoke.mjs    # handshake MCP + outils enregistrés
node test/integration.mjs  # flux écriture 2 temps vs faux GLPI
```

## Exemples d'outils

Lecture (immédiats, `readOnlyHint`) :
`glpi_search_tickets`, `glpi_get_ticket`, `glpi_get_ticket_timeline`,
`glpi_get_ticket_followups`, `glpi_get_ticket_tasks`, `glpi_get_ticket_solutions`,
`glpi_get_ticket_history`, `glpi_search_users`, `glpi_get_user`,
`glpi_search_assets`, `glpi_get_asset_info`, `glpi_get_user_consumables`,
`glpi_search_groups`, `glpi_search_entities`,
`glpi_search_categories`, `glpi_events_pending`

`glpi_get_user_consumables(user_id, include_devices=true)` retourne les consommables
**donnés** à un utilisateur par l'attribution native de GLPI (« Donné à » =
`Consumable.items_id` + `itemtype`), y compris ceux remis aux postes qui lui sont
affectés. Les commentaires des informations financières et administratives des lots
ne sont ni lus ni remontés.

Écriture (2 temps, confirmation requise) :
`glpi_create_ticket_plan`, `glpi_update_ticket_plan`, `glpi_add_followup_plan`,
`glpi_add_solution_plan`, `glpi_assign_ticket_plan` +
`glpi_confirm_action` / `glpi_cancel_action` / `glpi_pending_actions`

## Étapes suivantes possibles

- Webhook natif GLPI 11 (latence faible) en plus du polling.
- Routage multi-agents par ticket/groupe (tag `agent` dans l'EventStore).
- Regroupement temporel des changements proches (anti-bruit).
- Upload de documents via `Document` (flux multipart à brancher).
- Montée de version wrapper : la `GlpiClient` est isolée derrière une
  interface, remplaçable par un SDK tiers (ex. + OAuth2 GLPI 11 v2).
