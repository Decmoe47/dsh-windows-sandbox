#[cfg(windows)]
mod availability;
#[cfg(windows)]
mod cmd_script;
#[cfg(windows)]
mod launch;
#[cfg(windows)]
mod runner;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    match runner::run() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("dsh-windows-sandbox: runner failed: {error:#}");
            std::process::ExitCode::from(125)
        }
    }
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    eprintln!("dsh-windows-sandbox: runner failed: Windows is required");
    std::process::ExitCode::from(125)
}
