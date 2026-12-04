# 上架清单 / Publishing checklist

这份文件只给作者看，不会被 `npm pack` 打进包里（`files` 是白名单），也不参与插件运行。

---

## 0. 先决条件

| 需要 | 说明 |
| --- | --- |
| GitHub 账号 | 插件仓库要挂在它下面 |
| `git` | 已装（`C:\Program Files\Git\cmd\git.exe`） |
| `gh`（可选） | 本机没有，装不装都行；下面的命令用网页操作代替 |
| npm 账号（可选） | 不发 npm 也能收录，只是没有下载量数字 |

把下面所有 `2426770445` 换成你的 GitHub 用户名：

```powershell
$owner = "2426770445"
$pkg   = "E:\DSHSmallTalk\dsh-thinking-translation"
```

需要改的地方（一共 5 处，全在 `package.json` 和 `market-entry.yml`）：

```powershell
(Get-Content "$pkg\package.json" -Raw) -replace '2426770445', $owner | Set-Content "$pkg\package.json" -NoNewline -Encoding utf8
(Get-Content "$pkg\market-entry.yml" -Raw) -replace '2426770445', $owner | Set-Content "$pkg\market-entry.yml" -NoNewline -Encoding utf8
```

---

## 1. 建仓库并推上去

```powershell
cd E:\DSHSmallTalk\dsh-thinking-translation
git init -b main
git config user.name  "你的名字"
git config user.email "你的邮箱"
git add -A
git commit -m "dsh-thinking-translation 1.0.0: in-place reasoning translation for DeepSeek Harness"
git remote add origin "https://github.com/$owner/dsh-thinking-translation.git"
git push -u origin main
```

仓库要在 GitHub 上先建好（空仓库，不要勾 README），否则 `push` 会 404。

然后在仓库页面 **About → Topics** 加上 `dsh-plugin`（CI 会查这一项），顺便加 `deepseek-harness`、`cordis`。

> 仓库必须**创建满 1 天**才能通过市场 CI。今天就建好、明天再提 PR，是最省事的顺序。

---

## 2. 发版产物（二选一或都做）

### 2a. 发 GitHub Release 挂 tarball（推荐，国内用户不受镜像影响）

```powershell
$node = "C:\Program Files\nodejs\node.exe"
$pnpm = "D:\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
& $node $pnpm --dir "E:\DSHSmallTalk\dsh-thinking-translation" pack
```

产物 `dsh-thinking-translation-1.0.0.tgz`。到 GitHub 仓库 **Releases → Draft a new release**：

- Tag：`v1.0.0`
- 附件：上传 `dsh-thinking-translation-1.0.0.tgz`
- 发布

条目里的 `tarball:` 用**钉住 tag** 的写法，文件名带版本号在钉 tag 时是正常做法：

```yaml
tarball: https://github.com/2426770445/dsh-thinking-translation/releases/download/v1.0.0/dsh-thinking-translation-1.0.0.tgz
```

（若用 `releases/latest/download/`，附件名必须**不带版本号**，否则下次发版就 404。）

### 2b. 发 npm（可选）

```powershell
cd E:\DSHSmallTalk\dsh-thinking-translation
npm login
npm publish --access public
```

发完**不要**立刻提交条目。按市场贡献指南，新包名发布后可能只留一个 `0.0.0-stage` 占位，或者 tarball 几分钟内 404。确认这两件事都成立再走下一步：

```powershell
Invoke-RestMethod "https://registry.npmjs.org/dsh-thinking-translation" | Select-Object -ExpandProperty dist-tags
Invoke-WebRequest "https://registry.npmjs.org/dsh-thinking-translation/-/dsh-thinking-translation-1.0.0.tgz" -Method Head
```

`latest` 要等于 `1.0.0`，tarball 要能下载。若国内镜像卡在占位版：

```powershell
Invoke-WebRequest "https://registry.npmmirror.com/dsh-thinking-translation/sync" -Method Put
```

---

## 3. 自查：干净 profile 里真装一遍

不要拿现在这个已经装了一堆插件的 desktop 验证。

