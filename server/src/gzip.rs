//! Gzipped copies of the web files. Each file is compressed once, off the async
//! runtime, and the copy is reused until the file's contents change.
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::http::header::ACCEPT_ENCODING;
use axum::http::HeaderMap;
use flate2::{write::GzEncoder, Compression};
use tokio::sync::Mutex;

/// Smaller files would not travel any faster.
const MIN_SIZE: usize = 1024;

struct Cached {
    /// What was compressed. Compared with the file each time, as an edit can keep both
    /// the size and the modified time.
    raw: Vec<u8>,
    gzipped: Bytes,
}

struct File {
    path: PathBuf,
    /// Held while compressing, so simultaneous requests share one result.
    copy: Arc<Mutex<Option<Cached>>>,
}

/// The files present at startup by URL path. The set is fixed, so requests cannot
/// grow it; a file added later is served uncompressed until the next restart.
pub struct Gzipped(HashMap<String, File>);

impl Gzipped {
    pub fn new(web_dir: &Path) -> Self {
        let mut files = HashMap::new();
        add_dir(web_dir, "/", &mut files);
        Self(files)
    }

    /// The current gzipped copy of the file at `url_path`, if it has one.
    pub async fn get(&self, url_path: &str) -> Option<Bytes> {
        let file = self.0.get(url_path)?;
        let mut copy = Arc::clone(&file.copy).lock_owned().await;
        let path = file.path.clone();
        let task = tokio::task::spawn_blocking(move || {
            let raw = std::fs::read(path).ok().filter(|raw| raw.len() >= MIN_SIZE)?;
            if copy.as_ref().is_none_or(|copy| copy.raw != raw) {
                *copy = Some(Cached { gzipped: gzip(&raw), raw });
            }
            copy.as_ref().map(|copy| copy.gzipped.clone())
        });
        task.await.ok()?
    }
}

fn add_dir(dir: &Path, url: &str, files: &mut HashMap<String, File>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Ok(name) = entry.file_name().into_string() else { continue };
        // Links to directories are not followed: one pointing back up would never end.
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            add_dir(&path, &format!("{url}{name}/"), files);
        } else if matches!(path.extension().and_then(|e| e.to_str()), Some("html" | "js" | "css" | "json" | "svg")) {
            let url = if name == "index.html" { url.to_owned() } else { format!("{url}{name}") };
            files.insert(url, File { path, copy: Arc::default() });
        }
    }
}

pub fn gzip(raw: &[u8]) -> Bytes {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(raw).expect("writing to memory cannot fail");
    encoder.finish().expect("writing to memory cannot fail").into()
}

/// Whether the client takes gzip. A `gzip` entry outranks `*`, and `q=0` refuses.
pub fn accepted(headers: &HeaderMap) -> bool {
    let mut any = false;
    for value in headers.get_all(ACCEPT_ENCODING) {
        for entry in value.to_str().unwrap_or("").split(',') {
            let mut parts = entry.split(';').map(str::trim);
            let coding = parts.next().unwrap_or("");
            let quality = parts.find_map(|p| p.strip_prefix("q=").or(p.strip_prefix("Q=")));
            let wanted = quality.is_none_or(|q| q.trim().parse::<f32>().is_ok_and(|q| q > 0.0));
            if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
                return wanted;
            }
            any |= coding == "*" && wanted;
        }
    }
    any
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn unzip(bytes: &[u8]) -> String {
        let mut text = String::new();
        flate2::read::GzDecoder::new(bytes).read_to_string(&mut text).unwrap();
        text
    }

    #[tokio::test]
    async fn a_file_is_compressed_once_until_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("vendor")).unwrap();
        let path = dir.path().join("vendor/a.js");
        std::fs::write(&path, "old line\n".repeat(500)).unwrap();
        let gzipped = Gzipped::new(dir.path());

        let (first, second) = tokio::join!(gzipped.get("/vendor/a.js"), gzipped.get("/vendor/a.js"));
        let (first, second) = (first.unwrap(), second.unwrap());
        assert_eq!(first.as_ptr(), second.as_ptr(), "simultaneous requests share one copy");
        assert_eq!(gzipped.get("/vendor/a.js").await.unwrap().as_ptr(), first.as_ptr());
        assert_eq!(unzip(&first), "old line\n".repeat(500));

        std::fs::write(&path, "new line!\n".repeat(500)).unwrap();
        assert_eq!(unzip(&gzipped.get("/vendor/a.js").await.unwrap()), "new line!\n".repeat(500));

        for missing in ["/vendor/../vendor/a.js", "//vendor/a.js", "/vendor/%61.js", "/b.js"] {
            assert!(gzipped.get(missing).await.is_none(), "{missing}");
        }
        std::fs::remove_file(&path).unwrap();
        assert!(gzipped.get("/vendor/a.js").await.is_none());
    }

    #[tokio::test]
    async fn an_edit_that_keeps_the_size_and_modified_time_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.js");
        std::fs::write(&path, "old line\n".repeat(500)).unwrap();
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        let gzipped = Gzipped::new(dir.path());
        assert!(unzip(&gzipped.get("/a.js").await.unwrap()).starts_with("old"));

        std::fs::write(&path, "new line\n".repeat(500)).unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(modified).unwrap();
        assert!(unzip(&gzipped.get("/a.js").await.unwrap()).starts_with("new"));
    }

    #[cfg(unix)]
    #[test]
    fn links_back_up_the_tree_are_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.js"), "a").unwrap();
        for link in ["one", "two"] {
            std::os::unix::fs::symlink(dir.path(), dir.path().join(link)).unwrap();
        }
        assert_eq!(Gzipped::new(dir.path()).0.into_keys().collect::<Vec<_>>(), ["/a.js"]);
    }

    #[test]
    fn accept_encoding_is_honoured() {
        let accepts = |value: &str| accepted(&HeaderMap::from_iter([(ACCEPT_ENCODING, value.parse().unwrap())]));
        for yes in ["gzip", "gzip, deflate, br, zstd", "br;q=1.0, GZIP;q=0.5", "*", "br, *;q=0.1"] {
            assert!(accepts(yes), "{yes}");
        }
        for no in ["", "br", "identity", "gzip;q=0", "gzip; q=0.000, *", "*;q=0", "gzip;q=nonsense"] {
            assert!(!accepts(no), "{no}");
        }
        assert!(!accepted(&HeaderMap::new()));
    }
}
