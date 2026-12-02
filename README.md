# linkding for Dopame OS

## 原项目

- 地址：https://github.com/sissbruecker/linkding
- 版本：标签 `v1.47.0`，提交 `24b5ad6cc9bde497b5d1b1e86aed5a2fb7d25c2f`
- 许可证：MIT（仓库根目录的 `LICENSE`，版权所有 Sascha Ißbrücker）
- 本仓库的改动同样按 MIT 公开

## 改了什么

原项目以 git 子模块放在 `upstream/`，固定在上面的提交。构建时 `scripts/prepare.mjs`（`bun install` 会运行它）把子模块复制到 `build/linkding/`，再打补丁、盖上 `overlay/`。不直接改子模块里的历史。

- `patches/0001-version-file.patch`：`version.txt` 按源码位置读取，不依赖进程的当前目录。应用的工作数据在数据目录，安装目录和数据目录不是同一个地方。
- `patches/0002-dopame-hooks.patch`：在 `bookmarks/urls.py` 挂上首次创建管理员、批量收录、未读周报、Markdown 导出、链接检查，以及给总管调用的 JSON 接口。在导航里加上 Tools 菜单。给搜索框、归档按钮、多选框和批量编辑按钮补上可读的名字，方便总管按语义操作。
- `overlay/bookmarks/settings/custom.py`：替换上游预留的 `bookmarks/settings/custom.py`（上游注释写明这个文件就是用来挂自定义设置的）。数据库、Huey 队列、站点图标、预览和附件都改到环境变量 `LD_DATA_DIR`，也就是应用数据目录，不写安装目录。密码只要求至少 8 位。`CSRF_TRUSTED_ORIGINS` 包含 `http://acde.local`。
- `overlay/bookmarks/dopame/`：首次启动时如果还没有用户，页面会进到「创建管理员」；以及上面四个新功能和五个 JSON 接口。中间件把 `/dopame/actions.js` 插进每个 HTML 页面。
- `overlay/bookmarks/templates/dopame/`：这些页面的模板。
- `src/server.js`：很薄的 JS 后端。用随包的 CPython 跑迁移，拉起 gunicorn 和 Huey，再把窗口的 HTTP 反代给 Django。`/static/` 由它从收集好的静态文件以及数据目录里的图标目录提供。
- `src/dopame-actions.js`：在页面里用 `acde:actions` 登记总管可调用的功能。
- `acde.config.jsonc`：应用 id 是 `linkding`，入口是 `/`（页面由后端渲染）。`backend.files` 带上 `runtime/python`、`build/linkding` 和 `src/dopame-actions.js`。
- 模板里的 acdev 从 0.1.3 调到 1.2.3。0.1.3 的配置还没有 `backend.files` 和 `actions`，选手指南和清单页「迁移前先读」要求用这两项。

没有改 linkding 的书签模型。SQLite 还是原来的库，只是文件换了位置。

## 服务

随包带的：

- CPython 3.13.18（Astral `python-build-standalone` `20261201` 的 `x86_64-unknown-linux-gnu` `install_only_stripped`）。校验和写在 `scripts/prepare.mjs`。`acdev build` 会提示后端大约 172 MB，这是解释器和依赖的体积，不是多打进去的无关文件。
- linkding `v1.47.0` 的运行依赖（Django、Django REST framework、Huey、BeautifulSoup、requests 等），见 `python/requirements.txt`。不装 uwsgi 和 supervisor：上游用它们是为了 Docker，这里改由 gunicorn 提供 HTTP。
- gunicorn，监听应用私有套接字目录里的 `ld.sock`（`$ACDE_APP_SOCKETS/ld.sock`，文件名 6 字节）。JS 后端把自己的 `listen(3000)` 交给运行时，运行时把它改写成 `$ACDE_APP_SOCKETS/3000.sock`。页面只访问这个 JS 后端；JS 后端再用 HTTP 过 `ld.sock` 转给 gunicorn。套接字完整路径超过 100 字节时，gunicorn 改为只绑 `127.0.0.1` 的空闲端口，端口在启动时选取，不写死。
- Huey 工作进程（`manage.py run_huey`），队列文件是应用数据目录里的 `tasks.sqlite3`。它负责后台拉图标；核心功能不依赖它。
- SQLite 数据库：`$ACDE_APP_DATA/linkding/db.sqlite3`。密钥、图标、预览、附件也在这个目录。

