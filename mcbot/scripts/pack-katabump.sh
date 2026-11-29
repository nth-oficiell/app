#!/usr/bin/env bash
# Prépare mcbot-katabump.zip : archive prête à uploader sur un hébergeur
# Node.js type KataBump / Pterodactyl (conteneur, /home/container).
#
# Le problème sur un plan gratuit (716 Mo de disque) : minecraft-data pèse
# ~500 Mo parce qu'il embarque les données de 73 versions du jeu. On ne garde
# que celles listées dans MC_VERSIONS, soit ~50 Mo au total.
#
#   ./scripts/pack-katabump.sh                 # 1.21.11 + 26.1
#   MC_VERSIONS="1.21.9" ./scripts/pack-katabump.sh
#
# Attention : le sélecteur de version du panel ne fonctionnera que pour les
# versions embarquées (mineflayer lève "unsupported version" sinon).
set -euo pipefail
cd "$(dirname "$0")/.." # dossier mcbot/
VERSIONS="${MC_VERSIONS:-1.21.11 26.1}"

[ -f package-lock.json ] || { echo "package-lock.json manquant" >&2; exit 1; }
if [ ! -d node_modules ]; then
  echo "==> npm ci"
  npm ci --no-audit --no-fund
fi

echo "==> élagage de minecraft-data (versions gardées : $VERSIONS)"
MC_VERSIONS="$VERSIONS" node scripts/prune-minecraft-data.js

echo "==> copie des fichiers utiles"
rm -rf .pack mcbot-katabump.zip
mkdir -p .pack/app
tar -c \
  --exclude=.pack \
  --exclude='*.log' \
  server.js package.json package-lock.json lib public node_modules \
  | tar -x -C .pack/app

echo "==> compression"
if command -v zip >/dev/null 2>&1; then
  (cd .pack/app && zip -qry ../../mcbot-katabump.zip .)
else
  python3 - <<'PY'
import os, zipfile
root = '.pack/app'
with zipfile.ZipFile('mcbot-katabump.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    for base, _, files in os.walk(root):
        for f in files:
            p = os.path.join(base, f)
            z.write(p, os.path.relpath(p, root))
PY
fi
rm -rf .pack

printf 'Archive : %s (%s) — versions embarquées : %s\n' \
  "$(pwd)/mcbot-katabump.zip" "$(du -h mcbot-katabump.zip | cut -f1)" "$VERSIONS"
