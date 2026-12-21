use std::{fs, io, path::PathBuf};

// Only enumerate metadata under the installed app and this build's own profile.
// The frontend cannot supply a path or receive filenames.
#[tauri::command]
pub async fn diagnostic_disk_bytes(app: tauri::AppHandle) -> Option<u64> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let paths = app.path();
        let exe = std::env::current_exe().ok()?;
        #[cfg(target_os = "macos")]
        let installed = exe
            .ancestors()
            .nth(3)
            .filter(|p| p.extension().is_some_and(|e| e == "app"))?
            .to_path_buf();
        #[cfg(not(target_os = "macos"))]
        let installed = exe;
        let roots = vec![
            installed,
            paths.app_config_dir().ok()?,
            paths.app_data_dir().ok()?,
            paths.app_cache_dir().ok()?,
        ];
        #[cfg(target_os = "macos")]
        let roots = {
            let mut roots = roots;
            let library = paths.home_dir().ok()?.join("Library");
            for dir in ["WebKit", "HTTPStorages"] {
                roots.push(library.join(dir).join(&app.config().identifier));
            }
            roots
        };
        estimate(roots)
    })
    .await
    .ok()
    .flatten()
}

// Logical file sizes are an estimate. Bound both traversal and queued paths,
// and decline to report a partial measurement on an unreadable directory.
fn estimate(mut roots: Vec<PathBuf>) -> Option<u64> {
    roots.sort();
    let mut stack = Vec::<PathBuf>::new();
    for root in roots {
        if !stack.iter().any(|p| root.starts_with(p)) {
            stack.push(root)
        }
    }
    let mut total = 0u64;
    let mut budget = 50_000usize;
    while let Some(path) = stack.pop() {
        let info = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if info.is_file() {
            total = total.checked_add(info.len())?
        } else if info.is_dir() {
            for child in fs::read_dir(path).ok()? {
                budget = budget.checked_sub(1)?;
                stack.push(child.ok()?.path());
            }
        }
    }
    Some(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_paths_are_counted_once_and_symlinks_are_never_followed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("app");
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        fs::write(data.join("a"), [0u8; 100]).unwrap();
        fs::write(root.join("b"), [0u8; 40]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.path(), data.join("loop")).unwrap();
        assert_eq!(
            estimate(vec![data, root.clone(), root.clone(), root.join("missing")]),
            Some(140)
        );
    }
}
