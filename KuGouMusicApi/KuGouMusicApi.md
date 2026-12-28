# 本地酷狗 API 速查

## 职责与直接子目录

基于上游 KuGouMusicApi 1.6.3 提供本地音乐、登录和用户接口，由 Electron 管理启动与退出。内置源码固定到 [MakcRe/KuGouMusicApi 提交 `43136d7`](https://github.com/MakcRe/KuGouMusicApi/commit/43136d7efbdecf46db9f15669237f082a70e2e6d)。

- `module/`：各音乐及用户接口的上游请求实现，文件名映射为 HTTP 路由。
- `util/`：请求、签名、加解密、Cookie 与缓存等公共能力。
- `public/`：根路由及上游工具页面，包含页面引用的 JavaScript 和 WebAssembly。
- `docs/`：上游接口使用文档。
- `.github/`：上游仓库自动化配置。

`node_modules/` 为安装生成的依赖目录，不维护模块速查。

## 重要文件

- `app.js`：服务启动入口。桌面启动时检查 Electron 父进程存活，通过 Utility Process 消息上报绑定及冲突状态。独立启动支持 `--port`、`--platform` 和 `--proxy` 等上游命令行参数。启动失败输出异常上下文并设置失败退出码。
  桌面版接收主进程提交的网络路由，上游请求按该代理策略建立连接。独立启动继续读取命令行及环境配置。
- `index.js`：引用应用入口，供上游开发配置使用。
- `main.js`：程序调用入口，按模块文件导出接口函数，并暴露服务及请求能力。
- `server.js`：Express 构建、动态路由、参数适配、公开请求缓存、指定读取的上游超时与取消、脱敏日志和 HTTP 监听。
- `package.json`、`package-lock.json`：本地 API 的独立依赖声明与 npm 锁定文件；根项目 `postinstall` 安装其生产依赖。
- `.env.example`：环境变量示例；真实 `.env` 不进入版本控制。
- `interface.d.ts`：上游程序调用接口类型声明。
- `README.md`：上游项目与接口说明。
- `nodemon.json`、`tsconfig.json`、`Dockerfile`、`vercel.json`：上游开发、类型及部署配置；桌面应用采用 Electron Utility Process 启动。

## 核心函数与流程

- `getModulesDefinitions()`：枚举公开模块 `.js` 文件，默认将下划线替换为路由斜杠，支持显式路由映射；下划线开头的模块仅供内部调用。
- `constructServer(moduleDefs)`：构建 Express 中间件和路由；可注入模块定义以验证参数、缓存和响应行为。
- `getSafeRequestUrl()`：直接解析原始 URL，对敏感查询字段脱敏，避免提前解码改变参数边界。
- `startService()`：读取 `PORT`、`HOST` 并等待监听成功，返回带 `service` HTTP Server 句柄的应用。桌面入口对 `EADDRINUSE` 有界重试，独立运行及其他监听错误立即拒绝 Promise。

HTTP 请求 → CORS、设备 Cookie 和请求体解析 → 公开请求缓存 → 模块路由参数适配 → 上游请求工具 → 返回模块状态码、响应体、头及 Cookie。

## 兼容与安全保障

- 独立服务和程序调用通过 `util/device.js` 提供进程内默认设备，保留显式 Cookie。桌面服务通过 [util](util/util.md) 持久化设备并复核会话，只使用当前请求显式提供的账号，忽略 localhost 的浏览器 Cookie，也不向浏览器下发登录 Cookie。查询参数优先于请求体，原始请求体保留在 `body`。`application/octet-stream` 字节提供给模块的 `data`。
- `playlist_tracks_add` 接受 JSON `songs` 数组，校验 1–1000 项的曲名、hash 和数字 ID 后映射上游结构，保留曲名中的逗号与竖线；旧 `data` 分隔字符串继续兼容。非法结构在上游调用前返回 HTTP 400，不能回退为另一种写入。
- 自有歌单曲目 `/playlist/track/all/new` 使用真实 `listid`，请求上游 `/v4/get_list_all_file_v3`；公共曲目使用 `global_collection_id`，移除条目使用 `fileid`。`playhistory_upload` 接受秒级 `time` 并映射为上游 `ot`。
- 仅公开、无凭证、无请求体且使用默认设备标识的 GET 可缓存。缓存按 Origin 隔离，模块下发 Cookie 或验证响应时跳过缓存。
- 一起听和概念版授权二维码 POST 路由跳过公开缓存，在客户端断开或等待超过 7.5 秒时中止上游请求，超时不自动重放。一起听使用单次请求的概念版参数，与默认平台并发运行。
- 榜单、每日推荐、AI 推荐、用户歌单目录、公共与自有歌单曲目及 `GET /song/url` 从进入路由起最多等待上游 7.5 秒。客户端断开时取消上游请求，达到时限时本地返回 HTTP 504 `UPSTREAM_TIMEOUT`。
- `GET /song/url` 在首个上游请求开始后的 3 秒内遇到未收到 HTTP 响应的连接重置或超时时，沿同一网关、请求参数和代理用新连接重试一次。重试共享 7.5 秒总时限。连接重置返回 HTTP 502 `UPSTREAM_CONNECTION_RESET`，其他连接故障返回 HTTP 502 `UPSTREAM_NETWORK_ERROR`，异常上下文留在服务端脱敏日志。
- 这些读取在上游确实返回 HTTP 429 时，向客户端返回 HTTP 429 `UPSTREAM_RATE_LIMITED`，并在有有效值时暴露换算为秒、上限 120 秒的 `Retry-After`。桌面业务请求的 20017 须经独立只读接口确认才通知客户端退出，未确认返回 HTTP 502 `UPSTREAM_AUTH_UNCONFIRMED`。登录和独立 API 保留原有业务响应。
- 独立 API 的成功请求只在 `DEBUG` 时记录，错误日志沿用现有脱敏与异常上下文。桌面管理模式通过 `process.parentPort` 发送固定路由、HTTP 状态、有限错误码和耗时，不发送查询参数、请求数据、自由文本和响应正文。
- Token、密码、验证码、二维码 key、Cookie 及用户标识等查询字段脱敏，响应仍保持上游协议。
- 桌面应用固定监听 `localhost:6500`；独立服务的环境变量默认值不替代 Electron 的明确启动参数。
- `/user/update` 限定四项个人资料并在调用上游前校验身份和字段。`/user/update/avatar` 独立接收图片，上传后复用资料签名逻辑。HTTP 封面上传 `/playlist/pic/upload` 接收图片二进制请求体。
- 桌面安装包的 `resources/backend` 收录运行入口、路由与工具、公开页面及其 JavaScript 和 WebAssembly、依赖和许可证。打包规则排除本机 `.env`、npm 配置及常见密钥文件。

## 验证与运行

从项目根目录运行 `npm run electron:dev` 会随 Electron 启动后端。独立运行时进入本目录并执行 `npm start`，默认使用端口 6500。项目根目录的 `npm test` 使用注入模块和临时本地 HTTP 端口验证参数转发、缓存隔离、日志脱敏、读取超时与取消、限流响应及播放地址重试。`npm run check` 检查后端入口源码，`npm run build` 构建桌面应用。
