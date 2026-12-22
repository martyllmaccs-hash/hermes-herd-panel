# Herd panel

A Hermes Desktop plugin. One button above the composer opens a second window with a live pane for every subagent running in the current chat.

![Herd panel showing eight running subagents (names redacted)](docs/herd-panel.png)

Each pane shows the task, status, run time, model, last tool and the live transcript. This version is watch-only: it has no steer or stop controls.

## Install

Copy `dist/herd-panel/` into `~/.hermes/desktop-plugins/` on the machine running Hermes Desktop, then restart Desktop.

To remove it, delete `~/.hermes/desktop-plugins/herd-panel/`.

## Limits

- Shows Hermes subagents of one chat only. External processes such as a CLI coding agent do not appear.
- Built and used on a patched Hermes Desktop 1.0.0. Not tested on stock builds or later versions.
- It relies on internal gateway calls (`subagent.list`, `subagent.tail`) that may change. Retest after updating Hermes.

## Develop

    node build.mjs
    node --test *.test.mjs
