//! Modified from Codex's MXC Windows policy and launcher for DSH.
//! DSH provides concrete write roots per call, with local-volume read access.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result, bail, ensure};
use mxc_sdk::mxc_common::cmdline::{CommandLineContext, cmdline_from_argv_for_context};
use mxc_sdk::v1::configs::{
    ProcessContainerConfig, ProcessContainerUi, ProcessContainerUiIsolation,
};
use mxc_sdk::v1::{
    ContainerRequest, Containment, FilesystemPolicy, NetworkAction, NetworkEgressPolicy,
    NetworkIngressPolicy, NetworkPolicy, UiPolicy,
};
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};
use windows_sys::Win32::System::WindowsProgramming::{DRIVE_FIXED, DRIVE_REMOVABLE};

static TRACE: AtomicBool = AtomicBool::new(false);

pub(super) fn run() -> Result<i32> {
    let args = env::args_os()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|_| anyhow::anyhow!("arguments must be Unicode"))
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        crate::availability::is_available(),
        "native MXC ProcessContainer is unavailable on this Windows build or user context"
    );
    if args == ["--probe"] {
        println!("dsh-windows-sandbox: MXC ProcessContainer available");
        return Ok(0);
    }
    let mut args = args.as_slice();
    if let [flag, rest @ ..] = args
        && flag == "--trace"
    {
        TRACE.store(true, Ordering::Relaxed);
        args = rest;
    }
    let [mode, workspace, temp_root, rest @ ..] = args else {
        bail!("invalid launcher arguments");
    };
    let Some(separator) = rest.iter().position(|arg| arg == "--") else {
        bail!("missing command separator");
    };
    let (extra_roots, command_with_separator) = rest.split_at(separator);
    let command = &command_with_separator[1..];
    ensure!(
        command.first().is_some_and(|program| !program.is_empty()),
        "missing command"
    );
    let cwd = local_directory(&env::current_dir()?).context("resolving command directory")?;
    let workspace = local_directory(Path::new(workspace)).context("resolving workspace")?;
    let mut writes = Vec::new();
    let mut environment = env::vars_os()
        .map(|(key, value)| {
            let key = key
                .into_string()
                .map_err(|_| anyhow::anyhow!("non-Unicode environment key"))?;
            let value = value
                .into_string()
                .map_err(|_| anyhow::anyhow!("non-Unicode environment value"))?;
            Ok((key, value))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    let temp = match mode.as_str() {
        "read-only" if extra_roots.is_empty() => None,
        "workspace-write" => {
            let temp_root =
                local_directory(Path::new(temp_root)).context("resolving host temp directory")?;
            writes.push(workspace);
            for root in extra_roots {
                let path = Path::new(root);
                let physical =
                    local_directory(path).context("resolving additional write directory")?;
                ensure!(
                    same_spelling(path, &physical),
                    "additional write directory is an alias"
                );
                if !writes.iter().any(|root| same_spelling(root, &physical)) {
                    writes.push(physical);
                }
            }
            ensure!(
                writes
                    .iter()
                    .all(|root| !temp_root.ancestors().any(|part| same_spelling(part, root))),
                "the host temp directory must be outside all write roots"
            );
            let temp = tempfile::Builder::new()
                .prefix("dsh-mxc-")
                .tempdir_in(temp_root)?;
            let private = local_directory(temp.path())?;
            environment.retain(|key, _| {
                !["TEMP", "TMP", "TMPDIR"]
                    .iter()
                    .any(|name| key.eq_ignore_ascii_case(name))
            });
            let value = unicode_path(&private)?;
            for key in ["TEMP", "TMP", "TMPDIR"] {
                environment.insert(key.to_owned(), value.clone());
            }
            writes.push(private);
            Some(temp)
        }
        _ => bail!("invalid confined policy"),
    };

    let request = request(command, &cwd, writes, environment)?;
    let outcome = crate::launch::launch(request);
    if let Some(temp) = temp
        && let Err(error) = temp.close()
    {
        log_launch(format_args!(
            "phase=cleanup temp directory removal failed: {error}"
        ));
    }
    outcome
}

fn request(
    command: &[String],
    cwd: &Path,
    writes: Vec<PathBuf>,
    environment: BTreeMap<String, String>,
) -> Result<ContainerRequest> {
    let command_line = match crate::cmd_script::cmd_script_command_line(command) {
        Some(script) => script,
        None => cmdline_from_argv_for_context(command, CommandLineContext::WindowsCreateProcess)?,
    };
    let readonly_paths = read_volumes()?
        .into_iter()
        .filter(|volume| !writes.iter().any(|root| same_spelling(root, volume)))
        .map(|path| unicode_path(&path))
        .collect::<Result<Vec<_>>>()?;
    let readwrite_paths = writes
        .iter()
        .map(|path| unicode_path(path))
        .collect::<Result<Vec<_>>>()?;
    let mut process_container = ProcessContainerConfig::default();
    process_container.capabilities = vec!["registryRead".to_owned()];
    let mut ui = ProcessContainerUi::default();
    ui.isolation = ProcessContainerUiIsolation::Desktop;
    process_container.ui = Some(ui);
    Ok(ContainerRequest {
        working_directory: Some(unicode_path(cwd)?),
        environment: Some(environment.into_iter().collect()),
        filesystem: Some(FilesystemPolicy {
            readwrite_paths,
            readonly_paths,
            ..Default::default()
        }),
        // DSH rc.5 models filesystem permissions. Preserve its network behavior.
        network: Some(NetworkPolicy {
            egress: Some(NetworkEgressPolicy {
                default: Some(NetworkAction::Allow),
                ..Default::default()
            }),
            ingress: Some(NetworkIngressPolicy {
                default: Some(NetworkAction::Allow),
                host_loopback: Some(NetworkAction::Allow),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ui: Some(UiPolicy {
            disable: false,
            ..Default::default()
        }),
        containment: Containment::ProcessContainer(process_container),
        ..ContainerRequest::new(command_line)
    })
}

fn local_directory(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "expected an absolute directory");
    let physical = fs::canonicalize(path)?;
    ensure!(physical.is_dir(), "expected an existing directory");
    let text = unicode_path(&physical)?;
    let plain = PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text));
    let Some(Prefix::Disk(letter)) = plain.components().next().and_then(|part| match part {
        std::path::Component::Prefix(prefix) => Some(prefix.kind()),
        _ => None,
    }) else {
        bail!("only local drive-letter paths are supported");
    };
    ensure!(
        is_local_drive(letter),
        "only local fixed and removable drives are supported"
    );
    Ok(plain)
}

fn same_spelling(left: &Path, right: &Path) -> bool {
    left == right
        || left
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
}

fn is_local_drive(letter: u8) -> bool {
    let drive = [u16::from(letter), b':' as u16, b'\\' as u16, 0];
    matches!(
        unsafe { GetDriveTypeW(drive.as_ptr()) },
        DRIVE_FIXED | DRIVE_REMOVABLE
    )
}

fn read_volumes() -> Result<Vec<PathBuf>> {
    let mask = unsafe { GetLogicalDrives() };
    ensure!(
        mask != 0,
        "enumerating Windows volumes: {}",
        io::Error::last_os_error()
    );
    let mut volumes = Vec::new();
    for index in 0..26 {
        let letter = b'A' + index;
        if mask & (1 << index) == 0 || !is_local_drive(letter) {
            continue;
        }
        let volume = PathBuf::from(format!("{}:\\", char::from(letter)));
        match fs::read_dir(&volume) {
            Ok(_) => volumes.push(volume),
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => volumes.push(volume),
            Err(_) => {}
        }
    }
    Ok(volumes)
}

fn unicode_path(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .context("MXC requires Unicode paths")
}

pub(super) fn log_launch(event: impl std::fmt::Display) {
    if TRACE.load(Ordering::Relaxed) {
        eprintln!("dsh-windows-sandbox: pid={} {event}", std::process::id());
    }
}
