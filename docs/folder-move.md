# Moving Compass folders under nathanvale.com

Compass keeps its folders under one owner folder, `nathanvale.com`, in each XDG
base folder (agent-engineering ADR 0005):

| Folder | Default                                    | Before                     |
| ------ | ------------------------------------------ | -------------------------- |
| Config | `$XDG_CONFIG_HOME/nathanvale.com/compass`  | `$XDG_CONFIG_HOME/compass` |
| State  | `$XDG_STATE_HOME/nathanvale.com/compass`   | `$XDG_STATE_HOME/compass`  |

Without the XDG variables, the bases are `~/.config` and `~/.local/state`.
`COMPASS_CONFIG_DIR` and `COMPASS_STATE_DIR` still override both, for tests.

Compass has no default data folder. The Ingestion archive lives wherever a
caller's `--out-dir` points. A caller that used `~/.local/share/compass` should
move it to `~/.local/share/nathanvale.com/compass` and pass the new path.

## Before you copy

- Stop every Compass run. A copy taken during a run can catch a half-written
  state entry.
- Copy before the first changing command on the new defaults. That command
  creates the new state folder, and the copy below then refuses.
- The commands assume the default bases, `~/.local/state` and
  `~/.local/share`. With `XDG_STATE_HOME` set, use that base instead.

## Preview

The preview copies nothing. Each line it prints is one entry the copy
would create.

```sh
rsync -a --dry-run --itemize-changes ~/.config/compass/ ~/.config/nathanvale.com/compass/
rsync -a --dry-run --itemize-changes ~/.local/state/compass/ ~/.local/state/nathanvale.com/compass/
rsync -a --dry-run --itemize-changes ~/.local/share/compass/ ~/.local/share/nathanvale.com/compass/
```

## Copy and verify

Each line refuses before its first write when the source is missing, holds a
symbolic link (`diff -r` cannot compare one), or the destination already
exists. It then copies with `rsync -a`, which keeps modes, and compares every
entry byte for byte: `diff -r` prints nothing and exits 0 only when both trees
hold the same entries with the same bytes. Modes are not compared; Compass
refuses a state entry that is not private when it reads it.

```sh
S="$HOME/.config/compass" D="$HOME/.config/nathanvale.com/compass"; test -d "$S" && test -z "$(find "$S" -type l)" && test ! -e "$D" && test ! -L "$D" && mkdir -p "${D%/*}" && rsync -a "$S/" "$D/" && diff -r "$S" "$D" && echo "config copied and identical"
S="$HOME/.local/state/compass" D="$HOME/.local/state/nathanvale.com/compass"; test -d "$S" && test -z "$(find "$S" -type l)" && test ! -e "$D" && test ! -L "$D" && mkdir -p "${D%/*}" && rsync -a "$S/" "$D/" && diff -r "$S" "$D" && echo "state copied and identical"
S="$HOME/.local/share/compass" D="$HOME/.local/share/nathanvale.com/compass"; test -d "$S" && test -z "$(find "$S" -type l)" && test ! -e "$D" && test ! -L "$D" && mkdir -p "${D%/*}" && rsync -a "$S/" "$D/" && diff -r "$S" "$D" && echo "data copied and identical"
```

A config folder already at the new default is kept: its line refuses, and
you skip it. The old folders stay. Delete them only after Compass has run from the new ones.
