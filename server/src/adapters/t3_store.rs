//! Read-only access to T3's projection database over one long-lived connection.
//! Results are reused until another process commits to the database, so an idle
//! T3 costs a single `PRAGMA data_version` per query.
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

struct Cached {
    param: Option<String>,
    rows: Vec<Value>,
}

pub(super) struct Store {
    path: PathBuf,
    identity: Option<(u64, u64)>,
    conn: Connection,
    version: i64,
    cache: HashMap<&'static str, Cached>,
    #[cfg(test)]
    executed: usize,
}

/// Tells a replaced database file from the one already open. Windows does not
/// allow replacing an open database, so the creation time is only a fallback.
fn identity(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let created = meta.created().ok()?.duration_since(std::time::SystemTime::UNIX_EPOCH).ok()?;
        Some((created.as_secs(), u64::from(created.subsec_nanos())))
    }
}

impl Store {
    fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_secs(2))?;
        Ok(Self {
            path: path.to_owned(),
            identity: identity(path),
            conn,
            version: 0,
            cache: HashMap::new(),
            #[cfg(test)]
            executed: 0,
        })
    }

    /// Rows of `sql`, with `param` bound to `?1` when the statement takes one.
    fn rows(&mut self, sql: &'static str, param: Option<&str>) -> rusqlite::Result<&[Value]> {
        // Changes only when some other connection has committed.
        let version = self.conn.query_row("PRAGMA data_version", [], |row| row.get(0))?;
        if version != self.version {
            self.cache.clear();
            self.version = version;
        }
        if self.cache.get(sql).is_none_or(|hit| hit.param.as_deref() != param) {
            let rows = self.run(sql, param)?;
            self.cache.insert(sql, Cached { param: param.map(str::to_owned), rows });
        }
        Ok(&self.cache[sql].rows)
    }

    fn run(&mut self, sql: &'static str, param: Option<&str>) -> rusqlite::Result<Vec<Value>> {
        #[cfg(test)]
        {
            self.executed += 1;
        }
        let mut stmt = self.conn.prepare_cached(sql)?;
        let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = stmt.query(rusqlite::params_from_iter(param))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut object = Map::with_capacity(names.len());
            for (i, name) in names.iter().enumerate() {
                let value = match row.get_ref(i)? {
                    ValueRef::Null | ValueRef::Blob(_) => Value::Null,
                    ValueRef::Integer(n) => n.into(),
                    ValueRef::Real(f) => f.into(),
                    ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
                };
                object.insert(name.clone(), value);
            }
            out.push(Value::Object(object));
        }
        Ok(out)
    }
}

/// Run a read-only query, reusing the open connection held in `slot`. `None` when
/// the database cannot be read or its rows do not fit `T`.
pub(super) fn query_in<T: DeserializeOwned>(
    slot: &mut Option<Store>,
    path: &Path,
    sql: &'static str,
    param: Option<&str>,
) -> Option<Vec<T>> {
    if slot.as_ref().is_some_and(|s| s.path != path || s.identity != identity(path)) {
        *slot = None;
    }
    if slot.is_none() {
        *slot = Store::open(path).ok();
    }
    match slot.as_mut()?.rows(sql, param) {
        Ok(rows) => rows.iter().map(|row| T::deserialize(row).ok()).collect(),
        Err(error) => {
            tracing::debug!(%error, "T3 database query failed; reopening on the next poll");
            *slot = None;
            None
        }
    }
}

/// [`query_in`] against the live T3 database.
pub(super) fn query<T: DeserializeOwned>(sql: &'static str, param: Option<&str>) -> Option<Vec<T>> {
    static STORE: Mutex<Option<Store>> = Mutex::new(None);
    let path = crate::platform::t3_home()?.join("userdata").join("statev2.sqlite");
    let mut slot = STORE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    query_in(&mut slot, &path, sql, param)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize, Debug, PartialEq)]
    struct Row {
        id: String,
        n: Option<i64>,
    }
    const ALL: &str = "SELECT id, n FROM t ORDER BY id";
    const SOME: &str = "SELECT id, n FROM t WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id";

    fn row(id: &str, n: Option<i64>) -> Row {
        Row { id: id.into(), n }
    }

    #[test]
    fn queries_rerun_only_after_another_connection_commits_or_the_file_is_replaced() {
        let dir = std::env::temp_dir().join(format!("skywatch-store-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("state.sqlite");
        let _ = std::fs::remove_file(&db);
        let mut slot = None;
        assert!(query_in::<Row>(&mut slot, &db, ALL, None).is_none(), "no database yet");

        let writer = Connection::open(&db).unwrap();
        writer
            .execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (id TEXT, n INTEGER); INSERT INTO t VALUES ('a', 1), ('b', NULL);")
            .unwrap();
        let executed = |slot: &Option<Store>| slot.as_ref().unwrap().executed;
        for _ in 0..3 {
            assert_eq!(query_in::<Row>(&mut slot, &db, ALL, None).unwrap(), [row("a", Some(1)), row("b", None)]);
        }
        assert_eq!(executed(&slot), 1, "unchanged database is not re-queried");

        assert_eq!(query_in::<Row>(&mut slot, &db, SOME, Some(r#"["b"]"#)).unwrap(), [row("b", None)]);
        assert_eq!(query_in::<Row>(&mut slot, &db, SOME, Some(r#"["a"]"#)).unwrap(), [row("a", Some(1))]);
        assert_eq!(executed(&slot), 3, "a different parameter is a different query");

        writer.execute("INSERT INTO t VALUES ('c', 3)", []).unwrap();
        assert_eq!(query_in::<Row>(&mut slot, &db, ALL, None).unwrap().len(), 3);
        assert_eq!(executed(&slot), 4);

        #[cfg(unix)]
        {
            let fresh = dir.join("fresh.sqlite");
            Connection::open(&fresh)
                .unwrap()
                .execute_batch("CREATE TABLE t (id TEXT, n INTEGER); INSERT INTO t VALUES ('z', 9);")
                .unwrap();
            std::fs::rename(&fresh, &db).unwrap();
            for side in ["state.sqlite-wal", "state.sqlite-shm"] {
                let _ = std::fs::remove_file(dir.join(side));
            }
            assert_eq!(query_in::<Row>(&mut slot, &db, ALL, None).unwrap(), [row("z", Some(9))]);
        }
        drop((slot, writer));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
