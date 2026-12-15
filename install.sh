#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# GLPIA — Script d'installation et de configuration du serveur MCP GLPI
# Architecture multi-utilisateur : aucun user_token n'est stocké dans .env
# (chaque utilisateur fournit sa propre clé API GLPI depuis le frontend MCP).
#
# Usage interactif :
#   ./install.sh
#
# Usage non-interactif (CI / automation / déploiement) :
#   ./install.sh --non-interactive \
#     --glpi-url https://glpi.exemple.fr \
#     --glpi-version 11 \
#     --app-token "$GLPI_APP_TOKEN" \
#     --transport httpStream --host 127.0.0.1 --port 8443 \
#     --readonly true
# ==============================================================================

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

NON_INTERACTIVE=false
USE_DOCKER=false
SKIP_INSTALL=false
SKIP_CHECK=false
FORCE_ENV=false
CA_CERT="${NODE_EXTRA_CA_CERTS:-}"
NPM_REGISTRY=""

CFG_GLPI_URL="${GLPI_URL:-}"
CFG_GLPI_VERSION="${GLPI_VERSION:-11}"
CFG_APP_TOKEN="${GLPI_APP_TOKEN:-}"
CFG_VERIFY_TLS="${GLPI_VERIFY_TLS:-false}"
CFG_READONLY="${GLPI_READONLY:-true}"
CFG_HIDE_WRITE="${GLPI_HIDE_WRITE_TOOLS_IN_READONLY:-false}"
CFG_STRIP_HTML="${GLPI_STRIP_HTML:-true}"
CFG_TRANSPORT="${MCP_TRANSPORT:-httpStream}"
CFG_HTTP_HOST="${MCP_HTTP_HOST:-127.0.0.1}"
CFG_HTTP_BIND="${MCP_HTTP_BIND:-}"
CFG_HTTP_PORT="${MCP_HTTP_PORT:-8443}"
CFG_HTTP_ENDPOINT="${MCP_HTTP_ENDPOINT:-/mcp}"
CFG_AUTH_TOKEN="${MCP_AUTH_TOKEN:-}"
CFG_SCOPE_IDLE_TTL="${MCP_SCOPE_IDLE_TTL:-1800}"
CFG_TOOL_GROUPS="${MCP_ENABLED_TOOL_GROUPS:-read,write,events,approval}"
CFG_DATA_DIR="${GLPI_DATA_DIR:-./data}"

