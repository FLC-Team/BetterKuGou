# Audio effects native host

独立 C++17 辅助进程，在同一条立体声链上处理内置 EQ、Reverb、Delay 与本机已安装且架构匹配的 VST3。Electron 主进程负责启动和监督，第三方插件在原生宿主中加载。VST3 可以打开独立原生窗口，内置效果在应用设置页编辑。

## 目录与文件

- `src/`：协议、效果处理、插件生命周期、平台窗口、EQ 频谱和流式 BPM 算法；见 [src.md](src/src.md)。
- `tests/`：Node 原生协议/真实插件集成验证及实时速率长时间运行工具。
- `bin/`：忽略的 `${platform}-${arch}/bk-audio-host[.exe]` 与第三方许可证，供开发及打包读取。
- `CMakeLists.txt`：SDK hosting 库、KISS FFT、平台实现与静态 Windows CRT 构建。
- `.gitignore`：原生产物排除规则。

## 依赖和构建

构建脚本固定并核验 Git commit：VST3 SDK `v3.8.1_build_84`（MIT）、KISS FFT `131.2.0`（BSD-3-Clause）、nlohmann/json `v3.11.3`（MIT）。不安装系统组件；依赖源代码在根 `.cache/audio-effects/deps/`。发行目录的 `THIRD_PARTY_NOTICES.txt` 包含实际版权声明与许可证。

macOS 在根 CMake 的 `project()` 后、载入 SDK 子目录前启用 Objective-C++，使 SDK 自身的 `.mm` 目标与宿主共同继承编译规则；原生窗口及 SDK 模块仍使用 ARC 和 Cocoa。Windows/Linux 仅启用各自所需语言。

运行需要与宿主同架构的 VST3。构建需要 Git、Node、CMake 3.25+ 和 C++17 工具链。Windows 使用 Visual Studio C++ 与 Windows SDK；macOS 使用 Xcode/Clang/Cocoa；Linux 使用 C++ 编译器和 X11 开发库，窗口要求 X11 或 XWayland。原生 Wayland 不在首版支持范围。

项目根目录已验证的构建/检查入口：

```text
node scripts/build-audio-effects.cjs
node --test native/audio-effects/tests/host.test.cjs
```

可用 `--arch=x64|ia32|arm64` 指定受支持平台目标。Windows 默认 Visual Studio generator 自动选择目标架构；设置 `BK_NATIVE_GENERATOR=Ninja` 时必须使用匹配的编译器开发环境，所有目标均必须通过 `VSCMD_ARG_TGT_ARCH` 校验（x86 对应 ia32）。`CMAKE` 可指定 CMake 可执行文件。macOS 支持 x64/arm64；Linux 要在同架构 runner 构建。非当前架构不在构建机上执行自测。

Windows 同时构建 `bk-audio-output.exe`，随对应架构的插件宿主分发。该程序使用 Windows SDK 的 WASAPI 和 AVRT，运行时不加载 VST 插件。

## Windows 音频输出

`--list` 枚举启用的播放端点。`--stream` 接收选择的端点、共享或独占模式和 Web Audio 当前采样率，空 ID 表示打开时的系统默认多媒体设备。独占使用驱动支持的立体声格式，同一采样率下依次尝试 float 和整数 PCM。共享模式由 Windows 完成必要的格式转换。音量和音效在播放器图内处理。

数据沿用 8 字节长度头和 JSON/PCM 帧。每个 `pcm` 帧含 512 个左声道和 512 个右声道 Float32 采样。utility 和原生端分别限制在途帧，原生设备线程在 WASAPI 播放缓冲区可写时消费。包含 `renderedFrames` 和 `queuedFrames` 的回执基于 `IAudioClock`，分别表示当前代次实际播放以及仍在原生队列或设备缓冲中的输入帧。跳转的 `flush` 停止并清空设备缓冲，确认新的代次后再接收 PCM。关掉流、父进程断开或设备故障均释放端点。

Windows 的 MSVC 与全部 SDK 静态库统一使用静态 CRT，宿主本身不依赖外置 VCRUNTIME/MSVCP。插件自身依赖仍由插件安装负责。本机已验证 Windows x64 构建和运行；macOS、Linux、Windows ia32/arm64 需要对应平台运行验证。

## 协议

`--scan PATH` 在独立扫描进程输出 JSON 数组；同模块不同 AudioEffect ClassID 分别返回，Instrument 子类别标为 `isEffect:false`。仅完成模块/控制器初始化并检测是否存在编辑器；这不代表授权有效或声音一定可用。

`--host` / `--echo` 的 stdin/stdout 是二进制帧：小端 uint32 JSON 字节数、小端 uint32 PCM 字节数、UTF-8 JSON、planar float32 PCM。JSON 上限 32 MiB，PCM 上限 1 MiB。插件 stdout 被重定向 stderr，协议独占原始 stdout。

控制请求 `{id,command,...}` 返回 `{id,ok,result,error}`。命令包括 `configure`、`openEditor`、`closeEditor`、`setBypass`、`getState`、`setState`、`getParameters`、`setParameter`、`flush`、`transport`、`shutdown`。处理音频块为 `{type:'audio',generation,sequence,frames,sampleRate,channels:2,tempo,tempoValid,position,playing}` 和 PCM；响应保留标识并附 `latencySamples`。`position` 单位为秒。

`configure` 接收 sampleRate、maxBlockSize 和最多 64 个效果节点，按数组顺序处理。VST3 节点为 `{instanceId,path,classId,bypassed,state}`，相同实例 ID、路径和 ClassID 复用插件与窗口；只在新实例创建时恢复 state。状态由 component/controller 两个 base64 字符串组成，合计原始状态上限 23 MiB，超过上限返回未保存错误。