现场安装的：无。验收环境不需要另装数据库或其他服务。

联网：自动抓标题、描述、图标，以及「Check links」要访问外网。离线时添加书签可以手填标题。归档、搜索、登录都不需要外网。

## 核心功能怎么验

打开应用后，若还没有用户，会看到「创建管理员 Create administrator」。密码至少 8 位。

1. 创建管理员并登录：填写用户名、密码、确认密码，点「创建并登录 Create and log in」。应进入书签列表（标题是 Bookmarks）。退出后，用同一用户名和密码在 Login 页登录，应再次进入书签列表。
2. 添加带标签的书签：点 Add bookmark。URL 填 `https://example.com/`，Tags 填 `docs`（不要写 `#`），Title 可手填。点 Save。活跃列表里应出现这条书签，并带有标签 `docs`。
3. 按标签和关键字搜索：在搜索框（名字是 “Search bookmarks by words or #tags”）输入 `#docs` 后回车，应只留下带该标签的书签。再搜标题或描述里的一个词，应留下匹配的书签；搜一个不存在的词，列表里不应再出现它。
4. 归档：在该条书签的操作里点 Archive（可访问名字是 “Archive ” 加标题）。它应从活跃列表消失。打开 Bookmarks → Archived，应在归档列表里看到它。

## 新功能

- 批量收录（Tools → Bulk paste）：每行一条 URL，可加同一组标签，一次写入多条书签。验证：打开 Bulk paste，贴两行 `https://example.com/a` 和 `https://example.com/b`，Tags 填 `batch`，点 Save bookmarks。应看到 Saved 下列出两条，回到书签列表用 `#batch` 能搜到它们。
- 未读周报（Tools → Unread this week）：列出过去 7 天加入、未归档、仍标记未读的书签，并可一次标为已读。验证：添加书签时勾选 Mark as unread，打开 Unread this week 应看到它；点 Mark this week as read 后，该列表变为空。
- 导出 Markdown（Tools → Export Markdown）：按搜索词把未归档书签下载成 Markdown 列表。上游只有 Netscape HTML 导出。验证：Search 填 `#batch`，点 Download Markdown，下载的 `linkding.md` 里应有对应链接。
- 链接检查（Tools → Check links）：请求最近 20 条未归档书签并显示 HTTP 状态。需要联网。验证：先有一条指向 `https://example.com/` 的未归档书签，点 Check links，表里该行状态应为 `200`。

## 总管

总管能操作：

- 创建管理员页的输入框有关联的 label（用户名 Username、密码 Password、确认密码 Confirm password），提交按钮文字是「创建并登录 Create and log in」。
- 登录页沿用上游的 Username、Password 和 Login。
- 添加书签页的 URL、Tags、Title、Description 都有 label，保存按钮是 Save。
- 搜索框有 `aria-label="Search bookmarks by words or #tags"`，建议列表有 `aria-label="Search suggestions"`。
- 归档按钮的可访问名字是 `Archive` 加书签标题，取消归档是 `Unarchive` 加标题。多选框是 `Select` 加标题。批量编辑按钮有 `aria-label="Bulk edit"`。
- 书签列表使用 `role="list"` / `role="listitem"`。这些控件都是原生 `button`、`input`、`a` 或带 label 的控件。

总管能调用（`acde.config.jsonc` 的 `actions`，页面脚本 `src/dopame-actions.js`）：

- `create_admin`：创建管理员并登录
- `login`：用已有账号登录
- `add_bookmark`：添加带标签的书签
- `search_bookmarks`：按关键字和 `#标签` 搜索未归档书签
- `archive_bookmark`：按 id 或 url 归档

前四项覆盖全部四条核心功能，`login` 供管理员已经存在时使用。

## AI 工具

- Cursor 云端代理（模型 Grok 4.7）。参赛者要求用 Cursor 云端代理完成这次迁移，实现、打包脚本和本说明都由该代理编写。没有使用其他 AI 工具。
