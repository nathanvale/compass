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

## Preview

The preview copies nothing. Each line it prints is one entry the copy
would create.

```sh
rsync -a --dry-run --itemize-changes ~/.local/state/compass/ ~/.local/state/nathanvale.com/compass/
rsync -a --dry-run --itemize-changes ~/.local/share/compass/ ~/.local/share/nathanvale.com/compass/
```

## Copy and verify

Each line refuses when its destination already exists, copies with modes
kept, then compares every entry byte for byte. `diff -r` prints nothing and
exits 0 only when both trees match.

```sh
test ! -e ~/.local/state/nathanvale.com/compass && mkdir -p ~/.local/state/nathanvale.com && rsync -a ~/.local/state/compass/ ~/.local/state/nathanvale.com/compass/ && diff -r ~/.local/state/compass ~/.local/state/nathanvale.com/compass && echo "state copied and identical"
test ! -e ~/.local/share/nathanvale.com/compass && mkdir -p ~/.local/share/nathanvale.com && rsync -a ~/.local/share/compass/ ~/.local/share/nathanvale.com/compass/ && diff -r ~/.local/share/compass ~/.local/share/nathanvale.com/compass && echo "data copied and identical"
```

The old folders stay. Delete them only after Compass has run from the new ones.