usage() {
  cat <<'EOF'
Installation et configuration du serveur MCP multi-utilisateur GLPIA.
Aucun user_token ni compte de service n'est stocké dans .env : chaque utilisateur
fournit sa clé API GLPI personnelle dans les en-têtes du frontend MCP.

Options :
  --docker                   Déploie via Docker Compose (aucun Node.js local requis)
  --non-interactive          Ne pose aucune question (utilise les flags / variables d'env)
  --force-env                Écrase un fichier .env existant (sauvegarde .env.bak)
  --skip-install             Ne relance pas npm install / npm run build
  --skip-check               Ne lance pas la vérification post-install (--print-config)
  --ca-cert <chemin>         Certificat CA PEM pour le registre npm privé (NODE_EXTRA_CA_CERTS)
  --registry <url>           Registre npm optionnel pour @pablo (défaut: vide — dépendances GitHub)

Paramètres de configuration (.env) :
  --glpi-url <url>           URL de l'instance GLPI (ex. https://glpi.exemple.fr)
  --glpi-version <10|11>     Version API GLPI (10=/apirest.php, 11=/api.php/v1 ; défaut: 11)
  --app-token <token>        GLPI App-Token (Client API de l'instance GLPI)
  --verify-tls <true|false>  Vérifier le certificat TLS de GLPI (défaut: false)
  --readonly <true|false>    Mode lecture seule global (défaut: true)
  --hide-write <true|false>  Masquer les outils d'écriture en mode lecture seule
  --strip-html <true|false>  Convertir le HTML GLPI en texte clair (défaut: true)
  --transport <httpStream|stdio>  Transport MCP (défaut: httpStream)
  --host <ip>                Hôte HTTP natif (défaut: 127.0.0.1)
  --bind <ip>                Adresse de bind hôte Docker Compose (défaut: 127.0.0.1)
  --port <port>              Port HTTP (défaut: 8443)
  --endpoint <path>          Endpoint HTTP (défaut: /mcp)
  --auth-token <token>       Jeton MCP_AUTH_TOKEN optionnel (vide si Bearer=user_token)
  --scope-idle-ttl <sec>     Expiration d'inactivité des sessions utilisateur (défaut: 1800)
  --tool-groups <csv>        Groupes d'outils : read,write,events,approval
  --data-dir <dir>           Répertoire SQLite des événements (défaut: ./data)
  -h, --help                 Affiche cette aide
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --docker) USE_DOCKER=true; shift ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    --force-env) FORCE_ENV=true; shift ;;
    --skip-install) SKIP_INSTALL=true; shift ;;
    --skip-check) SKIP_CHECK=true; shift ;;
    --ca-cert) CA_CERT="$2"; shift 2 ;;
    --registry) NPM_REGISTRY="$2"; shift 2 ;;
    --glpi-url) CFG_GLPI_URL="$2"; shift 2 ;;
    --glpi-version) CFG_GLPI_VERSION="$2"; shift 2 ;;
    --app-token) CFG_APP_TOKEN="$2"; shift 2 ;;
    --verify-tls) CFG_VERIFY_TLS="$2"; shift 2 ;;
    --readonly) CFG_READONLY="$2"; shift 2 ;;
    --hide-write) CFG_HIDE_WRITE="$2"; shift 2 ;;
    --strip-html) CFG_STRIP_HTML="$2"; shift 2 ;;
    --transport) CFG_TRANSPORT="$2"; shift 2 ;;
    --host) CFG_HTTP_HOST="$2"; shift 2 ;;
    --bind) CFG_HTTP_BIND="$2"; shift 2 ;;
    --port) CFG_HTTP_PORT="$2"; shift 2 ;;
    --endpoint) CFG_HTTP_ENDPOINT="$2"; shift 2 ;;
    --auth-token) CFG_AUTH_TOKEN="$2"; shift 2 ;;
    --scope-idle-ttl) CFG_SCOPE_IDLE_TTL="$2"; shift 2 ;;
    --tool-groups) CFG_TOOL_GROUPS="$2"; shift 2 ;;
    --data-dir) CFG_DATA_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Option inconnue : $1" >&2; usage >&2; exit 1 ;;
  esac
done

info() { printf '\033[1;34m[glpia]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[err]\033[0m %s\n' "$*" >&2; exit 1; }

# Détecte une archive autonome (vendor/*.tgz) sans besoin de VPN homelab
is_standalone_bundle() {
  compgen -G "vendor/pablo-glpi-api-*.tgz" >/dev/null 2>&1 || grep -q '"file:./vendor/' package.json 2>/dev/null
}

check_docker() {
  command -v docker >/dev/null 2>&1 || fail "Docker est requis pour --docker mais introuvable dans le PATH."
  docker compose version >/dev/null 2>&1 || fail "Le plugin 'docker compose' est requis mais introuvable."
  ok "Docker $(docker --version | awk '{print $3}' | tr -d ',') / $(docker compose version --short)"
}

deploy_docker() {
  if [[ "$SKIP_INSTALL" == "true" ]]; then
    info "Déploiement Docker ignoré (--skip-install)."
    return
  fi
  if ! is_standalone_bundle && [[ -z "${FORGEJO_CA_CERT:-}" ]]; then
    local ca_file=""
    if [[ -n "$CA_CERT" && -f "$CA_CERT" ]]; then
      ca_file="$CA_CERT"
    elif [[ -f "/usr/local/share/ca-certificates/forgejo.crt" ]]; then
      ca_file="/usr/local/share/ca-certificates/forgejo.crt"
    fi
    if [[ -n "$ca_file" ]]; then
      info "Passage du certificat Forgejo ($ca_file) au build Docker (FORGEJO_CA_CERT)."
      export FORGEJO_CA_CERT
      FORGEJO_CA_CERT="$(cat "$ca_file")"
    fi
  fi
  info "Construction et démarrage de la stack Docker Compose..."
  docker compose up -d --build
  ok "Conteneur glpia-mcp démarré."
}

