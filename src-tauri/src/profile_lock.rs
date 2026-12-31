use std::fs::{self, File};
use std::path::Path;
use std::sync::Mutex;

/// WebKit can grant the same Web Lock to two processes sharing IndexedDB.
/// Keep one OS lock per application identity until the native app shuts down.
/// Never remove the lock file. All processes must contend on the same inode.
#[derive(Default)]
pub struct ProfileLock(Mutex<Option<File>>);
impl ProfileLock {
    pub fn claim(&self, directory: &Path) -> std::io::Result<()> {
        let mut owner = self
            .0
            .lock()
            .map_err(|_| std::io::Error::other("Profile ownership unavailable"))?;
        if owner.is_some() {
            return Ok(());
        }
        fs::create_dir_all(directory)?;
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(directory.join("editor.lock"))?;
        file.try_lock()?;
        *owner = Some(file);
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::{Duration, Instant};
    const KEY: &str = "SCRATCHTREE_SYNTHETIC_LOCK_DIRECTORY";
    #[test]
    fn child() {
        let Some(path) = std::env::var_os(KEY) else {
            return;
        };
        let directory = Path::new(&path);
        let owner = ProfileLock::default();
        owner.claim(directory).unwrap();
        fs::write(directory.join("holding"), []).unwrap();
        let start = Instant::now();
        while !directory.join("exit").exists() {
            assert!(start.elapsed() < Duration::from_secs(12));
            std::thread::sleep(Duration::from_millis(10));
        }
        // Skip Rust destructors, just as in an unexpected process exit.
        std::process::exit(0);
    }
    #[test]
    fn exclusive_between_processes_and_released_by_kernel() {
        let root = std::env::temp_dir().join(format!(
            "scratchtree-lock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let directory = root.join("profile");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "profile_lock::tests::child"])
            .env(KEY, &directory)
            .spawn()
            .unwrap();
        let start = Instant::now();
        while !directory.join("holding").exists() {
            assert!(child.try_wait().unwrap().is_none());
            assert!(start.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(10));
        }
        let lock = ProfileLock::default();
        assert_eq!(
            lock.claim(&directory).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        ProfileLock::default().claim(&root.join("another")).unwrap();
        fs::write(directory.join("exit"), []).unwrap();
        assert!(child.wait().unwrap().success());
        lock.claim(&directory).unwrap();
        lock.claim(&directory).unwrap();
        drop(lock);
        fs::remove_dir_all(&root).unwrap();
    }
}
