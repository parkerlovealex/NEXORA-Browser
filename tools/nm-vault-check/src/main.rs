//! Vault round-trip check for the NodeMaven key store (Stage 2,
//! native vault verification). This binary lives in its own package
//! (tools/nm-vault-check) so the app crate keeps exactly one binary
//! target; it links the same keyring dependency, with the same
//! explicit platform features, as the app (see Cargo.toml), and
//! opens an entry under the production service name with a
//! dedicated check user, so it can never touch a real API key.
//!
//! Two modes, meant to run as two separate processes:
//!   nm_vault_check set     write the sentinel, read it back in-process
//!   nm_vault_check verify  read the sentinel back (proving a store
//!                          that outlives the process, which the
//!                          keyring mock cannot do), then delete it
//!                          and prove the deletion
//!
//! Exit code 0 only when every step of the mode succeeds; the
//! output names the platform store the entry went through as far
//! as the OS reports it. A platform whose hosted environment has
//! no native store fails loudly here, by design: nothing falls
//! back to the mock.

use std::process::ExitCode;

const SERVICE: &str = "nexora-browser-nodemaven";
const CHECK_USER: &str = "vault-check";
const SENTINEL: &str = "nm-vault-check-sentinel";

fn entry() -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(SERVICE, CHECK_USER)
}

fn set() -> Result<(), String> {
    let e = entry().map_err(|err| format!("entry: {err}"))?;
    e.set_password(SENTINEL).map_err(|err| format!("set: {err}"))?;
    let back = e.get_password().map_err(|err| format!("get after set: {err}"))?;
    if back != SENTINEL {
        return Err("the value read back in-process differs from the sentinel".into());
    }
    println!("set: sentinel written and read back in-process");
    Ok(())
}

fn verify() -> Result<(), String> {
    let e = entry().map_err(|err| format!("entry: {err}"))?;
    let back = e
        .get_password()
        .map_err(|err| format!("get in the second process: {err}"))?;
    if back != SENTINEL {
        return Err("the value read back in the second process differs from the sentinel".into());
    }
    println!("verify: sentinel read back by a fresh process (the store outlives the process)");
    e.delete_credential().map_err(|err| format!("delete: {err}"))?;
    match e.get_password() {
        Err(keyring::Error::NoEntry) => {
            println!("verify: entry deleted; a later read finds nothing");
            Ok(())
        }
        Ok(_) => Err("the entry is still readable after deletion".into()),
        Err(err) => Err(format!("get after delete: {err}")),
    }
}

fn main() -> ExitCode {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let result = match mode.as_str() {
        "set" => set(),
        "verify" => verify(),
        _ => Err("usage: nm_vault_check set|verify".into()),
    };
    match result {
        Ok(()) => {
            println!("nm_vault_check {mode}: OK on {}", std::env::consts::OS);
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("nm_vault_check {mode}: FAILED on {}: {message}", std::env::consts::OS);
            ExitCode::FAILURE
        }
    }
}
