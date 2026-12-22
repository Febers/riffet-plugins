# Febers Riffet Plugins

English · [简体中文](README.zh-CN.md)

Personal third-party plugin source for [Riffet](https://github.com/riffable/riffet) (not affiliated with the official `riffable/riffet-plugins` repository).

## Add source & install

Add this plugin source in Riffet (**Plugins → Sources**) or via CLI:

```sh
riffet plugin source add https://febers.github.io/riffet-plugins/index.json
riffet plugin install febers.lark-twin --yes --trusted
```

## Plugins

| Plugin | ID | Description |
| --- | --- | --- |
| [`plugins/lark-twin`](plugins/lark-twin) | `febers.lark-twin` | Run a Riffet member or agent from a Feishu or Lark chat over the unofficial Feishu/Lark Web protocol, replying as yourself or drafting to the Inbox |

`febers.lark-twin` connects through the unofficial Feishu/Lark Web protocol. Credentials stay on the machine running the plugin. Review your workspace and platform terms before enabling automated replies.

## Development

Requires Node.js >= 24.19, pnpm, and the `riffet` CLI.

```sh
pnpm install
pnpm check
```

Every change to a published plugin must bump `version` in `plugins/<name>/riffet-plugin.json`. Pushing to `main` rebuilds and publishes the static index to GitHub Pages while preserving previously published versions.
