#!/bin/sh
# Render the templates with credentials from .dev.vars into asterisk/out/ (git-ignored).
# Never prints the password.
set -eu
cd "$(dirname "$0")/.."
val() { grep "^$1=" .dev.vars | head -1 | cut -d= -f2-; }
user=$(val SIP_USERNAME); pass=$(val SIP_PASSWORD); dest=${DEFAULT_DEST:-room} # room (conference) or agent (AI assistant)
[ -n "$user" ] && [ -n "$pass" ] || { echo "SIP_USERNAME/SIP_PASSWORD missing in .dev.vars" >&2; exit 1; }
mkdir -p asterisk/out
for t in pjsip_cloudflare extensions_cloudflare; do
  sed -e "s|@SIP_USERNAME@|$user|g" -e "s|@SIP_PASSWORD@|$pass|g" -e "s|@DEFAULT_DEST@|$dest|g" \
    "asterisk/$t.conf.tmpl" > "asterisk/out/$t.conf"
  chmod 600 "asterisk/out/$t.conf"
done
echo "rendered asterisk/out/ with every call going to: $dest (contains the SIP password)"
