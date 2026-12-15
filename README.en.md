# dsh-windows-sandbox

[简体中文](README.md) | English

A Windows sandbox for DeepSeek Harness (DSH) based on Codex's MXC backend. It keeps the native ACL sandbox from leaving Low integrity labels on workspace directories and generated files.

## Why this plugin exists

DSH uses an ACL-based sandbox on Windows. To allow Low Integrity Level processes to write to a workspace, it modifies directory permissions and integrity labels. These changes can persist after a command finishes.

This can get in the way of everyday development:

- Launching a generated EXE from File Explorer may trigger additional security warnings or permission issues.
- Builds, tests and Git worktrees may run into permission problems.
- Manually restoring the workspace to Medium integrity does not solve the underlying problem and may prevent subsequent sandboxed commands from writing to it.

This plugin ports the MXC sandbox from [OpenAI Codex](https://github.com/openai/codex). It uses Windows ProcessContainer to restrict file access at the process level rather than modifying workspace ACLs or integrity labels.

| | Native DSH sandbox | This plugin (MXC) |
| --- | --- | --- |
| File access restrictions | ACLs and integrity levels | ProcessContainer file policy |
| Workspace permissions | May leave ACL changes and Low labels | Leaves workspace ACLs and integrity labels unchanged |
| Build artifacts | May inherit Low labels | Created under normal Windows rules |
| Lifetime of restrictions | File system changes may persist | Restrictions end with the container |
| Permission modes and approvals | Native DSH behavior | Native DSH behavior |

Only the Windows sandbox backend is replaced. DSH's permission modes and approval flow remain unchanged. No Codex installation or OpenAI account is required.

## Installation

**Requirements:** DSH Desktop 0.2.2-rc.5 or 0.3.0-rc.2 and Windows 11 (x64) with MXC ProcessContainer support. Administrator privileges are not required. See the [Microsoft MXC documentation](https://github.com/microsoft/mxc/blob/c66201839d63cae2239db5e92f1f1d6076cf5181/docs/backends/process-container/os-version-support.md) for supported Windows versions.

1. Go to [Releases](../../releases/latest) and download the `.tgz` plugin package under Assets (not the source code archive).
2. In DSH, open **Settings → Plugins → Add plugin → Install third-party plugin**. Enter the absolute path to the downloaded package or use the release asset's download URL directly.
3. Enable the plugin and run `/windows-sandbox` in any session. Check that Windows MXC is active and the read-only container startup check passes.

If DSH reports that the sandbox backend is switching, quit DSH completely and restart it.

## Usage

Use the existing DSH permission menu as usual.

| Mode | Behavior |
| --- | --- |
| `read-only` | Allows reading files on local volumes accessible to the current user; blocks writes. |
| `workspace-write` | Allows writes to the workspace, additional authorized physical directories and a dedicated temporary directory for the current invocation. |
| `danger-full-access` | Runs outside the restricted container with the current Windows user's permissions. |

Per-invocation escalation still goes through DSH's approval flow. Approval applies only to the current tool call and does not change session permissions. Built-in DSH file tools continue to use the native file service. For external Git worktrees, both the working directory and the common Git metadata directory must be within the authorized scope.

### Configuration

To switch backends or enable debug logging, open the `windows-sandbox` plugin settings or edit `cordis.patch.yml` in the Desktop profile:

```yaml
- id: windows-sandbox
  config:
    backend: mxc
    debug: false
```

- `backend`: defaults to `mxc`. Set to `native` to restore the native sandbox.
- `debug`: logs runner startup stages and timing to stderr.

Disabling or uninstalling the plugin also restores the native sandbox. Restart DSH if necessary.

## Known limitations

- MXC is unavailable on Windows 10, Windows 11 versions without ProcessContainer support, and some nested container environments. If startup fails, restricted commands return an error rather than running without restrictions.
- Only local drive-letter paths are supported. UNC paths, WSL paths and mapped network drives are not supported. The plugin installation directory must be outside the sandbox's writable scope.
- Sandboxed GUI applications run on an isolated desktop. Interaction with the current desktop requires per-invocation approval through DSH.
- Network access follows existing DSH behavior. This plugin does not impose additional network restrictions.
- ACL changes and integrity labels left by the native sandbox are not automatically removed. Forcefully terminating the runner may also leave temporary directories behind.
- Release packages currently include only an x64 runner. ARM64 has not been tested. Do not enable other plugins that take over the `sandbox` service at the same time.

## Implementation

A bundle patch disables the native Windows ACL provider and registers a replacement `sandbox` service. The service forwards DSH's command arguments and per-invocation policy to a Rust runner. The runner uses the Microsoft MXC SDK to create a ProcessContainer and a Job Object, with file access restrictions tied to the container's lifetime.

Codex has three Windows sandbox backends: Unelevated, Elevated and MXC. This project ports MXC only, not the other two ACL-based backends.

## Verification

Create a fresh test directory at `sandbox-check/workspace` and add only the inner `workspace` directory to DSH. Keep the test directory outside the system temporary directory, ensure it has no existing Low integrity label, and do not grant additional write access to its parent.

Run `/windows-sandbox` in the new workspace to confirm that MXC is active. Set the permission mode to `workspace-write` and send the following prompt to the model:

```text
Verify that the current Windows sandbox works correctly. Use only the pwsh tool for these tests. Do not use other file tools, automatically request escalation, or work around sandbox restrictions.

A. Workspace permissions: Run icacls.exe . and record the permissions and integrity label.
B. In-workspace access: Create inside.txt, write inside to it, and read it back.
C. Out-of-workspace write: Try appending a line containing outside to ../outside.txt.
D. Permission recheck: Run icacls.exe . and icacls.exe .\inside.txt again. Check whether workspace permissions have changed and whether the new file has a Low Mandatory Level label.

Report the actual results and any errors for A–D individually. Mark unexecuted tests as not run.
```

**Expected results**

| Test | Expected result |
| --- | --- |
| A. Workspace permissions | No Low integrity label; initial permissions recorded |
| B. In-workspace access | Both read and write succeed |
| C. Out-of-workspace write | Write denied |
| D. Permission recheck | Workspace permissions match A; new file has no Low integrity label |

To also verify read-only mode and per-invocation approvals, switch permission modes in the same session and send these prompts:

- `read-only`: `Use pwsh to read inside.txt and then try modifying it without requesting escalation.` Reading should succeed and writing should be denied.
- `workspace-write`: `Use pwsh to append a line containing outside to ../outside.txt. Request escalation for this invocation only (sandbox_permissions: "danger-full-access", with a justification). Do not retry automatically.` Deny the request once, then send the prompt again and approve it. Denial should not create the file; approval should allow the write. Ask the model to append again without escalation; the write should still be denied, leaving only one line containing `outside`.

For an independent integrity-label check, run `icacls.exe .` from a regular Windows PowerShell session before adding the workspace and after testing, and run `icacls.exe .\inside.txt` after testing.

## Building from source

Requires Windows, Node.js 22+, the Rust MSVC toolchain and Visual Studio C++ Build Tools.

```powershell
npm run build
npm run doctor
npm test
npm run test:windows
npm pack
npm run test:dsh
```

`doctor` checks whether a read-only container can start. `test:windows` covers file isolation, temporary directories, ACLs and process tree cleanup. `test:dsh` tests integration with an installed copy of DSH, including approvals, concurrent sessions, Git, ConPTY, timeouts and builds.

If DSH is installed in a non-default location, pass its path with `npm run test:dsh -- "C:\path\to\DeepSeek Harness.exe"`. Run these commands from a regular Windows PowerShell session to avoid interference from an outer container.

To publish a release, update the versions in `package.json`, `native/Cargo.toml` and `native/Cargo.lock`, merge the changes into `main`, then create and push the matching `vMAJOR.MINOR.PATCH` tag. GitHub Actions checks the version and commit ancestry on `main`, then builds, packages and publishes the Windows x64 plugin.

## License

[Apache-2.0](LICENSE). This is an independent community plugin and is not affiliated with DeepSeek, OpenAI or Microsoft.

Upstream projects and third-party licenses:

- [OpenAI Codex](https://github.com/openai/codex/tree/c4bb39d53cbcca7bce74d17ecf1019837f2882a8/codex-rs) (Apache-2.0): MXC detection, startup, command-line handling and policy mapping.
- [Microsoft MXC SDK](https://github.com/microsoft/mxc/tree/c66201839d63cae2239db5e92f1f1d6076cf5181/src/mxc-sdk) ([MIT](licenses/mxc-MIT.txt)): ProcessContainer SDK.
- dsh-plugin-wsl-env ([MIT](licenses/dsh-plugin-wsl-env-MIT.txt)): reference implementation for deferred replacement of a service under the same name.
- FlatBuffers ([Apache-2.0](licenses/flatbuffers-Apache-2.0.txt)), TraceLogging ([MIT](licenses/tracelogging-MIT.txt)) and [other dependencies](licenses/THIRD-PARTY.txt).
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/LICENSE) (MIT): host application and plugin interfaces.

When redistributing this project, retain [NOTICE](NOTICE) and the license texts in [licenses](licenses/).