# 1. Vérifier Node.js >= 22.5.0 et npm
check_node() {
  command -v node >/dev/null 2>&1 || fail "Node.js est requis (>= 22.5.0) mais introuvable dans le PATH."
  command -v npm >/dev/null 2>&1 || fail "npm est requis mais introuvable dans le PATH."

  local ver major minor
  ver="$(node -v | sed 's/^v//')"
  major="$(echo "$ver" | cut -d. -f1)"
  minor="$(echo "$ver" | cut -d. -f2)"
  if (( major < 22 || (major == 22 && minor < 5) )); then
    fail "Node.js v${ver} détecté : GLPIA nécessite Node.js >= 22.5.0 (module natif node:sqlite)."
  fi
  ok "Node.js v${ver} / npm $(npm -v)"
}

# 2. Configurer le CA système si présent (utile pour le registre Forgejo privé)
setup_ca() {
  if is_standalone_bundle; then
    ok "Archive autonome détectée (./vendor/*.tgz) : aucun accès à forgejo.home.lab requis."
    return
  fi
  if [[ -n "$CA_CERT" ]]; then
    [[ -f "$CA_CERT" ]] || fail "Certificat CA introuvable : $CA_CERT"
    export NODE_EXTRA_CA_CERTS="$CA_CERT"
    info "Utilisation de NODE_EXTRA_CA_CERTS=$CA_CERT"
  elif [[ -f "/etc/ssl/certs/ca-certificates.crt" ]]; then
    export NODE_EXTRA_CA_CERTS="/etc/ssl/certs/ca-certificates.crt"
  elif [[ -f "/etc/pki/tls/certs/ca-bundle.crt" ]]; then
    export NODE_EXTRA_CA_CERTS="/etc/pki/tls/certs/ca-bundle.crt"
  fi
}

# 3. Garantir .npmrc pour le scope @pablo (@pablo/glpi-api)
setup_npmrc() {
  if is_standalone_bundle; then
    return
  fi
  if [[ -z "${NPM_REGISTRY:-}" ]]; then
    return
  fi
  if [[ ! -f ".npmrc" ]] || ! grep -q '^@pablo:registry=' .npmrc; then
    info "Configuration du registre @pablo dans .npmrc ($NPM_REGISTRY)"
    printf '@pablo:registry=%s\n' "$NPM_REGISTRY" >> .npmrc
  fi
}

# 4. Installer les dépendances et compiler TypeScript
install_and_build() {
  if [[ "$SKIP_INSTALL" == "true" ]]; then
    info "Installation et build ignorés (--skip-install)."
    return
  fi
  info "Installation des dépendances npm (dont @pablo/glpi-api)..."
  if [[ -f "package-lock.json" ]]; then
    npm ci --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  info "Compilation TypeScript..."
  npm run build
  ok "Build terminé (dist/index.js)"
}

