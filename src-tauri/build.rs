fn main() {
    // Listing the app's commands makes them need a permission in a capability,
    // like plugin commands, instead of being callable by default.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "write_file_atomic",
            "vault_probe",
            "vault_create",
            "vault_open",
            "vault_resume",
            "vault_close",
            "vault_write",
            "vault_runs",
            "vault_run",
            "vault_change_password",
            "local_http_send",
            "local_http_cancel",
        ]),
    ))
    .expect("failed to run tauri-build");
}
