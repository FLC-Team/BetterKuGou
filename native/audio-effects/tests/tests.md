# Native host tests

- `host.test.cjs` 验证二进制协议、BPM、内置 EQ 滤波及前后频谱、Delay 回声和 Reverb 尾音。显式启用真实插件测试后同时验证 EQ/Serum 双实例、参数、状态恢复、配置复用、编辑器和内置节点共存。正常关闭保持父进程 stdin 打开并验证退出码。
- Reverb 稳定性测试通过宿主管道离线处理双声道 PCM。高阻尼长尾在 44.1、48、96 kHz 下检查单脉冲后的 15 秒衰减，在 48 kHz 下另检查各出厂预设、大厅预设加最大阻尼和交叉频率附近的 8 秒持续音，均不向声卡输出。
- `soak.cjs`：显式运行的 48 kHz 实时速率持续处理/分析探针，默认 30 分钟，仅生成测试 PCM，不播放声卡。

从项目根执行 `node --test native/audio-effects/tests/host.test.cjs`。真实插件环境变量与长时间验证使用方法见 [audio-effects.md](../audio-effects.md)。集成测试会短暂打开其创建的原生编辑器，结束后关闭并停止测试子进程。没有插件授权不得绕过授权，也不得将静音结果修改成通过。
