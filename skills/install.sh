#!/bin/sh
# Install the chromectl skill for every agent on this machine by linking it,
# so the installed copy always matches this repository.
set -e
src="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)/chromectl"
mkdir -p "$HOME/.agents/skills" "$HOME/.claude/skills"
for dest in "$HOME/.agents/skills/chromectl" "$HOME/.claude/skills/chromectl"; do
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    echo "refusing to replace $dest: it is a real folder, not a link" >&2
    exit 1
  fi
  ln -sfn "$src" "$dest"
  echo "linked $dest -> $src"
done
