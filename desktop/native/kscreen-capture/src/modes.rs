// A capture device's modes (size, rate, pixel format) and the choice among them, shared by the
// Windows (Media Foundation) and Linux (V4L2) device capture.

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Mode {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    // Uncompressed first: no decode, and the picture the device sends.
    pub rank: u32,
}

// The largest picture at the frame rate asked for (or the fastest the device has), up to 4K.
pub(crate) fn best_mode(modes: &[Mode], fps: u32) -> Option<usize> {
    let target = f64::from(fps) - 0.5;
    let fast = modes.iter().any(|m| m.fps >= target && m.height <= 2160);
    modes
        .iter()
        .enumerate()
        .filter(|(_, m)| m.height <= 2160)
        .max_by(|(_, a), (_, b)| {
            let key = |m: &Mode| {
                let meets = !fast || m.fps >= target;
                (
                    meets,
                    if fast { 0 } else { (m.fps * 100.0) as u64 },
                    u64::from(m.width) * u64::from(m.height),
                    // Closest to the asked rate: no 120 fps mode when 60 was asked.
                    std::cmp::Reverse((m.fps * 100.0) as u64),
                    m.rank,
                )
            };
            key(a).cmp(&key(b))
        })
        .map(|(index, _)| index)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(width: u32, height: u32, fps: f64, rank: u32) -> Mode {
        Mode {
            width,
            height,
            fps,
            rank,
        }
    }

    #[test]
    fn picks_largest_mode_at_requested_rate() {
        let modes = [
            mode(3840, 2160, 30.0, 1),
            mode(1920, 1080, 60.0, 1),
            mode(1920, 1080, 60.0, 2),
            mode(1280, 720, 120.0, 1),
            mode(1920, 1080, 120.0, 1),
        ];
        assert_eq!(best_mode(&modes, 60), Some(2));
        assert_eq!(best_mode(&modes, 30), Some(0));
        // No mode fast enough: the fastest, then the largest.
        let slow = [mode(1920, 1080, 30.0, 1), mode(640, 480, 30.0, 2), mode(640, 480, 15.0, 3)];
        assert_eq!(best_mode(&slow, 60), Some(0));
        // 59.94 counts as 60.
        assert_eq!(best_mode(&[mode(1920, 1080, 59.94, 2)], 60), Some(0));
    }
}
