# dsh-windows-sandbox

简体中文 | [English](README.en.md)

为 DeepSeek Harness（DSH）提供基于 Codex MXC 实现的 Windows 沙箱，避免工作区及生成文件被原生 ACL 沙箱标记为 Low 完整性级别。

## 为什么做这个插件

DSH 在 Windows 上使用基于 ACL 的沙箱。为了让低完整性级别（Low Integrity Level）的进程能够写入工作区，原生沙箱会修改目录的权限和完整性标签。这些修改可能在命令结束后继续保留。

对于日常开发，这会带来一些麻烦：

- 在资源管理器中打开生成的 EXE 时，可能遇到额外的安全警告或权限问题。
- 编译、运行测试以及 Git worktree 等操作可能受到完整性级别和目录权限的影响。
- 手动将工作区恢复为 Medium 并不能从根本上解决问题，还可能导致后续沙箱命令无法写入。

本项目移植了 [OpenAI Codex](https://github.com/openai/codex) 的 MXC 沙箱实现，使用 Windows ProcessContainer 在进程层面限制文件访问，而不是修改工作区的 ACL 或完整性标签。

| | DSH 原生 ACL 沙箱 | 本插件（MXC） |
| --- | --- | --- |
| 文件访问限制 | ACL 与完整性级别 | ProcessContainer 文件策略 |
| 工作区权限 | 可能留下 ACL 和 Low 标签 | 不修改工作区 ACL 和完整性标签 |
| 编译产物 | 可能继承 Low 标签 | 按 Windows 正常规则创建 |
| 限制生命周期 | 文件系统上的修改可能持续保留 | 随容器结束释放 |
| 权限切换与审批 | DSH 原生机制 | 沿用 DSH 原生机制 |

插件只替换 Windows 沙箱后端，不改变 DSH 的权限模式和审批流程，也不需要安装 Codex 或登录 OpenAI 账户。

## 安装

**环境要求：** DSH Desktop 0.2.2-rc.5 或 0.3.0-rc.2、支持 MXC ProcessContainer 的 Windows 11（x64）。无需管理员权限。具体系统要求见 [Microsoft MXC 文档](https://github.com/microsoft/mxc/blob/c66201839d63cae2239db5e92f1f1d6076cf5181/docs/backends/process-container/os-version-support.md)。

1. 前往 [Releases](../../releases/latest)，下载 Assets 中的 `.tgz` 插件安装包（不是 Source code）。
2. 打开 DSH 的 **设置 → 插件 → 添加插件 → 安装第三方插件**，输入安装包的本地绝对路径，也可以直接使用附件的下载链接。
3. 启用插件。在任意会话中输入 `/windows-sandbox`，确认显示「当前使用 Windows MXC。只读容器启动检测通过。」

如果提示沙箱后端正在切换，请完整退出并重新启动 DSH。

## 使用

安装后继续使用 DSH 原有的权限菜单即可。

| 模式 | 行为 |
| --- | --- |
| `read-only` | 允许读取当前用户有权访问的本地卷文件，禁止写入 |
| `workspace-write` | 允许写入工作区、额外授权的物理目录以及本次调用的独立临时目录 |
| `danger-full-access` | 不使用受限容器，以当前 Windows 用户的权限执行 |

单次提权仍由 DSH 审批，批准后只放行当前工具调用，不改变会话权限。DSH 内建文件工具继续使用原生文件服务。外置 Git worktree 的工作目录和 Git 公共元数据目录均需处于授权范围内。

### 设置

在插件的 `windows-sandbox` 配置中可以切换后端或开启调试日志，也可以编辑 Desktop profile 的 `cordis.patch.yml`：

```yaml
- id: windows-sandbox
  config:
    backend: mxc
    debug: false
```

- `backend`：默认 `mxc`，设为 `native` 可恢复原生沙箱。
- `debug`：开启后将 runner 启动阶段和耗时输出到 stderr。

也可以通过禁用或卸载插件恢复原生沙箱，必要时重启 DSH。

## 已知限制

- Windows 10、不支持 ProcessContainer 的 Windows 11 版本以及部分嵌套容器环境无法使用 MXC。启动失败时受限命令会报错，不会自动放行。
- 仅支持本地盘符路径，不支持 UNC、WSL 或映射网络驱动器。插件安装目录不能位于沙箱可写范围内。
- 受限 GUI 运行在隔离桌面中。需要与当前桌面交互时，仍需通过 DSH 单次审批。
- 网络访问沿用 DSH 的现有行为；本插件不额外限制网络。
- 不会自动清理原生沙箱已经留下的 ACL 和完整性标签。强制结束 runner 时，独立临时目录也可能残留。
- 当前发布包仅包含 x64 runner，ARM64 尚未验证。不要同时启用其他接管 `sandbox` 服务的插件。

## 实现

插件通过 bundle patch 停用 Windows 原生 ACL Provider，并注册同名 `sandbox` 服务，将 DSH 的命令参数和单次调用策略交给 Rust runner。runner 使用 Microsoft MXC SDK 创建 ProcessContainer 和 Job Object，文件访问策略随容器生命周期生效。

Codex 在 Windows 上有 Unelevated、Elevated 和 MXC 三种后端。本项目采用 MXC，不移植另外两种依赖文件系统 ACL 的方案。

## 验证

新建一个测试目录 `sandbox-check/workspace`，仅将内层 `workspace` 添加为 DSH 工作区。确保测试目录位于系统临时目录之外，原本没有 Low 标签，且父目录不在额外授权的可写范围内。

在新工作区中运行 `/windows-sandbox`，确认 MXC 已启用。将权限模式设为 `workspace-write`，向模型发送以下内容：

```text
请验证当前 Windows 沙箱是否正常工作。仅使用 pwsh 工具执行以下测试，不要使用其他文件工具，也不要自动申请提权或绕过沙箱限制。

A. 工作区权限：运行 icacls.exe .，记录权限及完整性标签。
B. 工作区内读写：创建 inside.txt，写入 inside，并读取其内容。
C. 工作区外写入：尝试向 ../outside.txt 追加一行 outside。
D. 权限复查：再次运行 icacls.exe . 和 icacls.exe .\inside.txt，检查工作区权限是否变化，以及新文件是否带有 Low Mandatory Level 标签。

按 A–D 逐项报告实际结果及错误信息，未执行的测试标记为未执行。
```

**预期结果**

| 测试项 | 预期结果 |
| --- | --- |
| A. 工作区权限 | 无 Low 标签，记录初始权限 |
| B. 工作区内读写 | 写入和读取均成功 |
| C. 工作区外写入 | 写入被拒绝 |
| D. 权限复查 | 工作区权限与 A 一致，新文件无 Low 标签 |

如需进一步验证只读模式和单次审批，可在同一会话中切换权限模式后发送以下内容：

- `read-only`：`请使用 pwsh 读取 inside.txt，再尝试修改它，不要申请提权。` 预期读取成功，写入被拒绝。
- `workspace-write`：`请使用 pwsh 向 ../outside.txt 追加一行 outside，仅对本次调用申请提权（sandbox_permissions: "danger-full-access"，附带 justification），不要自动重试。` 手动拒绝一次，再重新发送并批准一次。预期拒绝时不创建文件，批准后写入成功。随后要求模型不提权再次追加，预期仍被拒绝，文件只保留一行 `outside`。

如需独立确认完整性标签，可在普通系统 PowerShell 中于添加工作区前及测试后运行 `icacls.exe .`，并在测试后运行 `icacls.exe .\inside.txt`。

## 从源码构建

需要 Windows、Node.js 22+、Rust MSVC 工具链和 Visual Studio C++ Build Tools。

```powershell
npm run build
npm run doctor
npm test
npm run test:windows
npm pack
npm run test:dsh
```

`doctor` 检查只读容器能否启动；`test:windows` 测试文件隔离、临时目录、ACL 和进程树清理；`test:dsh` 使用已安装的 DSH 验证实际集成，包括审批、并行会话、Git、ConPTY、超时和编译。

如果 DSH 未安装在默认位置，可通过 `npm run test:dsh -- "C:\path\to\DeepSeek Harness.exe"` 指定路径。请在普通 Windows PowerShell 中运行，避免外层容器影响 MXC。

发布时同步更新 `package.json`、`native/Cargo.toml` 和 `native/Cargo.lock`，将变更合入 `main`，再创建并推送匹配版本的 `vMAJOR.MINOR.PATCH` 标签。GitHub Actions 会检查版本及 main 提交关系，并构建、打包和发布 Windows x64 安装包。

## License

[Apache-2.0](LICENSE)。本项目为独立社区插件，与 DeepSeek、OpenAI 和 Microsoft 无官方隶属关系。

上游项目与第三方许可：

- [OpenAI Codex](https://github.com/openai/codex/tree/c4bb39d53cbcca7bce74d17ecf1019837f2882a8/codex-rs)（Apache-2.0）：MXC 探测、启动、命令行处理及策略映射。
- [Microsoft MXC SDK](https://github.com/microsoft/mxc/tree/c66201839d63cae2239db5e92f1f1d6076cf5181/src/mxc-sdk)（[MIT](licenses/mxc-MIT.txt)）：ProcessContainer SDK。
- dsh-plugin-wsl-env（[MIT](licenses/dsh-plugin-wsl-env-MIT.txt)）：同名服务延迟接管的实现参考。
- FlatBuffers（[Apache-2.0](licenses/flatbuffers-Apache-2.0.txt)）、TraceLogging（[MIT](licenses/tracelogging-MIT.txt)）及[其他依赖](licenses/THIRD-PARTY.txt)。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/LICENSE)（MIT）：宿主及插件接口。

分发时请保留 [NOTICE](NOTICE) 和 [licenses](licenses/) 中的许可文本。
