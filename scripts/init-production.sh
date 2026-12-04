#!/bin/sh
# Creates .env.production once, with fresh secrets. Never overwrites an
# existing production configuration.
#
#   APP_URL=https://lister.example.com TUNNEL_NETWORK=proxy \
#     sh scripts/init-production.sh [env-file]
#
# APP_URL        the app's public URL, no trailing slash (required)
# TUNNEL_NETWORK existing Docker network of your reverse proxy or tunnel (required)
# LISTER_DATA_DIR host folder for the database and photos (default ./storage)
# APP_SECRET     the access code to sign in with (default: a random one)
set -eu
umask 077
env_file=${1:-.env.production}
if [ -e "$env_file" ]; then
  echo "$env_file already exists; leaving it unchanged."
  exit 0
fi
: "${APP_URL:?Set APP_URL to the public URL, e.g. APP_URL=https://lister.example.com}"
: "${TUNNEL_NETWORK:?Set TUNNEL_NETWORK to the Docker network your proxy or tunnel is on}"
data_dir=${LISTER_DATA_DIR:-$(pwd)/storage}
command -v openssl >/dev/null
root_password=$(openssl rand -hex 32)
db_password=$(openssl rand -hex 32)
session_secret=$(openssl rand -hex 32)
access_code=${APP_SECRET:-$(openssl rand -hex 12)}
# Written single-quoted so Compose takes it literally ($ included).
case $access_code in
  *"'"*) echo "APP_SECRET must not contain a single quote." >&2; exit 1 ;;
esac
# noclobber also protects against two initializers running at once.
set -C
cat > "$env_file" <<EOT
# Keep this file private and backed up. Do not regenerate these secrets.
# Database passwords must be URL-safe (the generated hex values are safe).
MARIADB_ROOT_PASSWORD=$root_password
MARIADB_PASSWORD=$db_password
SESSION_SECRET=$session_secret
# The access code you sign in with. Changing it signs every device out.
APP_SECRET='$access_code'
APP_URL=$APP_URL
TUNNEL_NETWORK=$TUNNEL_NETWORK
# MariaDB files go in database/, photos in photos/.
LISTER_DATA_DIR=$data_dir

# Add your keys here, then run scripts/deploy.sh again.
# Single-quote values containing dollar signs to prevent Compose interpolation.
OPENAI_API_KEY=
EBAY_CLIENT_ID=
EBAY_CLIENT_SECRET=
EBAY_RU_NAME=

# Optional: your usual eBay policies and ship-from location, by name.
EBAY_DEFAULT_FULFILLMENT_POLICY=
EBAY_DEFAULT_PAYMENT_POLICY=
EBAY_DEFAULT_RETURN_POLICY=
EBAY_DEFAULT_LOCATION=
EOT
echo "Created $env_file with private permissions. Your access code is APP_SECRET in that file."
echo "Add the API keys before using the app."