内置节点为 `{instanceId,builtin,bypassed,parameters}`，builtin 为 `eq`、`reverb` 或 `delay`。同一实例和类型在重排及块长更改时复用，设备采样率变化时以最新参数重建 DSP。实时修改通过 `setBuiltinParameters {instanceId,parameters}` 提交完整快照，数字必须有限，DSP 在控制线程计算系数并在处理时平滑衔接。内置算法报告的处理延迟为零，预延迟、混响及回声依照实际模型计入尾音。跳转与停止沿用链的 flush，清空内置处理状态。

`setBuiltinSpectrum {instanceId,subscriptionId}` 订阅一项 EQ，instanceId 为 null 时停止。宿主从该实例前后分别采样，以声道功率平均计算分析频段，按实际采样率以最多 25 Hz 发布 `{type:'builtin-spectrum',instanceId,subscriptionId,generation,sampleRate,frequencies,before,after}`。频率单位是 Hz，幅值为 dBFS。分析线程只处理最新快照，传输积压时丢弃频谱帧，保留音频与控制消息。实例移除、跳转和采样率变化会使旧分析缓存失效。

`status` 事件包含整链 `latencySamples` 和 `tailSamples`，有效实例串联保守累加；无限尾音用 -1。`editor` 事件含 instanceId/open，`parameters` 事件含变化或 invalidated，`tempo` 事件含 trackId/generation/bpm/confidence/status/algorithmVersion。GUI 配置暂占用链时音频回复 `bypassed:true`，保持最后稳定延迟；调用方只确认该块并回退干声，不能把它当有效 wet 音频。

## 内置 DSP

- **EQ** 支持最多 20 个节点。钟形、高架和低架使用 biquad，低切和高切为 12/24/36/48 dB/oct 的 Butterworth 多级滤波。频率以 Hz、增益以 dB 传入；系数频率上限为实际采样率的 47.5%。滤波组切换及旁通使用短淡变。
- **Reverb** 先整形湿声，再经过预延迟和早期反射。后期延迟单独控制扩散尾声的进入时间。反馈网络按空间大小、调制、扩散和衰减形成尾音。低频与高频按交叉频率互补分离，分别应用衰减系数，合并后统一施加阻尼以防止交叉频段自激。干音、早期反射与湿声独立混合。
- **Delay** 使用插值延迟线及湿声低切、高切，反馈限制为 98%。时值修改在两读头间淡变，调制深度和速度分别控制。混响量作用在回声的湿声支路，干湿分别混合。

## 线程和保障

主线程承担插件/控制器创建、状态和窗口生命周期；音频处理、BPM 分析、协议读取与写出分别使用后台线程。队列有上限；音频线程不会等待 GUI 链互斥锁。参数通过有界原子队列传送，控制器/处理器后台消息转发到 GUI 线程。aux 音频总线和 MIDI 事件总线禁用，主输入/输出必须是立体声。优先 float32，不支持时协商 float64 并转换。

暂停时后台处理线程用零样本 VST3 参数 flush 提交待处理参数；`getState` 先等待该线程的屏障确认，不能把音频 process 移到 GUI 线程。读管道 EOF 或写管道断开后启动 2 秒退出看门狗，即使插件 process/terminate 永久挂住也不会留下失去监督的孤儿进程。正常停止仍优先释放插件和窗口；写线程完成关闭回执后只刷新独立协议流再退出，不能全局刷新仍由读线程阻塞持锁的 stdin。

播放位置/tempo 有效性传入 ProcessContext；音乐位置仅是从歌曲起点按固定速度计算的网格，不能解释为检测到强拍。`transport` 保留插件状态，只有显式 `flush` 重置处理缓冲。编辑器关闭不卸载实例。

BPM 使用实际 sample rate 的约 46 ms Hann/FFT、约 100 Hz 正谱通量、40–240 BPM 自相关和 32 秒滚动包络；先过滤持续音的微小窗口相位波动，至少约 24 秒且连续三次估计稳定才发布 detected。静音不确认 BPM，跳转/曲目/代次改变重置。首版仅固定速度估计，不能保证复杂节奏、弱鼓点、变速曲或半倍/双倍速度选择正确；手动覆盖由上层优先处理。

## 真实插件和长时间验证

`host.test.cjs` 默认验证已构建宿主的 BPM、协议、错误边界、孤儿退出及三种内置效果的真实 PCM 输出；没有二进制时明确 skip。真实插件测试需显式设置 `BK_AUDIO_TEST_PLUGINS=1`、`BK_TEST_EQ_PLUGIN`（已授权 FabFilter Pro-Q 4）、`BK_TEST_SERUM_PLUGIN`（Serum 2 模块路径），然后运行同一 Node 测试入口。需要有效授权和可访问正常用户插件配置的运行环境，过期试用或受限环境下的静音不能作为宿主处理正确性的验证。真实测试覆盖 Output Level 的声音影响、播放与暂停下状态恢复、实例复用、整链输出、Linear Phase 动态延迟、独立编辑器及与内置节点共存。

`soak.cjs` 通过合成信号以 48 kHz/512 块实时速度驱动 Serum FX 和分析，不向声卡输出，不读取用户歌曲。设置 `BK_TEST_SERUM_PLUGIN` 后可运行 `node native/audio-effects/tests/soak.cjs`，默认 1800 秒；`BK_SOAK_SECONDS` 可调时间，`BK_TEST_HOST_BINARY` 可指定隔离缓存副本以免阻碍开发重链接。报告块数、旁通块、非有限值、最大往返耗时和 Windows RSS；此脚本的定时器/进程内存查询带来的调度延迟不等于设备音频 underrun。
