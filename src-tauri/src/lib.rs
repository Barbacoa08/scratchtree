mod desktop_update;
mod diagnostic_size;
mod external;
pub mod files;
pub mod model;
#[cfg(target_os = "macos")]
mod plain_paste;
mod profile_lock;
pub mod recovery;
#[cfg(target_os = "macos")]
mod support_menu;
mod window_geometry;
use model::*;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

fn catalog_identity(identifier: &str) -> bool {
    matches_catalog(identifier, false) || matches_catalog(identifier, true)
}

fn matches_catalog(identifier: &str, sync: bool) -> bool {
    let prefix = if sync {
        "tech.barbajoe.scratchtree.catalogsync"
    } else {
        "tech.barbajoe.scratchtree.scale"
    };
    identifier.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CatalogAccess {
    Unavailable,
    Probe,
    Release,
}

fn require_catalog(app: &tauri::AppHandle) -> Result<()> {
    match *app.state::<CatalogAccess>() {
        CatalogAccess::Probe | CatalogAccess::Release => Ok(()),
        CatalogAccess::Unavailable => Err(error("file_error", "Catalog access is unavailable.")),
    }
}

#[cfg(test)]
#[test]
fn catalog_identity_requires_exact_disposable_suffix() {
    let base = "tech.barbajoe.scratchtree";
    let suffix = "0123456789abcdef0123456789abcdef";
    assert!(catalog_identity(&format!("{base}.scale{suffix}")));
    for id in [
        base.to_string(),
        format!("{base}.preview"),
        format!("{base}.scale"),
        format!("{base}.scale{suffix}a"),
        format!("{base}.scale{}", suffix.to_uppercase()),
        format!("{base}.scale{}", &suffix[..31]),
        format!("{base}.scale{}g", &suffix[..31]),
    ] {
        assert!(!catalog_identity(&id));
    }
}

#[tauri::command]
fn claim_profile(
    catalog: Option<bool>,
    app: tauri::AppHandle,
    owner: State<'_, profile_lock::ProfileLock>,
) -> Result<bool> {
    if catalog == Some(true) {
        require_catalog(&app)?;
    } else if *app.state::<CatalogAccess>() == CatalogAccess::Release {
        return Err(error("file_error", "Use the catalog to open this profile."));
    }
    let directory = app.path().app_data_dir().map_err(storage_error)?;
    match owner.claim(&directory) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(storage_error(e)),
    }
}

#[tauri::command]
fn external_open_url(app: tauri::AppHandle, url: String) -> Result<()> {
    external::validate_url(&url)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(storage_error)
}
#[tauri::command]
fn clipboard_write_text(app: tauri::AppHandle, text: String) -> Result<()> {
    app.clipboard().write_text(text).map_err(storage_error)
}

