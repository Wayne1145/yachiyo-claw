# 本地模型排查报告 · 2026 年 11 月 27 日

环境为 MuMu Android 15（API 35）、x86_64、约 5.8 GiB 总内存，应用版本号为 0.0.28。小模型和 Qwen3.5-4B 的推理记录使用 CPU 后端。SmolLM2 使用模拟器中已有的下载记录。其余 GGUF 用固定测试权重登记到应用目录，结果覆盖原生加载与生成链路。

| 模型 | 文件大小 | 实测结果 |
| --- | ---: | --- |
| SmolLM2-135M Instruct Q4_K_M | 105 MB | 原生短请求约 4 秒完成。随后在聊天页选中模型并发送一条消息，回复正常显示。 |
| Qwen2.5-0.5B Instruct Q4_K_M | 398 MB | 首 token 约 7.2 秒，约 9.7 秒返回 `Four`。 |
| Gemma 3 270M IT Q4_K_M | 253 MB | 首 token 约 2.4 秒，约 5.2 秒返回文本。 |
| Qwen3.5-4B Q4_K_M（Unsloth） | 2.74 GB | 初次加载约 7.2 秒，返回 `loaded=true`。24-token 请求在测试脚本的 180 秒观测窗口内未返回结果。单独用 4-token 请求复测，首 token 约 71.5 秒，总耗时 101.2 秒，解码约 0.13 token/s，生成内容为 `<think>` 开头的思考文本。 |

## 已确认的问题

- **加载成功和生成速度差异很大。** Qwen3.5-4B 的冷加载检查通过，短请求最后确实有 token。复测的运行状态为 `loaded=true`、`eager=false`，表示使用按需内存映射。这个状态允许直接生成，但并不保证生成延迟。24-token 测试的 180 秒超时属于测试脚本，应用的推理请求上限为 30 分钟。应用用心跳判断推理进程是否存活，心跳正常时，慢速生成仍可长时间呈现等待状态。
- **本地推理强度没有传到 GGUF 模板。** `LocalNativeModel` 调用本地适配器时只传消息、工具和输出长度。JNI 使用 `llama_chat_apply_template`，没有设置 Qwen3.5 的 `enable_thinking`，而 Qwen 官方用这一模板参数关闭思考。实测的 4-token 预算全部用在思考开头，短请求也可能看不到最终答案。
- **健康检查通过只代表模型文件通过基本检查。** `healthCheck` 检查下载记录、路径、格式、GGUF 文件头和分片是否齐全。启动失败时，`local_model_not_available` 后缀才指出预检查的实际原因。`local_model_memory_insufficient` 则来自加载前的内存门槛。可以从模型文件大小、当时的系统可用内存、实际后端和完整错误码区分这两种情况。

## 对手机复测的要求

MuMu 复现了 Qwen3.5-4B CPU 推理长时间等待，手机的 `local_model_memory_insufficient` 或 `local_inference_process_crashed` 本轮尚未复现。小米 15 Ultra / 17 Pro Max 的 ARM64、Vulkan 驱动及实际可用内存需要单独测量。Gemma 4 E4B、7B IQ2_M 和 LiteRT-LM 也需要分别测试，Gemma 3 270M 的成功只覆盖其 GGUF 文件。

后续实现可以先用一个短请求测首 token，将载入方式、实际后端和生成进度显示在聊天里，再为本地 GGUF 传递模板支持的思考选项。模型兼容性判断应记录具体文件、量化版本、可用内存和原生错误码，便于对照手机与 MuMu。

## 复核位置

- `src/shared/providers/definitions/models/local-native.ts` 中的可用性检查和原生推理调用。
- `android/app/src/main/java/io/github/yachiyoclaw/model/YachiyoModelManagerPlugin.java` 中的健康检查、内存门槛和推理等待逻辑。
- `android/app/src/main/cpp/yachiyo_llama_jni.cpp` 中的 GGUF 加载、模板构建和上下文初始化。
- 工作区 `.cache/tests/local-inference-20261127-*.log` 中的 MuMu 计时与原生结果。

## 扩容至 12 GB 后复测

MuMu Android 15、x86_64，测试 APK 为 0.0.28。系统报告约 11.7 GiB 总内存，应用在测试开始时看到约 10.5 GiB 可用。Qwen3.5-4B Q4_K_M 使用与扩容前相同的 2.74 GB 权重和 `Say hi.` 提示词。

| 模型与测试设置 | 实际后端 / 卸载层数 | 首 token | 解码速度 | 结果 |
| --- | --- | ---: | ---: | --- |
| Qwen3.5-4B，CPU，4 token | CPU / 0 | 72.2 秒 | 0.133 token/s | 102.2 秒完成，输出思考标签 |
| Qwen3.5-4B，CPU，12 token | CPU / 0 | 70.9 秒 | 0.132 token/s | 161.8 秒完成，思考标签后输出 `Hi there! How can I help you` |
| Qwen3.5-4B，申请 Vulkan 卸载 16 层，4 token | CPU / 0 | 72.6 秒 | 0.125 token/s | `gpu_model_load_failed`，回退后输出思考标签 |
| SmolLM2-135M，应用内加速校准 | CPU / 0 | 2.4 秒 | 6.12 token/s | 尝试 50% 卸载时回退，尝试 25% 卸载时原生进程崩溃。CPU 通过验证 |

