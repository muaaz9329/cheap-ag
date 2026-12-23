---
name: allow
description: Opt this repository in to sending code to Cheap Agent's worker models - all models, --zdr-only (zero-retention only), or --models provider/model,...; --share-claude-md also lets the worker read your global ~/.claude/CLAUDE.md
argument-hint: "[--zdr-only | --models provider/model,...] [--share-claude-md | --no-share-claude-md]"
disable-model-invocation: true
allowed-tools: Bash(npx -y cheap-agent@1.6.0 allow) Bash(npx -y cheap-agent@1.6.0 allow *)
---

!`npx -y cheap-agent@1.6.0 allow $ARGUMENTS`

The developer ran this consent command themselves; its output is above. Report it in one line.

If that output has the line starting `? your global ~/.claude/CLAUDE.md is not sent`, ask the user
one yes/no question (with the question tool when there is one): may the worker also read their
global `~/.claude/CLAUDE.md` for this repository? Say that it goes to the same provider as the code.
Only on a yes, run `npx -y cheap-agent@1.6.0 allow $ARGUMENTS --share-claude-md` once and report its
output in one line. On a no, do nothing more.

Only because the user invoked this skill: If no output appears above (Codex): run the first command above (the one without `--share-claude-md`) yourself once, exactly as written, with `$ARGUMENTS` replaced by whatever the user typed after the skill name (or nothing). It needs network for npx; ask for that if the sandbox blocks it. Apart from the one re-run after the user's own yes, do not run `cheapag allow` again or change consent in any other way.
