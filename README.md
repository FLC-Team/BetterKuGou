# BetterKuGou


> 本项目前端与客户端由本仓库维护，后端接口基于 [MakcRe/KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi) 项目，致谢原作者的开源贡献。

[![GitHub release](https://img.shields.io/github/v/release/FLC-Team/BetterKuGou)](https://github.com/FLC-Team/BetterKuGou/releases)
[![GitHub stars](https://img.shields.io/github/stars/FLC-Team/BetterKuGou)](https://github.com/FLC-Team/BetterKuGou/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> 第三方跨平台酷狗音乐客户端，界面简洁，支持主题与播放行为自定义。

## 软件特点
- **界面简洁**：极致简约风格，专注音乐体验
- **高度自定义**：支持多种主题、配色、布局，用户可深度定制
- **动画全覆盖**：全局动画效果，交互流畅自然
- **VST3 音频效果**：串联本机效果器、打开原生编辑窗口，自定义聆听音色
- **无广告**：纯净体验
- **多平台支持**：Windows、macOS、Linux

## 更新日志
详见 [updata_log.md](./updata_log.md)。

## 快速开始

### 下载安装

前往 [Releases](https://github.com/FLC-Team/BetterKuGou/releases)，按系统和架构选包。新版发布的文件名带平台和架构。

| 平台 | 架构 | 文件名 |
| --- | --- | --- |
| Windows | x64、x86（文件名 `ia32`）、ARM64 | `BetterKuGou-v<版本>-win-<架构>-setup.exe` |
| macOS | Intel（x64）、Apple Silicon（ARM64） | `BetterKuGou-v<版本>-mac-<架构>.dmg` |
| Linux | x64、ARM64 | `BetterKuGou-v<版本>-linux-<架构>` 加 `.AppImage`、`.deb` 或 `.rpm` |

### 检查与下载更新

桌面客户端中打开“设置 → 更新与备份 → 应用更新”，可手动检查版本、查看更新说明、下载更新包或取消任务。检查与下载使用系统代理设置，优先访问 GitHub 官方发布。官方连接失败或包体持续过慢时可以回退镜像。下载或复用缓存前，应用会向 GitHub 核对资产与 SHA-256。GitHub 无法提供校验信息时会提示下载失败。 [FLC-Team/BetterKuGou 官方发布](https://github.com/FLC-Team/BetterKuGou/releases)

默认开启自动检查，启动 10 秒后检查，此后每 24 小时一次。自动下载默认关闭，可在此开启。更新按当前运行的客户端架构选包，历史 Windows 通用安装包也可识别。Linux 优先选择当前安装格式的最新可用版本，自动下载需要匹配已识别的安装格式。更新渠道默认“正式版”，同时排除 GitHub 预发布标记和版本号中的预发布后缀。“测试版”同时包含正式版与预发布。渠道与开关保存成功后生效，应用只提供高于当前版本的更新。

下载完成不会自动安装或退出应用。离开设置页后下载继续，重新进入可查看进度。安装包保存在应用用户数据目录下的 `updates` 文件夹。

**Windows 快速更新**　客户端和更新包都支持快速更新时，点击「安装更新」即可在后台准备新版。期间可以继续听歌、切歌，也可以取消准备。

- **立即重启**会保存设置和播放进度，更新成功后打开新版。播放会话按原来的恢复偏好加载。
- **稍后重启**会保留「立即重启」入口。下次选择退出程序或从托盘退出时完成更新，应用保持关闭。最小化到托盘仍会继续播放。

若 Windows 要求管理员授权或确认备份，请按安装器提示操作。未能完成快速更新时，可重试或选择「手动安装」。旧版客户端首次升级仍需手动安装。macOS 和 Linux 继续使用原有方式，确认后打开 DMG、DEB 或 RPM，AppImage 通过「打开所在文件夹」自行替换。

### 歌单与离线缓存

首次打开歌单会保存完整曲目列表；首次实际播放歌曲时才缓存音频、歌词和翻译，封面在加载时缓存。不会预先下载整张歌单。重启或断网后，可从“我喜欢”和最近打开的 10 个歌单进入，标有“离线可用”的歌曲可直接播放。

在“设置 → 下载与缓存 → 查看离线歌曲”中，可以找到从搜索或推荐页听过并已缓存的歌，按首播放或移除。这里也可关闭自动缓存、调整容量与并发、查看占用或清理本账号缓存。默认开启、2GB 上限、3 个并发，音质跟随播放偏好。新内容确定放得下时才回收较久未用的文件，正在播放的文件保留至播放结束。清理后保留歌单列表，再次播放才重新积累。

缓存保存在应用用户数据目录的 `offline-playlists` 文件夹。退出账号后停止缓存并隐藏私有内容，原账号重新登录后可继续使用；缓存故障、歌词或封面缺失不阻断正常播放。

### 一起听

登录后点击侧栏的耳机图标，打开「一起听」。如果酷狗提示需要概念版登录，点击「概念版扫码授权」，用同一账号扫码。授权仅在当前客户端会话中使用。

- 和朋友听歌时，先在播放器里选一首曲库歌曲，再点「创建众乐房」，填写房名并确认选曲。房间默认为最多 5 人的私密房，只会提交所选歌曲。点击房号即可复制，朋友在「众乐房」输入房号加入。
- 可以直接加入推荐众乐房或自习室。房主通过播放栏控制切歌、暂停和进度，听众可以本地暂停，恢复时追上房间进度。众乐房支持点歌与处理申请，聊天是否可用取决于房间设置。
- 切换页面继续跟听，点击侧栏耳机或播放栏的列表按钮返回房间。离房后回到原来的个人队列和进度，保持暂停。播放仍受各自账号的曲目权限限制。

### 搜索与账号资料

空搜索框展示最近 20 条已提交的搜索词，按账号保存在本机，重启后保留；可点击复用或清空历史。列表及播放队列中的歌名，单击约 500ms 后搜索，双击播放并取消待执行的搜索；键盘激活立即搜索。

登录后从标题栏或侧栏账号菜单打开“编辑资料”，可将昵称、个性签名、性别和生日同步保存到酷狗；失败保留草稿，确认成功后更新本机账号显示。资料接口沿用上游 HTTP 协议，界面会提示勿填写敏感信息；此入口暂不提供头像上传。

### VST3 音频效果

打开“设置 → 聆听 → 音频效果”，扫描已安装的插件或添加自选目录，将效果器加入效果链；可排序、旁路、打开原生编辑窗口及设置置顶。插件参数与效果链自动保存在本机。支持当前歌曲 BPM 自动估算、手动覆盖和倍速/半速修正，供插件节拍同步使用，不改变歌曲播放速度。

仅支持与客户端同平台、同架构的 VST3 立体声效果器；不支持 VST2、MIDI 乐器或跨架构桥接。插件需另行安装并具备有效授权。Linux 原生编辑窗口需要 X11/XWayland。音效增加约 64ms 桥接缓冲及插件自身延迟；插件异常时回退原声，可在设置中重试。

### 安装与覆盖升级

- Windows：首次安装选择安装范围，可新建专用文件夹或选用空文件夹，再确认许可证。所有用户安装也可选择其他本地盘上的普通空文件夹。再次运行会识别已有版本，提供更新、同版重装或额外确认后的降级。升级沿用通过安全检查的原位置和范围。两种范围同时存在时会提示先处理冲突。安装完成后由用户点击启动。
- Windows 升级时：在安装器点击更新后，支持协作的客户端先保存设置和播放会话并正常退出。旧版、保存失败或超时会提示手动退出并重试，不强制结束进程。首次更新到支持该流程的版本时，需要从托盘退出旧版。
- macOS：打开 DMG，将应用拖入 Applications。覆盖升级前先退出 BetterKuGou，再拖入并按 Finder 提示替换。
- Linux：DEB/RPM 使用系统安装工具安装或升级，操作前先退出应用；AppImage 先退出旧版，再用新版文件替换，赋予可执行权限后重新运行。

Linux 系统包的安装操作使用管理员权限，启动客户端时使用普通桌面用户执行 `betterkugou`。安装器为 `chrome-sandbox` 设置 `root:root` 与 `4755`，不需要把整个 `/opt/BetterKuGou` 目录改为用户所有，也不要使用 `sudo betterkugou`。DEB/RPM 通过包管理器检查运行依赖及二进制所需版本；版本不足时升级系统库或选用兼容系统构建的安装包，不要强行忽略依赖。客户端自带 Node.js 运行环境，无需另装系统 Node.js。AppImage 不经过系统包依赖解析，仍需兼容的系统库与可用的沙箱环境。

Windows 安装器先验证并解包新版，再替换程序目录。替换失败时恢复旧版程序。遇到旧安装或混有额外文件的目录，确认后会把旧目录保留在同一磁盘的备份位置。卸载按安装文件清单清理，保留目录中另行添加的文件及应用设置。降级保留数据，旧版本可能无法读取新版设置。Windows 安装需要交互确认。

### 源码运行

1. 克隆仓库
   ```bash
   git clone https://github.com/FLC-Team/BetterKuGou.git
   cd BetterKuGou
   ```
2. 安装依赖
   ```bash
   npm install
   ```
   该命令会自动安装根项目以及 `KuGouMusicApi/` 的生产依赖。
3. 构建原生音效宿主
   ```bash
   npm run build:audio-effects
   ```
   需要 Git、CMake 3.25+ 和 C++17 工具链；Windows 使用 Visual Studio C++ 与 Windows SDK，macOS 使用 Xcode/Clang，Linux 需要 X11 开发库。详情见 [原生音效文档](native/audio-effects/audio-effects.md)。
4. 启动开发环境
   ```bash
   npm run electron:dev
   ```
   Vite、Electron 和本地 API（`localhost:6500`）会一起启动。
5. 打包构建
   ```bash
   npm run dist:win   # Windows
   npm run dist:mac   # macOS
   npm run dist:linux # Linux
   ```

仅验证界面与 Electron 编译时可运行 `npm run build`。打包会自动构建目标架构的原生音效宿主，最终安装包输出到 `release/`。
Linux 构建需要 `binutils`，DEB 还需要 `dpkg-dev`。打包钩子从 Electron、音频宿主及随包动态库读取实际系统库版本要求；DEB 使用 `dpkg-shlibdeps`，RPM 从 ELF 读取 SONAME 与符号版本，过滤应用自带库。无法确认版本要求时阻止打包。

安装界面维护见 [安装模块速查](installer/installer.md)。Windows 下可使用 `pwsh -NoProfile -File scripts/generate-installer-assets.ps1` 从公共 Logo 重新生成安装图像；macOS/Linux 打包直接使用已提交资源。

## 项目架构

- `src/`：Vue 3 界面、播放与歌词逻辑
- `electron/`：窗口、托盘、设置、快捷键和桌面歌词
- `KuGouMusicApi/`：随应用启动的本地 API 服务

项目入口、命令和保障见 [BK.md](./BK.md)，架构总览见 [PROJECT_STRUCTURE.md](./PROJECT_STRUCTURE.md)。Agent 工作规范见 [AGENTS.md](./AGENTS.md)，长期要求见 [agent.md](./agent.md)。

开发检查命令：

```bash
npm run check  # JS/Vue/HTML 语法、重复对象成员和本地引用
npm test      # 业务状态、Vue 事件流和本地 HTTP 回归
npm run build # Vue 与 Electron 构建
```

日志默认 `info`；需要诊断时设置 `BK_LOG_LEVEL=trace`。登录凭证和敏感参数不输出到日志。

## 自定义
- 支持主题切换、配色自定义、布局调整
- 丰富的动画 API，轻松实现全局动效
在“设置 → 自定义功能 → 主题与配色”选择主题、导入 `.bk-theme.json` 文件，或导出当前主题分享给其他用户。原深色/浅色及跟随系统、自定义配色继续可用。

主题制作请查看 [主题包文档](src/themes/themes.md)，可先导入 [松林夜色示例](src/themes/example.bk-theme.json)。


## 贡献指南
欢迎任何形式的贡献！
1. Fork 本仓库
2. 新建分支 (`git checkout -b feature/xxx`)
3. 提交更改 (`git commit -am 'feat: xxx'`)
4. 推送分支 (`git push origin feature/xxx`)
5. 提交 Pull Request

## 常见问题

- Linux 日志出现 `connect ECONNREFUSED 127.0.0.1:7897`：后端继承了系统或终端中的代理配置，但该端口没有可用代理。启动对应代理，或仅本次清除代理环境后运行：

  ```bash
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
    -u http_proxy -u https_proxy -u all_proxy \
    -u NPM_CONFIG_PROXY -u NPM_CONFIG_HTTP_PROXY -u NPM_CONFIG_HTTPS_PROXY \
    -u npm_config_proxy -u npm_config_http_proxy -u npm_config_https_proxy \
    betterkugou
  ```

- 登录后自动识别账号对应的「我喜欢」歌单。仅在无法确定收藏歌单时，打开「我喜欢」并点选一次对应候选。

- Q: 使用什么账号登录？
- A: 使用酷狗账号登录，所有的数据都会从酷狗服务器获取

- Q: 账号有没有泄露风险？
- A: 登录请求由本机 API 向酷狗服务发起，账号密码在登录模块中加密处理。客户端在本机保存登录状态，日志会对凭证和敏感参数脱敏。

- Q: 数据是同步的吗？
- A: 是的，数据会自动同步到酷狗账号，登录酷狗客户端也会出现同步数据

- Q：会出手机端吗？
- A: 暂不支持手机端，但是后续考虑在移动设备上适配单独的移动端版本。

## 后续规划
[TodoList](https://github.com/YuanXiaCN/BetterKuGou/blob/master/todo)

## 许可证

本项目基于 MIT License 开源，详见 [LICENSE](LICENSE)。

## 致谢
- **所有使用的用户**：感谢你们的支持与反馈！
- **白砂**：参与多种主题配色编写。
- **[MakcRe/KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi)**：项目后端接口来源，感谢原作者开源。

