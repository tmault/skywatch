//! Who is watching. Adapters poll briskly while a browser is connected, slowly
//! while none is, and at once when the first one arrives.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::{sleep_until, Instant};

/// Gap between polls while someone is watching, and the shortest gap ever.
const WATCHED: Duration = Duration::from_secs(3);
/// Gap between polls while nobody is. Stays inside the window in which a
/// scheduled job still counts as due, so Reapers keep to their schedule.
pub const UNWATCHED: Duration = Duration::from_secs(60);
/// A gap this long leaves data that is not read on every poll out of date.
const QUIET: Duration = Duration::from_secs(15);

#[derive(Default)]
pub struct Viewers {
    count: AtomicUsize,
    arrived: Notify,
}

/// One connected browser; dropping it leaves.
pub struct Viewer(Arc<Viewers>);

impl Drop for Viewer {
    fn drop(&mut self) {
        self.0.count.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Viewers {
    pub fn join(self: &Arc<Self>) -> Viewer {
        self.count.fetch_add(1, Ordering::SeqCst);
        // Keeps a permit if the poller is busy, so an arrival is never missed.
        self.arrived.notify_one();
        Viewer(Arc::clone(self))
    }

    /// Wait until the poll after the one that ran from `started` to `ended` is due.
    /// Polls rest between each other, but a slow poll does not push the next idle one
    /// back. True when it follows a quiet spell, so slow-changing data needs refreshing
    /// too. Safe to cancel and call again with the same times.
    pub async fn next_poll(&self, started: Instant, ended: Instant) -> bool {
        sleep_until(ended + WATCHED).await;
        while self.count.load(Ordering::SeqCst) == 0 {
            tokio::select! {
                _ = self.arrived.notified() => {} // may have left again already
                _ = sleep_until(started + UNWATCHED) => break,
            }
        }
        ended.elapsed() >= QUIET
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Seconds from `last` until the next poll, and whether it follows a quiet spell.
    async fn wait(viewers: &Viewers, last: Instant) -> (u64, bool) {
        let quiet = viewers.next_poll(last, last).await;
        (last.elapsed().as_secs(), quiet)
    }

    #[tokio::test(start_paused = true)]
    async fn polls_briskly_only_while_someone_is_watching() {
        let viewers = Arc::new(Viewers::default());
        assert_eq!(wait(&viewers, Instant::now()).await, (60, true));

        let viewer = viewers.join();
        assert_eq!(wait(&viewers, Instant::now()).await, (3, false));
        assert_eq!(wait(&viewers, Instant::now()).await, (3, false));

        drop(viewer);
        assert_eq!(wait(&viewers, Instant::now()).await, (60, true));
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_poll_does_not_push_back_the_next_idle_one() {
        let viewers = Viewers::default();
        for (took, gap) in [(0, 60), (40, 20), (57, 3), (300, 3)] {
            let started = Instant::now();
            tokio::time::sleep(Duration::from_secs(took)).await;
            let ended = Instant::now();
            viewers.next_poll(started, ended).await;
            assert_eq!(ended.elapsed().as_secs(), gap, "after a poll of {took} s");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_arrival_wakes_an_idle_poller_but_flapping_does_not_flood_it() {
        let viewers = Arc::new(Viewers::default());
        let arrive_at = |secs| {
            let viewers = Arc::clone(&viewers);
            async move {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                viewers.join()
            }
        };
        let last = Instant::now();
        let (waited, viewer) = tokio::join!(wait(&viewers, last), arrive_at(20));
        assert_eq!(waited, (20, true));
        drop(viewer);

        // A brief absence, such as a page reload, is not a quiet spell.
        let (waited, viewer) = tokio::join!(wait(&viewers, Instant::now()), arrive_at(5));
        assert_eq!(waited, (5, false));
        drop(viewer);

        // Arriving just after a poll still waits out the shortest gap.
        let last = Instant::now();
        let (waited, viewer) = tokio::join!(wait(&viewers, last), arrive_at(1));
        assert_eq!(waited, (3, false));
        drop(viewer);

        // Came and went during the last poll: the stored wake-up is not a viewer.
        for _ in 0..50 {
            drop(viewers.join());
        }
        assert_eq!(wait(&viewers, Instant::now()).await, (60, true));
    }
}
