#!/bin/sh
# Installed by the Antumi desktop app. Runs the phone helper with a Node the backend can use.
set -e
bin=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
home=${ANTUMI_HOME:-$HOME/.antumi}
node=
if command -v node > /dev/null 2>&1; then
  candidate=$(command -v node)
  if "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' > /dev/null 2>&1; then
    node=$candidate
  fi
fi
if [ -z "$node" ]; then
  for candidate in "$home"/node/*/node; do
    [ -x "$candidate" ] || continue
    node=$candidate
  done
fi
if [ -z "$node" ]; then
  echo '{"event":"error","code":"ERR_NO_NODE","message":"Node 24 is not available on this computer"}'
  exit 1
fi
# The backend needs the login PATH for the agents it starts; an SSH exec starts a non-login shell.
shell=${SHELL:-/bin/sh}
login_path=$("$shell" -lc 'printf "__ANTUMI_PATH__%s" "$PATH"' 2> /dev/null | sed -n 's/.*__ANTUMI_PATH__//p' | tail -1 || true)
if [ -n "$login_path" ]; then
  PATH=$login_path
  export PATH
fi
exec "$node" "$bin/antumi-phone.mjs" "$@"