read_secret() {
  local prompt="$1"
  local ans=""
  local ch=""
  printf '%s' "$prompt" >&2

  if [[ ! -t 0 ]]; then
    IFS= read -r ans || true
    ans="${ans%$'\r'}"
    printf '%s' "$ans"
    return
  fi

  while IFS= read -r -s -n1 ch; do
    # Entrée (\n => chaîne vide avec read -n1, ou \r) ou Ctrl-D
    if [[ -z "$ch" || "$ch" == $'\r' || "$ch" == $'\n' || "$ch" == $'\x04' ]]; then
      break
    fi
    # Backspace (DEL 0x7f ou BS 0x08)
    if [[ "$ch" == $'\x7f' || "$ch" == $'\x08' ]]; then
      if (( ${#ans} > 0 )); then
        ans="${ans%?}"
        printf '\b \b' >&2
      fi
      continue
    fi
    # Ctrl-U : effacer toute la saisie
    if [[ "$ch" == $'\x15' ]]; then
      while (( ${#ans} > 0 )); do
        ans="${ans%?}"
        printf '\b \b' >&2
      done
      continue
    fi
    # Séquences d'échappement ANSI (flèches clavier, bracketed paste \e[200~ / \e[201~)
    if [[ "$ch" == $'\x1b' ]]; then
      local seq="" ord=0
      if IFS= read -r -s -n1 -t 0.05 seq; then
        if [[ "$seq" == "[" || "$seq" == "O" ]]; then
          while IFS= read -r -s -n1 -t 0.05 seq; do
            LC_ALL=C printf -v ord '%d' "'$seq" 2>/dev/null || ord=0
            (( ord >= 64 && ord <= 126 )) && break
          done
        fi
      fi
      continue
    fi
    # Ignorer tout autre caractère de contrôle
    if [[ "$ch" == [[:cntrl:]] ]]; then
      continue
    fi
    ans+="$ch"
    printf '*' >&2
  done
  printf '\n' >&2
  printf '%s' "$ans"
}

prompt_val() {
  local label="$1"
  local def="$2"
  local secret="${3:-false}"
  local ans=""
  if [[ "$secret" == "true" ]]; then
    if [[ -n "$def" ]]; then
      ans="$(read_secret "$label [déjà défini, Entrée pour conserver] : ")"
    else
      ans="$(read_secret "$label : ")"
    fi
  else
    printf '%s [%s] : ' "$label" "$def" >&2
    if [[ -t 0 ]]; then
      read -e -r ans || true
    else
      IFS= read -r ans || true
    fi
    ans="${ans%$'\r'}"
  fi
  printf '%s' "${ans:-$def}"
}

# 5. Assistant de configuration .env (zéro user_token côté serveur)
configure_env() {
  if [[ -f ".env" && "$FORCE_ENV" != "true" ]]; then
    if [[ -n "$CFG_APP_TOKEN" || -n "${GLPI_APP_TOKEN:-}" ]]; then
      warn "--app-token/GLPI_APP_TOKEN ignoré : un .env existe déjà et est conservé (utilisez --force-env pour le régénérer)."
    fi
    if [[ "$NON_INTERACTIVE" == "true" ]]; then
      info "Fichier .env existant conservé (utilisez --force-env pour le régénérer)."
      return
    fi
    local overwrite
    read -r -p "Un fichier .env existe déjà. Le reconfigurer ? (o/N) : " overwrite
    if [[ ! "$overwrite" =~ ^[oOyY]$ ]]; then
      info "Fichier .env existant conservé."
      return
    fi
  fi

  if [[ -f ".env" ]]; then
    cp .env .env.bak
    chmod 600 .env.bak || true
    info "Sauvegarde de l'ancien .env dans .env.bak"
  fi

  if [[ "$NON_INTERACTIVE" != "true" ]]; then
    echo
    info "Configuration de GLPIA (.env — mode multi-utilisateur, aucun user_token stocké)"
    CFG_GLPI_URL="$(prompt_val "URL de l'instance GLPI (ex. https://glpi.exemple.fr)" "${CFG_GLPI_URL:-https://glpi.exemple.fr}")"
    CFG_GLPI_VERSION="$(prompt_val "Version GLPI (10=/apirest.php, 11=/api.php/v1)" "$CFG_GLPI_VERSION")"
    CFG_APP_TOKEN="$(prompt_val "GLPI App-Token (client API serveur)" "$CFG_APP_TOKEN" true)"
    CFG_VERIFY_TLS="$(prompt_val "Vérifier le certificat TLS de GLPI ? (true/false)" "$CFG_VERIFY_TLS")"
    CFG_READONLY="$(prompt_val "Mode lecture seule global ? (true/false)" "$CFG_READONLY")"
    if [[ "$CFG_READONLY" == "true" ]]; then
      CFG_HIDE_WRITE="$(prompt_val "Masquer les outils d'écriture en mode lecture seule ? (true/false)" "$CFG_HIDE_WRITE")"
    fi
    CFG_TRANSPORT="$(prompt_val "Transport MCP (httpStream ou stdio)" "$CFG_TRANSPORT")"
    if [[ "$USE_DOCKER" == "true" ]]; then
    echo "  Logs Docker              :  docker compose logs -f glpia"
    echo "  Endpoint MCP             :  http://${CFG_HTTP_BIND}:${CFG_HTTP_PORT}${CFG_HTTP_ENDPOINT}"
    echo "  Endpoint lecture seule   :  http://${CFG_HTTP_BIND}:${CFG_HTTP_PORT}${CFG_HTTP_ENDPOINT}?readonly=true"
    echo "  Santé                    :  http://${CFG_HTTP_BIND}:${CFG_HTTP_PORT}/health"
    echo "  Authentification         :  chaque utilisateur saisit sa clé API GLPI dans le frontend (Authorization: Bearer <cle> ou X-GLPI-User-Token)."
  elif [[ "$CFG_TRANSPORT" == "httpStream" ]]; then
      CFG_HTTP_HOST="$(prompt_val "Adresse d'écoute HTTP (127.0.0.1 ou 0.0.0.0)" "$CFG_HTTP_HOST")"
      CFG_HTTP_PORT="$(prompt_val "Port HTTP" "$CFG_HTTP_PORT")"
      CFG_HTTP_ENDPOINT="$(prompt_val "Chemin endpoint HTTP" "$CFG_HTTP_ENDPOINT")"
      CFG_AUTH_TOKEN="$(prompt_val "Jeton MCP_AUTH_TOKEN (laisser vide si Bearer=user_token)" "$CFG_AUTH_TOKEN" true)"
      CFG_SCOPE_IDLE_TTL="$(prompt_val "Expiration d'inactivité des sessions utilisateur en secondes" "$CFG_SCOPE_IDLE_TTL")"
    fi
  fi

  [[ -n "$CFG_GLPI_URL" ]] || CFG_GLPI_URL="https://glpi.exemple.fr"
  [[ -n "$CFG_HTTP_BIND" ]] || CFG_HTTP_BIND="$CFG_HTTP_HOST"

  umask 077
  cat > .env <<EOF
# Généré par ./install.sh le $(date -Iseconds)
# Architecture multi-utilisateur : aucun user_token n'est stocké dans ce fichier.
GLPI_URL=${CFG_GLPI_URL}
GLPI_VERSION=${CFG_GLPI_VERSION}
GLPI_APP_TOKEN=${CFG_APP_TOKEN}
GLPI_VERIFY_TLS=${CFG_VERIFY_TLS}
GLPI_TIMEOUT_MS=15000
GLPI_AUTO_ELEVATE_PROFILE=true
GLPI_PROFILE_PREFERENCE=super-admin,admin
GLPI_ACTIVE_ENTITY_ID=0
GLPI_ACTIVE_ENTITY_RECURSIVE=true
GLPI_CACHE_TTL=30
GLPI_CACHE_MAX_ENTRIES=5000

GLPI_NAME_CACHE_TTL=600
GLPI_STRIP_HTML=${CFG_STRIP_HTML}
GLPI_INCLUDE_RAW=false
GLPI_DEFAULT_LIMIT=25
GLPI_MAX_LIMIT=200

GLPI_READONLY=${CFG_READONLY}
GLPI_HIDE_WRITE_TOOLS_IN_READONLY=${CFG_HIDE_WRITE}
GLPI_PENDING_TTL=300
GLPI_DEFAULT_FOLLOWUP_PRIVATE=false

MCP_SERVER_NAME=glpia
MCP_TRANSPORT=${CFG_TRANSPORT}
MCP_HTTP_HOST=${CFG_HTTP_HOST}
MCP_HTTP_BIND=${CFG_HTTP_BIND}
MCP_HTTP_PORT=${CFG_HTTP_PORT}
MCP_HTTP_ENDPOINT=${CFG_HTTP_ENDPOINT}
MCP_HTTP_STATELESS=false
MCP_AUTH_TOKEN=${CFG_AUTH_TOKEN}
MCP_MAX_SCOPES=200
MCP_SCOPE_IDLE_TTL=${CFG_SCOPE_IDLE_TTL}
MCP_ENABLED_TOOL_GROUPS=${CFG_TOOL_GROUPS}
MCP_DISABLED_TOOLS=
MCP_EXPOSE_RESOURCES=true

GLPI_DATA_DIR=${CFG_DATA_DIR}
GLPI_EVENT_POLL_INTERVAL=0
GLPI_EVENT_LOOKBACK=60
GLPI_EVENT_POLL_LIMIT=200
GLPI_EVENT_PRUNE_DAYS=7
LOG_LEVEL=info
EOF
  chmod 600 .env
  ok "Configuration écrite dans $SCRIPT_DIR/.env (permissions 600)"
}

# 6. Vérification post-installation
assert_app_token_configured() {
  local cfg_out="$1"
  local scope="$2"
  if ! printf '%s' "$cfg_out" | grep -q '"has_app_token": true'; then
    fail "GLPI_APP_TOKEN est vide ${scope} : tout appel GLPI échouera (« le paramètre app_token est manquant »).
  → Renseigner GLPI_APP_TOKEN dans $(pwd)/.env (Client API GLPI : Configuration > Générale > API),
  → Docker : docker compose up -d --force-recreate (un simple restart ne recharge pas env_file),
  → Contrôle : docker compose exec glpia node dist/index.js --print-config → \"has_app_token\": true,
  → Node natif : systemctl --user restart glpia.service (ou relancer le processus)."
  fi
}

verify_install() {
  if [[ "$SKIP_CHECK" == "true" ]]; then
    return
  fi
  local cfg_out=""
  if [[ "$USE_DOCKER" == "true" ]]; then
    info "Vérification de la configuration effective dans le conteneur..."
    cfg_out="$(docker compose exec -T glpia node dist/index.js --print-config 2>&1)" || true
    printf '%s\n' "$cfg_out"
    assert_app_token_configured "$cfg_out" "dans le conteneur Docker"
    ok "GLPIA est démarré dans Docker (port ${CFG_HTTP_PORT}, App-Token chargé)."
    return
  fi
  info "Vérification de la configuration effective (--print-config)..."
  cfg_out="$(node "$SCRIPT_DIR/dist/index.js" --print-config 2>&1)" || true
  printf '%s\n' "$cfg_out"
  assert_app_token_configured "$cfg_out" "dans l'environnement du processus"
  ok "GLPIA est installé et prêt."
}

print_usage_snippets() {
  echo
  info "Exemples de démarrage :"
  if [[ "$CFG_TRANSPORT" == "httpStream" ]]; then
    echo "  Démarrer le serveur HTTP :  npm run start:http"
    echo "  Endpoint MCP             :  http://${CFG_HTTP_HOST}:${CFG_HTTP_PORT}${CFG_HTTP_ENDPOINT}"
    echo "  Endpoint lecture seule   :  http://${CFG_HTTP_HOST}:${CFG_HTTP_PORT}${CFG_HTTP_ENDPOINT}?readonly=true"
    echo "  Authentification         :  chaque utilisateur saisit sa clé API GLPI dans le frontend (Authorization: Bearer <cle> ou X-GLPI-User-Token)."
  else
    echo "  Démarrer en stdio        :  node ${SCRIPT_DIR}/dist/index.js --stdio"
    echo "  Note : en mode multi-utilisateur, le transport httpStream est recommandé pour transmettre le user_token par en-tête."
  fi
}

if [[ "$USE_DOCKER" == "true" ]]; then
  check_docker
  setup_ca
  configure_env
  deploy_docker
  verify_install
  print_usage_snippets
else
  check_node
  setup_ca
  setup_npmrc
  install_and_build
  configure_env
  verify_install
  print_usage_snippets
fi
