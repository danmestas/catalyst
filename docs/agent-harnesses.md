# Agent harness integration

This guide covers installing Catalyst publishing skills and rules across common agent harnesses. Each section is self-contained.

The core workflow is identical everywhere: the agent runs `node <checkout>/scripts/publish-html.mjs <file.html | dir>` with `HTML_PUBLISHER_URL` and `HTML_PUBLISHER_TOKEN` set, posts `viewerUrl` after every publish and update, and keeps `editUrl` and `cloneUrl` private. Full CLI commands, flags, and lifecycle rules live in [cli.md](cli.md); remote search lives in [search-api.md](search-api.md).

## Prerequisites for every harness

1. Keep a retained checkout of Catalyst (for example `$HOME/tools/catalyst`):

   ```bash
   checkout="$HOME/tools/catalyst"
   git clone https://github.com/danmestas/catalyst.git "$checkout"
   ```

2. Export two environment variables in your harness environment (never hard-code tokens in instruction files):

   ```bash
   export HTML_PUBLISHER_URL="https://<your-catalyst-domain>"
   export HTML_PUBLISHER_TOKEN="<your-personal-api-credential>"
   ```

**Symlink skills instead of copying.** Installed skills run `scripts/publish-html.mjs` and read shared assets in `public/` from the retained checkout. A symlinked skill resolves its checkout automatically. If your harness requires copying a skill directory, you must also set `HTML_PUBLISHER_CHECKOUT="$checkout"` explicitly so the agent never guesses.

## Claude Code (skills folder)

**Global install (symlinked, recommended):**

```bash
checkout="$HOME/tools/catalyst"
mkdir -p "$HOME/.claude/skills"
for skill in publish-html-page artifact-design artifact-runtime artifact-diagrams artifact-dataviz pikchr; do
  ln -s "$checkout/skills/$skill" "$HOME/.claude/skills/$skill"
done
```

**Project-local install:**

```bash
checkout="$HOME/tools/catalyst"
mkdir -p .claude/skills
ln -s "$checkout/skills/publish-html-page" .claude/skills/publish-html-page
```

To install `self-host-publisher`, link `$checkout/skills/self-host-publisher` as well.

## OMP / Oh My Pi

**Global install (symlinked):**

```bash
checkout="$HOME/tools/catalyst"
mkdir -p "$HOME/.omp/agent/skills"
ln -s "$checkout/skills/publish-html-page" "$HOME/.omp/agent/skills/publish-html-page"
```

**Project-local install:**

```bash
checkout="$HOME/tools/catalyst"
mkdir -p .omp/skills
ln -s "$checkout/skills/publish-html-page" .omp/skills/publish-html-page
```

## Project-local CLAUDE.md injection

If you want instructions embedded in a project rather than loaded as a skill, append [`agent-harnesses/claude-md-fragment.md`](../agent-harnesses/claude-md-fragment.md):

```bash
cat "$HOME/tools/catalyst/agent-harnesses/claude-md-fragment.md" >> CLAUDE.md
```

## Codex / AGENTS.md

Append [`agent-harnesses/agents-md-fragment.md`](../agent-harnesses/agents-md-fragment.md) to the project's `AGENTS.md`:

```bash
cat "$HOME/tools/catalyst/agent-harnesses/agents-md-fragment.md" >> AGENTS.md
```

## Cursor

For folder-based rules (Cursor >= 0.40):

```bash
mkdir -p .cursor/rules
cp "$HOME/tools/catalyst/agent-harnesses/cursor-rule.mdc" .cursor/rules/publish-html.mdc
```

For legacy `.cursorrules`, strip the YAML front matter block and append the remainder.

## Windsurf

```bash
mkdir -p .windsurf/rules
cp "$HOME/tools/catalyst/agent-harnesses/windsurf-rule.md" .windsurf/rules/publish-html.md
```

## Generic system prompt

Paste [`agent-harnesses/system-prompt-fragment.md`](../agent-harnesses/system-prompt-fragment.md) into your harness's system prompt and set `HTML_PUBLISHER_CHECKOUT="$HOME/tools/catalyst"`.

## Summary

| Harness | Install method | Source |
|---|---|---|
| Claude Code global | `ln -s "$checkout/skills/<skill>" "$HOME/.claude/skills/<skill>"` | `skills/*/SKILL.md` |
| Claude Code project-local | `ln -s "$checkout/skills/publish-html-page" .claude/skills/publish-html-page` | `skills/publish-html-page/SKILL.md` |
| OMP global | `ln -s "$checkout/skills/publish-html-page" "$HOME/.omp/agent/skills/publish-html-page"` | `skills/publish-html-page/SKILL.md` |
| OMP project-local | `ln -s "$checkout/skills/publish-html-page" .omp/skills/publish-html-page` | `skills/publish-html-page/SKILL.md` |
| `CLAUDE.md` injection | append to `CLAUDE.md` | `agent-harnesses/claude-md-fragment.md` |
| Codex / `AGENTS.md` | append to `AGENTS.md` | `agent-harnesses/agents-md-fragment.md` |
| Cursor (folder) | copy to `.cursor/rules/publish-html.mdc` | `agent-harnesses/cursor-rule.mdc` |
| Windsurf | copy to `.windsurf/rules/publish-html.md` | `agent-harnesses/windsurf-rule.md` |
| Generic / system prompt | paste into system prompt + set `HTML_PUBLISHER_CHECKOUT` | `agent-harnesses/system-prompt-fragment.md` |

None of these files contain secrets. Keep `HTML_PUBLISHER_TOKEN`, `editUrl`, and `cloneUrl` out of commits, logs, and shared channels.
