#!/usr/bin/bash

XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-~/.config}

if [[ -f "${XDG_CONFIG_HOME}/prismclash-flags.conf" ]]; then
    mapfile -t PRISMCLASH_USER_FLAGS <<<"$(grep -v '^#' "${XDG_CONFIG_HOME}/prismclash-flags.conf")"
    echo "User flags:" "${PRISMCLASH_USER_FLAGS[@]}"
fi

exec /opt/prismclash/prismclash "${PRISMCLASH_USER_FLAGS[@]}" "$@"
