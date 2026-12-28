# dsh-thinking-translation — 思考翻译插件

让模型的**思考过程**直接显示成中文。`dsh-thinking-translation` 把每条回复里展开的思考就地翻译，
原文一键可切换回来，流式输出时也能边生成边翻译。

> English docs: [README.md](./README.md)

```
Thinking ▸ The user wants a SQL migration that keeps the old index usable …
         ↓
思考     ▸ 用户想要一个 SQL 迁移，并且要保证旧索引仍然可用 …
```

## 它做什么

- **就地翻译**思考正文，不开侧栏、不复制粘贴、不弹第二个窗口。
- **流式友好**：按自然段切分，一段写完才发出去翻译，绝不会把半句话送去翻，
  正在生成的那一段保留原文显示。
- **原文永远可看**：一个按钮固定显示原文，再点一下回到译文，未翻译的文本从不丢弃。
- **两条免费通道**：Bing（edge.microsoft.com）与 Google（translate.googleapis.com），
  不需要 API Key、不需要账号、不需要代理。
- **按段缓存**在浏览器里：滚动、折叠/展开、重渲染都不会重复请求同一段文字。
- **目标语言任意**：`zh-Hans`、`zh-Hant`、`ja`、`en`、`ko`……默认简体中文。
- **不动模型**：请求、回复、会话日志在有/无此插件时逐字节一致，变的只有渲染。

## 安装

```bash
# 从 Release 上的 tarball 装（现在就能用）
dsh plugin --profile web add \
  https://github.com/2426770445/dsh-thinking-translation/releases/download/v1.2.0/dsh-thinking-translation-1.2.0.tgz

# 从 git 仓库装
dsh plugin --profile web add github:2426770445/dsh-thinking-translation

# 从 npm 装（包发布之后可用）
dsh plugin --profile web add dsh-thinking-translation
```

因为包清单里声明了 `dsh.bundle.patch`，`dsh plugin add` 会在安装的同时把它
自动加进 `dsh.profile.bundles`，装完重启 Harness 即可。

想用图形界面：在 `dshmarket` 插件市场里搜 **思考翻译** / **Thinking Translator** 安装，
效果一样。

## 设置项

**设置 → 思考翻译**：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 翻译通道 | `bing` | 可选 `bing` / `google`，都不需要 key |
| 目标语言 | `zh-Hans` | 也支持 `zh-Hant`、`ja`、`en` 等任意 BCP-47 标签 |
| 单次请求字符上限 | `4000` | 200–8000，超长段落自动切块 |
| 思考流式输出时自动翻译 | 开 | 关掉则只在手动操作时翻译 |
| 默认显示译文 | 开 | 关掉则先显示原文，需要时再切译文 |

偏好存在 `<dsh home>/thinking-translation.json` —— 一个小 JSON 文件，删掉无副作用，也可以
直接拷到别的机器上。

## 接口

宿主半边在 Harness 同源下提供三个路由，受 DSH 宿主准入、会话 cookie 与 CSRF 头保护：

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/api/thinking-translation/health` | GET | 返回 `{ ok, data: { version, providers } }` |
| `/api/thinking-translation/prefs` | GET / POST | 读取或合并写入偏好文档 |
| `/api/thinking-translation/translate` | POST | `{ text, provider?, targetLanguage? }` → `{ text, provider, targetLanguage, cached }` |

宿主准入按版本自适应：

- **DSH 0.3.x** — 三条路由都声明 `auth: 'required'`，由宿主 WebServer 先完成鉴权并把通过准入的
  Peer 作为第三个参数传给 handler；handler 只服务 `peer.principal.kind === 'owner'`，
  其它 principal 返回 `403 OWNER_REQUIRED`，未登录的浏览器在进入 handler 之前就会收到宿主自己的
  `401` / `403` / `503`。
- **DSH 0.2.x** — `webServer.register` 的路由先于宿主 `/api` 准入门派发，因此插件直接调用宿主的
  `connection.requestRejection(req)`（与宿主自用路由同一套 Origin/Peer 围栏），其 `401` / `403`
  以 `HOST_REJECTED` 返回。既没有 Peer 也没有可用的判定来源时默认拒绝，返回
  `503 HOST_ADMISSION_UNAVAILABLE`。

在此之上，非 `GET` 请求必须带 `x-dsh-plugin: thinking-translation`；任何请求只要 `Origin` / `Referer`
与它到达时的 `Host` 不一致都会被拒绝。响应统一为
`{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`，错误码包括
`EMPTY_TEXT`、`TEXT_LIMIT`、`UNKNOWN_PROVIDER`、`CSRF_HEADER_REQUIRED`、
`ORIGIN_REJECTED`、`HOST_REJECTED`、`OWNER_REQUIRED`、`HOST_ADMISSION_UNAVAILABLE`、
`UPSTREAM_TIMEOUT`、`UPSTREAM_TOO_LARGE`、`UPSTREAM_INVALID`。

## 兼容性

- 需要 DSH `>= 0.2.2-rc.5 < 0.4.0-0`、Node `>= 20`，支持 `web` 与 `desktop` 两种 profile；
  已在 DSH `0.2.2-rc.5` 与 `0.3.0-rc.4` 上验证。
- 注册到 `conversation.chat.reasoning.body`，优先级**低于官方渲染器**，
  因此只替换思考正文，不碰其它槽位；卸载后官方渲染立刻回来。
- 与官方 `@deepseek-ai/dsh-experimental-cot-translation` bundle 会争同一个思考正文槽位，
  两者只留一个。本插件不依赖它、不 import 它，也不需要它。
- 无构建步骤：`index.js`、`client.js`、`packages/thinking-translation-host/lib/` 都是可直接加载的 ESM。

## 卸载

```bash
dsh plugin --profile web remove dsh-thinking-translation
```

卸载后思考正文立刻回落到官方渲染器，偏好文件可删可留。

## 隐私

思考文本只会发给你选定的那个公开翻译端点，不发往别处；不会写回会话，
不收集任何统计，除了你的偏好设置之外不在磁盘留任何文本。

## 许可

MIT
