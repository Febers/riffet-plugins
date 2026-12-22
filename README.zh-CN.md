# Febers Riffet 插件源

[English](README.md) · 简体中文

个人维护的第三方 [Riffet](https://github.com/riffable/riffet) 插件源，非 `riffable/riffet-plugins` 官方仓库。

## 添加源与安装

在 Riffet 的「插件 → 插件源」中添加索引地址，或使用 CLI：

```sh
riffet plugin source add https://febers.github.io/riffet-plugins/index.json
riffet plugin install febers.lark-twin --yes --trusted
```

## 插件列表

| 目录 | 插件 ID | 说明 |
| --- | --- | --- |
| [`plugins/lark-twin`](plugins/lark-twin) | `febers.lark-twin` | 基于飞书/Lark 网页协议的个人替身，在聊天中调用 Riffet 成员或 Agent 以本人身份回复或生成待审草稿 |

`febers.lark-twin` 使用非官方飞书网页协议，凭证仅保存在运行插件的服务器上；启用前请自行评估平台条款与使用规范。

## 本地开发与校验

需要 Node.js >= 24.19、pnpm 与 `riffet` CLI。

```sh
pnpm install
pnpm check
```

已发布插件修改内容后必须递增 `plugins/<name>/riffet-plugin.json` 中的 `version`。推送至 `main` 会自动构建索引并发布到 GitHub Pages，同时保留线上历史版本归档。
