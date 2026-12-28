//! Latest host device totals only. No interface names, addresses or counters leave this process.
use std::collections::BTreeMap;
use std::io;
use std::time::{Duration, Instant};

const MAX_TABLE_BYTES: usize = 64 * 1024;
const MAX_INTERFACES: usize = 128;

#[derive(Debug)]
pub(crate) struct Sample {
    at: Instant,
    devices: BTreeMap<u32, (u64, u64)>,
}

fn parse(
    text: &str,
    at: Instant,
    device_index: impl Fn(&str) -> io::Result<Option<u32>>,
) -> Option<Sample> {
    if text.len() > MAX_TABLE_BYTES {
        return None;
    }
    let mut devices = BTreeMap::new();
    for (index, line) in text.lines().skip(2).enumerate() {
        if index >= MAX_INTERFACES {
            return None;
        }
        let (interface, values) = line.split_once(':')?;
        let name = interface.trim();
        if name.is_empty() || name == "." || name == ".." || name.contains('/') {
            return None;
        }
        if name == "lo" {
            continue;
        }
        let Some(id) = device_index(name).ok()? else {
            continue;
        };
        let mut fields = values.split_whitespace();
        let rx = fields.next()?.parse().ok()?;
        let tx = fields.nth(7)?.parse().ok()?;
        if fields.count() != 7 || devices.insert(id, (rx, tx)).is_some() {
            return None;
        }
    }
    (!devices.is_empty()).then_some(Sample { at, devices })
}

#[cfg(target_os = "linux")]
pub(crate) fn sample() -> Option<Sample> {
    use std::fs::File;
    use std::io::Read;
    use std::path::Path;

    let mut text = String::new();
    File::open("/proc/net/dev")
        .ok()?
        .take(MAX_TABLE_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    parse(&text, Instant::now(), |name| {
        let base = Path::new("/sys/class/net").join(name);
        // Count device-backed NICs (including virtio), never the software
        // bridge, veth, VLAN or bond device stacked above them.
        if !base.join("device").try_exists()? {
            return Ok(None);
        }
        let mut id = String::new();
        File::open(base.join("ifindex"))?
            .take(16)
            .read_to_string(&mut id)?;
        let index = id
            .trim()
            .parse::<u32>()
            .map_err(|_| io::ErrorKind::InvalidData)?;
        Ok(Some(index))
    })
}

/// Always advance or invalidate the baseline, even on a bad sample. Never
/// subtract aggregate totals: one NIC's traffic can mask another NIC's reset.
pub(crate) fn update(previous: &mut Option<Sample>, current: Option<Sample>) -> Option<(u64, u64)> {
    let before = std::mem::replace(previous, current)?;
    let after = previous.as_ref()?;
    let elapsed = after.at.checked_duration_since(before.at)?;
    if elapsed.is_zero()
        || elapsed > Duration::from_secs(120)
        || after.devices.len() != before.devices.len()
    {
        return None;
    }
    let (mut rx, mut tx) = (0_u64, 0_u64);
    for (id, (received, sent)) in &after.devices {
        let old = before.devices.get(id)?;
        rx = rx.checked_add(received.checked_sub(old.0)?)?;
        tx = tx.checked_add(sent.checked_sub(old.1)?)?;
    }
    let per_second = |bytes: u64| {
        let ns = elapsed.as_nanos();
        let value = (u128::from(bytes) * 1_000_000_000 + ns / 2) / ns;
        (value <= 9_007_199_254_740_991).then_some(value as u64)
    };
    Some((per_second(rx)?, per_second(tx)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counters(start: Instant, ms: u64, rows: &[(u32, u64, u64)]) -> Option<Sample> {
        let text = rows.iter().fold(
            String::from("header\nfields\n"),
            |mut table, (id, rx, tx)| {
                table.push_str(&format!(
                    " eth{id}: {rx} 0 0 0 0 0 0 0 {tx} 0 0 0 0 0 0 0\n"
                ));
                table
            },
        );
        parse(&text, start + Duration::from_millis(ms), |name| {
            Ok(name.strip_prefix("eth").and_then(|id| id.parse().ok()))
        })
    }

    #[test]
    fn two_monotonic_samples_sum_per_device_and_preserve_zero() {
        let at = Instant::now();
        let mut last = None;
        assert_eq!(
            update(&mut last, counters(at, 0, &[(2, 60, 30), (4, 10, 20)])),
            None
        );
        assert_eq!(
            update(&mut last, counters(at, 2000, &[(4, 30, 20), (2, 81, 30)])),
            Some((21, 0))
        );
        assert_eq!(
            update(&mut last, counters(at, 2500, &[(4, 30, 23), (2, 81, 40)])),
            Some((0, 26))
        );
    }

    #[test]
    fn discard_incomplete_resets_and_old_windows_then_recover() {
        let at = Instant::now();
        let mut last = counters(at, 0, &[(2, 100, 10), (3, 1, 100)]);
        assert_eq!(
            update(&mut last, counters(at, 1000, &[(2, 1, 10), (3, 400, 100)])),
            None
        );
        assert_eq!(update(&mut last, counters(at, 2000, &[(2, 500, 50)])), None);
        assert_eq!(update(&mut last, counters(at, 3000, &[(4, 501, 50)])), None);
        assert_eq!(update(&mut last, counters(at, 3000, &[(4, 502, 50)])), None);
        assert_eq!(
            update(&mut last, counters(at, 130000, &[(4, 503, 50)])),
            None
        );
        assert_eq!(update(&mut last, None), None);
        assert_eq!(
            update(&mut last, counters(at, 131000, &[(4, 505, 50)])),
            None
        );
        assert_eq!(
            update(&mut last, counters(at, 132000, &[(4, 510, 52)])),
            Some((5, 2))
        );
        assert_eq!(
            update(&mut last, counters(at, 132001, &[(4, u64::MAX, 52)])),
            None
        );
    }

    #[test]
    fn no_device_is_no_data_and_malformed_or_oversized_tables_are_not_partial() {
        let at = Instant::now();
        let virtual_only = "a\nb\nlo: 100\ndocker0: 200\nveth0: 300\n";
        assert!(parse(virtual_only, at, |_| Ok(None)).is_none());
        assert!(parse("a\nb\neth0: 3 4", at, |_| Ok(Some(1))).is_none());
        assert!(parse("a\nb\n../foo: 0", at, |_| panic!()).is_none());
        assert!(parse(&"a".repeat(MAX_TABLE_BYTES + 1), at, |_| panic!()).is_none());
        assert!(counters(at, 0, &[(1, 0, 0), (1, 0, 0)]).is_none());
        let many: Vec<_> = (1..=129).map(|i| (i, 0, 0)).collect();
        assert!(counters(at, 0, &many).is_none());
    }
}