```powershell
$dshBin = "D:\DeepSeek Harness\resources\app\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js"
$node   = "C:\Program Files\nodejs\node.exe"

# 用 GitHub 源装（评审也会这么试）
& $node $dshBin plugin --profile coti18ncheck add "github:$owner/dsh-thinking-translation"
& $node $dshBin --profile coti18ncheck --dump-config | Select-String -Pattern "dsh-thinking-translation","thinking-translation"
```

`--dump-config` 里出现 `- id: thinking-translation` / `name: dsh-thinking-translation` 就算装上了。想顺手看界面：

```powershell
& $node $dshBin coti18ncheck --port 13500
```

打开 `http://127.0.0.1:13500/`，随便让模型思考一段，思考块右上角应出现「查看原文 / 查看译文」切换。

验完删掉临时 profile：`Remove-Item -Recurse -Force "E:\DSHData\home\profiles\coti18ncheck"`。

---

## 4. 提交市场条目

市场列表在 `awesome-dsh-plugin/awesome-dsh-plugin` 仓库，**一个插件一个 YAML**，文件名由 url 推出：

```
data/plugins/2426770445__dsh-thinking-translation.yml
```

内容就是本目录的 `market-entry.yml`（把占位替换掉）。字段规则：

| 字段 | 要求 |
| --- | --- |
| `url` | 必须是 `https://github.com/owner/repo` |
| `name` | `owner/repo`，作为链接文字 |
| `category` | 见下表，本插件用 `ui` |
| `description.en` | 必填、单行、以句号结尾；**含 `: ` 必须加引号** |
| `description.zh` | 可选，不写维护者会补 |
| `icon` | 必须是 GitHub 托管的 **png/jpg/jpeg/webp**，SVG 会被拒 |
| `tarball` | 可选，GitHub Release 的 https `.tgz` |

可用 `category`：`agi` `ui` `usage` `theme` `model` `identity` `session` `memory` `tools` `wsl` `browser` `vision` `voice` `docs` `skill` `workflow` `git` `notify` `dev` `security` `remote` `market` `fun`

本地先跑一遍 CI 那套校验（最接近预览的自查）：

```powershell
git clone https://github.com/awesome-dsh-plugin/awesome-dsh-plugin.git E:\DSHSmallTalk\_market
cd E:\DSHSmallTalk\_market
npm ci
# 把条目文件放进去
Copy-Item "E:\DSHSmallTalk\dsh-thinking-translation\market-entry.yml" "data\plugins\${owner}__dsh-thinking-translation.yml"
node scripts/generate-readme.mjs
```

这个脚本出错会非零退出并打印原因——文件名或 url 写错，在自己机器上就能看见。

然后开 PR：分支任意名，**只加这一个文件**，不要手工改 README（它们是生成的），一个 PR 最多 3 条。

---

## 5. 会被拒的坑（对着自查一遍）

- [ ] `package.json` 里有 `dsh.bundle.patch` —— ✅ 本插件有（市场最常见的拒因是只有 `dsh.client`）
- [ ] 仓库里有真实可跑的代码，不是占位/纯 README —— ✅
- [ ] 仓库创建满 1 天 —— ⚠️ 今天刚建的话明天再提
- [ ] 加了 `dsh-plugin` topic —— ⚠️ 手动
- [ ] 描述里没有营销词、没有夸大数字 —— ✅ 描述只说「就地翻译思考正文、可切回原文」
- [ ] `description.en` 单行、以句号结尾、含冒号时加引号 —— ✅ 无冒号
- [ ] icon 是 GitHub 上的位图 —— ⚠️ `assets/icon-512.png` 要先 push 上去，raw 链接才会通
- [ ] 官方 `@deepseek-ai/*` 包用 `peerDependencies` —— ✅ 本插件**零依赖**，一个官方包都不 require
- [ ] 不是纯聚合包 —— ✅ 自带翻译后端、缓存、HTTP 路由、设置页、思考正文渲染
- [ ] PR 没动别人的条目 —— ✅ 只加一个文件

---

## 6. 合并之后

网站自动重建，无需操作。想换截图：在自己仓库放 `screenshots.json`（1–8 张，相对路径，不能跳出插件目录），推上去即可，下次构建生效。

后续发版：改 `package.json` 的 `version` → `pnpm pack` → 发 Release → 条目里若钉了 tag 记得更新 `tarball` 路径。
