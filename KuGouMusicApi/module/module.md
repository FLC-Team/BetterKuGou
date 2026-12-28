# module 速查

## 职责

公开 JavaScript 文件各自实现一个酷狗接口适配。服务按文件名将下划线转换为路由分段，以下划线开头的辅助模块供内部调用。模块接收已合并参数与上游请求函数，返回 HTTP 状态、响应体、Cookie 和可选响应头。

## 重要文件与约定

- `login*.js`、`captcha_sent.js`：登录、验证码与登录状态协议，沿用现有加解密工具。
- `login_qr_key.js` 和 `login_qr_check.js` 可同时传入 `platform=lite` 获取概念版授权。`_listen_together_common.js` 为 `listen_together_*.js` 固定单次请求使用概念版参数，按 `operation` 路由到众乐房、自习室、房间、聊天和发现模块的操作，认证令牌与数字账号取自显式凭证。
- `register_dev.js` 返回的 `data.dfid` 由桌面服务按设备保管。`song_url*.js` 和手机登录沿用传入的设备，缺少 dfid 时使用协议占位值。合并授权取址的两步使用同一份 Cookie，授权失败时终止取址。
- `user_detail.js`：读取当前账号资料。`user_update.js`：校验登录和昵称、签名、性别、生日，按上游独立用户服务进行 RSA 认证。`user_update_avatar.js`：登录后上传图片，使用已上传的头像文件名调用资料写入逻辑。
- `user_playlist.js`、`playlist_track_all*.js`：账号目录和公开/自有曲目读取，保留不同资源 ID 的语义。
- `playlist_add.js`、`playlist_del.js`、`playlist_tracks_add.js`、`playlist_tracks_del.js`：歌单和所选条目的写操作，结构化参数校验先于上游调用。
- `playlist_pic_upload.js`：校验图片大小和格式并上传封面。HTTP 调用从请求体读取图片字节。
- 其他音乐、歌词、歌手、专辑、排行、评论和云盘模块按现有接口文件各自提供请求适配，不在此层建立新的账号或缓存状态。

## 关键保障与验证

模块复用 `../util` 的请求、签名及加解密能力；无效输入应在网络请求前拒绝。资料模块仅接收明确变化的字段，空签名/生日保留清空含义，不记录资料正文或凭证。接口说明见上级 `docs/README.md`，类型见上级 `interface.d.ts`。

项目根目录 `node --test tests/profile.test.cjs tests/library-api.test.cjs` 验证模块请求边界与校验，不调用真实账号服务。完整运行方式见上级速查。