#[tauri::command]
async fn backup_read_text(app: tauri::AppHandle) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = app
            .dialog()
            .file()
            .add_filter("Scratchtree backup", &["json"])
            .blocking_pick_file();
        let Some(path) = path else { return Ok(None) };
        let path = path.into_path().map_err(storage_error)?;
        files::read_text(&path).map(Some)
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn backup_write_text(app: tauri::AppHandle, text: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = app
            .dialog()
            .file()
            .add_filter("Scratchtree backup", &["json"])
            .set_file_name("scratchtree-backup.json")
            .blocking_save_file();
        let Some(path) = path else { return Ok(None) };
        let path = path.into_path().map_err(storage_error)?;
        files::write_text(&path, &text)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn save_markdown(app: tauri::AppHandle, text: String) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = app
            .dialog()
            .file()
            .add_filter("Markdown", &["md"])
            .set_file_name("scratchtree-paste.md")
            .blocking_save_file();
        let Some(path) = path else { return Ok(false) };
        files::atomic_write(&path.into_path().map_err(storage_error)?, text.as_bytes())?;
        Ok(true)
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn backup_safety_text(app: tauri::AppHandle, text: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let folder = app
            .path()
            .app_data_dir()
            .map_err(storage_error)?
            .join("backups");
        files::safety_text(&folder, &text)?;
        Ok(())
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn recovery_begin(
    catalog: Option<bool>,
    previous: Option<bool>,
    portable: Option<bool>,
    oldest: Option<bool>,
    interrupted: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, Arc<recovery::RecoveryExports>>,
) -> Result<Option<String>> {
    let exports = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let picker = app.dialog().file();
        let picker = if catalog == Some(true) {
            require_catalog(&app)?;
            if interrupted == Some(true) {
                picker
                    .add_filter("Scratchtree interrupted work", &["json"])
                    .set_file_name("scratchtree-interrupted-archive.json")
            } else if portable == Some(true) {
                picker
                    .add_filter("Scratchtree backup", &["json"])
                    .set_file_name("scratchtree-backup-v8.json")
            } else {
                picker
                    .add_filter("Scratchtree backup", &["jsonl"])
                    .set_file_name(if oldest == Some(true) {
                        "scratchtree-oldest-copy.jsonl"
                    } else if previous == Some(true) {
                        "scratchtree-previous-notes.jsonl"
                    } else {
                        "scratchtree-backup.jsonl"
                    })
            }
        } else {
            picker
                .add_filter("Scratchtree recovery archive", &["json"])
                .set_file_name("scratchtree-recovery.json")
        };
        let path = picker.blocking_save_file();
        let Some(path) = path else { return Ok(None) };
        exports
            .begin(path.into_path().map_err(storage_error)?)
            .map(Some)
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn recovery_append(
    state: State<'_, Arc<recovery::RecoveryExports>>,
    id: String,
    index: u64,
    chunk: String,
) -> Result<()> {
    let exports = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || exports.append(&id, index, &chunk))
        .await
        .map_err(storage_error)?
}

#[tauri::command]
async fn recovery_finish(
    state: State<'_, Arc<recovery::RecoveryExports>>,
    id: String,
) -> Result<String> {
    let exports = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        exports
            .finish(&id)
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(storage_error)?
}

#[tauri::command]
async fn recovery_abort(
    state: State<'_, Arc<recovery::RecoveryExports>>,
    id: String,
) -> Result<()> {
    let exports = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || exports.abort(&id))
        .await
        .map_err(storage_error)?
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct StartupWindow(AtomicBool);

#[cfg(target_os = "macos")]
impl StartupWindow {
    fn shown(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    fn show(&self, window: &tauri::Window) -> tauri::Result<()> {
        if !self.shown() {
            window.show()?;
            self.0.store(true, Ordering::Relaxed);
        }
        Ok(())
    }
}

#[tauri::command]
async fn startup_show(window: tauri::Window) -> Result<()> {
    #[cfg(target_os = "macos")]
    if window.label() == "main" {
        let (sender, mut result) = tauri::async_runtime::channel(1);
        // Tao queues the frame setters on this same FIFO queue. Showing the
        // window here waits for those setters before acknowledging the reveal.
        dispatch2::DispatchQueue::main().exec_async(move || {
            let _ = sender.try_send(window.state::<StartupWindow>().show(&window));
        });
        return result
            .recv()
            .await
            .ok_or_else(|| storage_error("Startup reveal did not complete"))?
            .map_err(storage_error);
    }
    let _ = window;
    Ok(())
}

#[cfg(target_os = "macos")]
fn reveal_main_window(app: &tauri::AppHandle) {
    if !app
        .try_state::<StartupWindow>()
        .is_some_and(|state| state.shown())
    {
        return;
    }
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

// Check the embedded SvelteKit build before Tauri creates windows or reads
// window preferences. Only a verified catalog frontend receives catalog IPC.
fn frontend_catalog_access(
    version: Option<&[u8]>,
    identifier: &str,
    debug: bool,
    mac_release_target: bool,
) -> Option<CatalogAccess> {
    let Some(version) = version else {
        return (tauri::is_dev() && !catalog_identity(identifier))
            .then_some(CatalogAccess::Unavailable);
    };
    let manifest = serde_json::from_slice::<serde_json::Value>(version).ok()?;
    match manifest.get("version")?.as_str()? {
        "native-catalog" => {
            (debug && matches_catalog(identifier, false)).then_some(CatalogAccess::Probe)
        }
        "native-catalog-sync" => {
            (debug && matches_catalog(identifier, true)).then_some(CatalogAccess::Probe)
        }
        "native-catalog-release" => {
            (mac_release_target && !debug && identifier == "tech.barbajoe.scratchtree")
                .then_some(CatalogAccess::Release)
        }
        mode if mode.starts_with("public-web-catalog") || mode.starts_with("native-catalog") => {
            None
        }
        "" => None,
        _ => (!catalog_identity(identifier)).then_some(CatalogAccess::Unavailable),
    }
}

#[cfg(test)]
#[test]
fn refuse_mismatched_catalog_before_native_setup() {
    let compatible_frontend = |version: Option<&[u8]>, identifier: &str, debug| {
        frontend_catalog_access(version, identifier, debug, true).is_some()
    };
    let catalog = Some(br#"{"version":"native-catalog"}"#.as_slice());
    let ordinary = "tech.barbajoe.scratchtree";
    let probe = "tech.barbajoe.scratchtree.scale0123456789abcdef0123456789abcdef";
    assert!(!compatible_frontend(catalog, ordinary, true));
    assert!(!compatible_frontend(
        catalog,
        "tech.barbajoe.scratchtree.preview",
        true
    ));
    assert!(!compatible_frontend(catalog, probe, false));
    assert!(compatible_frontend(catalog, probe, true));
    let sync = Some(br#"{"version":"native-catalog-sync"}"#.as_slice());
    let connected = "tech.barbajoe.scratchtree.catalogsync0123456789abcdef0123456789abcdef";
    assert!(compatible_frontend(sync, connected, true));
    assert!(!compatible_frontend(sync, connected, false));
    assert!(!compatible_frontend(sync, probe, true));
    assert!(!compatible_frontend(sync, ordinary, true));
    assert!(!compatible_frontend(catalog, connected, true));
    assert!(!compatible_frontend(None, connected, true));
    assert!(!compatible_frontend(
        Some(br#"{"version":"public-web-catalog.example"}"#),
        ordinary,
        true
    ));
    assert!(!compatible_frontend(
        Some(br#"{"version":"public-web-catalog"}"#),
        probe,
        true
    ));
    assert!(compatible_frontend(
        Some(br#"{"version":"1798645978359"}"#),
        ordinary,
        false
    ));
    assert_eq!(compatible_frontend(None, ordinary, true), tauri::is_dev());
    assert!(!compatible_frontend(None, probe, true));
    assert!(!compatible_frontend(
        Some(br#"{"version":"1798645978359"}"#),
        probe,
        true
    ));
}

#[cfg(test)]
#[test]
fn catalog_release_requires_exact_frontend_host_and_identity() {
    let release = Some(br#"{"version":"native-catalog-release"}"#.as_slice());
    let mac_id = "tech.barbajoe.scratchtree";
    assert_eq!(
        frontend_catalog_access(release, mac_id, false, true),
        Some(CatalogAccess::Release),
    );
    for (id, debug, mac_release_target) in [
        (mac_id, true, true),
        (mac_id, false, false),
        ("tech.barbajoe.scratchtree.preview", false, true),
        (
            "tech.barbajoe.scratchtree.catalogsync0123456789abcdef0123456789abcdef",
            true,
            true,
        ),
        (
            "tech.barbajoe.scratchtree.scale0123456789abcdef0123456789abcdef",
            true,
            true,
        ),
    ] {
        assert_eq!(
            frontend_catalog_access(release, id, debug, mac_release_target),
            None,
        );
    }
    for marker in [
        br#"{"version":"native-catalog-release-other"}"#.as_slice(),
        br#"{"version":"native-catalog-release"#.as_slice(),
    ] {
        assert_eq!(
            frontend_catalog_access(Some(marker), mac_id, false, true),
            None,
        );
    }
    assert_eq!(
        frontend_catalog_access(Some(br#"{"version":"1798645978359"}"#), mac_id, false, true,),
        Some(CatalogAccess::Unavailable),
    );
}

pub fn run() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    let Some(catalog_access) = frontend_catalog_access(
        context
            .assets()
            .get(&"/_app/version.json".into())
            .as_deref(),
        &context.config().identifier,
        cfg!(debug_assertions),
        cfg!(all(target_os = "macos", target_arch = "aarch64")) && !tauri::is_dev(),
    ) else {
        eprintln!("Scratchtree refused an incompatible frontend before opening a profile.");
        return;
    };
    let builder = tauri::Builder::default()
        .manage(profile_lock::ProfileLock::default())
        .manage(catalog_access);
    #[cfg(target_os = "macos")]
    for window in &mut context.config_mut().app.windows {
        if window.label == "main" {
            window.visible = false;
        }
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let builder = desktop_update::mac::configure(builder, &mut context);
    #[cfg(target_os = "macos")]
    let builder = builder.on_menu_event(support_menu::on_menu_event);
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if plain_paste::install().is_none() {
                eprintln!("Scratchtree could not add Paste as Plain Text.");
            }
            #[cfg(target_os = "macos")]
            if support_menu::setup(app.handle()).is_err() {
                eprintln!("Scratchtree could not add the support menu command.");
            }
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            if desktop_update::mac::setup_menu(app.handle()).is_err() {
                eprintln!("Scratchtree could not add the update menu command.");
            }
            app.manage(window_geometry::GeometryState::new(
                app.path().app_config_dir().ok(),
            ));
            #[cfg(target_os = "macos")]
            {
                app.manage(StartupWindow::default());
                if let Some(window) = app.get_webview_window("main") {
                    let window = window.as_ref().window();
                    window_geometry::restore(&window);
                    // Fail open if the frontend itself never mounts.
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(10));
                        dispatch2::DispatchQueue::main().exec_async(move || {
                            if window.state::<StartupWindow>().show(&window).is_err() {
                                eprintln!("Cannot show Scratchtree window.");
                            }
                        });
                    });
                }
            }
            app.manage(Arc::new(recovery::RecoveryExports::default()));
            Ok(())
        });
    #[cfg(not(target_os = "macos"))]
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            window_geometry::restore(&webview.window());
        }
    });
    builder
        .on_window_event(window_geometry::event)
        .invoke_handler(tauri::generate_handler![
            startup_show,
            claim_profile,
            diagnostic_size::diagnostic_disk_bytes,
            external_open_url,
            clipboard_write_text,
            backup_read_text,
            backup_write_text,
            save_markdown,
            backup_safety_text,
            recovery_begin,
            recovery_append,
            recovery_finish,
            recovery_abort,
            desktop_update::desktop_update_menu_ready,
            desktop_update::desktop_update_channel_available,
            desktop_update::desktop_update_check,
            desktop_update::desktop_update_publish_offer,
            desktop_update::desktop_update_install
        ])
        .build(context)
        .expect("Cannot start Scratchtree")
        .run(|app, event| {
            // Reuse the hidden webview: rebuilding it would lose session/editor state.
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                reveal_main_window(app);
            }
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            if let tauri::RunEvent::ExitRequested { ref api, .. } = event {
                if desktop_update::mac::defer_exit(app, api) {
                    return;
                }
            }
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                window_geometry::exiting(app);
            }
        });
}