CPU 干净重试在约 6.9 秒完成 Qwen3.5-4B 的显式预加载。运行时返回 `eager=true`，驻留约 2.65 GiB。扩容前则是按需映射。两次环境的首 token 和解码速度接近。4B 的 Vulkan 请求通过调试 APK 直接送到原生服务，以相同提示词和 token 预算测试后端，不依赖长时间的应用内校准。表内 Vulkan 请求的计时来自 CPU 回退。

### Vulkan 初始化故障

- MuMu 枚举到 Vulkan 设备 `Adreno (TM) 740`。使用与 APK Build ID 一致的 `libyachiyo_llama.so` 单独初始化 GPU 缓冲区时，驱动返回 `vk::PhysicalDevice::createDevice: ErrorExtensionNotPresent`。
- 在同一台 MuMu 上，Vulkan 探针请求名为 `VK_KHR_16bit_storage` 的扩展时返回 `VK_ERROR_EXTENSION_NOT_PRESENT`（`-7`），请求同一核心 16 位存储功能而省略扩展名时返回 `VK_SUCCESS`（`0`）。当前 vendored `ggml-vulkan.cpp` 在检查核心功能后仍无条件添加该扩展名。探针通过的范围是 Vulkan 设备创建，完整模型卸载和生成仍需用修正后的运行库验证。
- 小模型第二次尝试时，崩溃栈顶是 `ggml_backend_buft_name` 调用空函数指针。源码在设备初始化完成前缓存对象，初始化抛错后留下不完整对象，与第二次尝试的栈相符。修复时还应确保失败的初始化清理缓存，并且只在真实计算通过后登记 GPU 可用。
- 第一轮 Qwen CPU 推理在加载、查询状态、生成连续调用时被 Android 以 `ForegroundServiceDidNotStartInTimeException` 终止。后续正常完成两轮推理。服务只在 `onCreate` 调用 `startForeground`，却在单次请求结束时移除前台状态。后续应把这组调用作为服务生命周期回归测试。

原始结果和探针输出见工作区 `.cache/tests/local-inference-20261127-mumu-12gb*`。ARM64 真机 GPU、LiteRT-LM 和其它模型组合尚待复测。

## 2026 年 12 月 5 日修复与复测

Vulkan 仅在驱动公布 `VK_KHR_16bit_storage` 时请求该扩展，继续使用核心功能。设备初始化成功后才写入缓存，旧校准结果自动失效。原生推理服务逐次确认前台启动，连续加载、查询状态、生成通过。以下数据来自同一台 12 GB MuMu Android 15 x86_64。

| 模型 / 路径 | 实际 GPU 卸载 | 首 token | 解码速度 |
| --- | ---: | ---: | ---: |
| Qwen3.5-4B，CPU 基线，4 token | 0 层 | 72.2 秒 | 0.133 token/s |
| Qwen3.5-4B，Vulkan，4 token | 16 层 | 43.2 秒 | 0.246 token/s |
| Qwen3.5-4B，最终 APK，Vulkan，12 token | 32 层 | 3.7 秒 | 1.43 token/s |
| SmolLM2-135M，应用内校准，CPU | 0 层 | 2.39 秒 | 5.75 token/s |
| SmolLM2-135M，应用内校准，Vulkan | 22 层 | 0.94 秒 | 16.62 token/s |

Qwen3.5-4B 的短测试输出了思考文本。32 层结果来自原生服务定向测试。最终 APK 另通过应用内校准、加载、查询状态和生成，实测 SmolLM2 Vulkan 卸载 22 层，无回退。

Gemma 4 E4B 使用固定版本的 3.66 GB LiteRT-LM 权重。旧版预加载约 10 秒，随后约 6.4 秒收到完整的 `Pong`。修复版在已有磁盘缓存时预加载约 1.9 秒。首次可见文字约 7.75 秒，严格匹配历史的续聊约 2.24 秒，独立短对话约 1.91 秒。续聊复用原生会话，独立对话新建原生会话。各次计时受冷暖状态和提示词影响。

最终 APK 的 Gemma 4 GPU 请求在 MuMu 上返回 `gpu_initialization_failed`，实际后端为 CPU，约 6.64 秒输出 `Pong`。LiteRT 日志报告 OpenCL 加载失败。Vulkan GGUF 和 LiteRT GPU 是不同后端。ARM64 真机的 Gemma 4 GPU 首 token 仍待实测。

Android 11 和 13 在 2 GB 测试配置触发内存门槛。用 4 GB 配置重跑，两者的加载、状态查询、CPU 生成均通过。完整前端测试 2124 通过、54 跳过，Android 单元测试 145 通过。原始记录位于 `.cache/tests/gemma4-e4b-mumu-*`、`.cache/tests/qwen35-mumu-*` 和 `.cache/tests/local-accel-api*-4g.log`。
