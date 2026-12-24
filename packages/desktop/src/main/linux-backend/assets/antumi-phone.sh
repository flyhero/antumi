#!/bin/sh
# Installed by the Antumi desktop app. Runs the phone helper with a Node the backend can use.
set -e
bin=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# The backend needs the login PATH for the agents it starts, and Node may be on it alone: an SSH
# exec and a systemd unit start no login shell. bash and zsh read ~/.bashrc or ~/.zshrc, where nvm
# and the like add themselves, only when interactive too, as when the desktop asks.
shell=${SHELL:-/bin/sh}
case "${shell##*/}" in
  bash|zsh) flags=-ilc ;;
  *) flags=-lc ;;
esac
limit=
if command -v timeout > /dev/null 2>&1; then limit='timeout 20'; fi
login_path=$($limit "$shell" "$flags" 'echo; echo __ANTUMI_PATH__; printenv PATH' 2> /dev/null < /dev/null | sed -n '/^__ANTUMI_PATH__$/{n;p;}' | tail -n 1 || true)
if [ -n "$login_path" ]; then
  PATH=$login_path
  export PATH
fi
node=
if command -v node > /dev/null 2>&1; then
  candidate=$(command -v node)
  if "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' > /dev/null 2>&1; then
    node=$candidate
  fi
fi
if [ -z "$node" ]; then
  for candidate in "$bin"/../node/*/node; do
    [ -x "$candidate" ] || continue
    node=$candidate
  done
fi
if [ -z "$node" ]; then
  echo '{"event":"error","code":"ERR_NO_NODE","message":"Node 24 is not available on this computer"}'
  exit 1
fi
# With authorized_keys command=".../antumi-phone", ssh runs this wrapper with no arguments and
# puts the phone's request in SSH_ORIGINAL_COMMAND.
if [ -z "${SSH_ORIGINAL_COMMAND:-}" ] || [ "$#" -gt 0 ]; then
  :
else
  set -- $SSH_ORIGINAL_COMMAND
  case "$1" in
    *antumi-phone*) shift ;;
  esac
fi
exec "$node" "$bin/antumi-phone.mjs" "$@"
