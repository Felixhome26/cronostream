//! How far a phone turned an MP4 or MOV: portrait videos are stored lying on
//! their side, with a note how to turn them. Media Foundation hands out the
//! frames as stored, so the thumbnail has to be turned here.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Clockwise degrees (0, 90, 180, 270) the video has to be turned for
/// display. 0 for other formats and anything unreadable.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn clockwise(source: &Path) -> u32 {
    std::fs::File::open(source).ok().and_then(|mut file| read(&mut file)).unwrap_or(0)
}

fn read<R: Read + Seek>(file: &mut R) -> Option<u32> {
    let end = file.seek(SeekFrom::End(0)).ok()?;
    let movie = find(file, 0, end, b"moov")?;
    let mut from = movie.0;
    while let Some(track) = find(file, from, movie.1, b"trak") {
        from = track.1;
        if is_video(file, track).unwrap_or(false) {
            let (start, end) = find(file, track.0, track.1, b"tkhd")?;
            return turn(&bytes(file, start, end.min(start + 100))?);
        }
    }
    None
}

fn bytes<R: Read + Seek>(file: &mut R, start: u64, end: u64) -> Option<Vec<u8>> {
    let mut buffer = vec![0; usize::try_from(end.checked_sub(start)?).ok()?];
    file.seek(SeekFrom::Start(start)).ok()?;
    file.read_exact(&mut buffer).ok()?;
    Some(buffer)
}

/// Start and end of the content of the first box `name` between two places.
fn find<R: Read + Seek>(file: &mut R, mut at: u64, end: u64, name: &[u8; 4]) -> Option<(u64, u64)> {
    while at + 8 <= end {
        let head = bytes(file, at, at + 8)?;
        let mut size = u64::from(u32::from_be_bytes(head[..4].try_into().ok()?));
        let mut header = 8;
        if size == 1 {
            size = u64::from_be_bytes(bytes(file, at + 8, at + 16)?.try_into().ok()?);
            header = 16;
        } else if size == 0 {
            size = end - at;
        }
        let next = at.checked_add(size)?;
        if size < header || next > end {
            return None;
        }
        if &head[4..] == name {
            return Some((at + header, next));
        }
        at = next;
    }
    None
}

fn is_video<R: Read + Seek>(file: &mut R, track: (u64, u64)) -> Option<bool> {
    let media = find(file, track.0, track.1, b"mdia")?;
    let (start, _) = find(file, media.0, media.1, b"hdlr")?;
    Some(bytes(file, start + 8, start + 12)? == b"vide")
}

/// Reads the display matrix of a `tkhd` box.
fn turn(header: &[u8]) -> Option<u32> {
    let matrix = if header.first()? == &1 { 52 } else { 40 };
    let value = |index: usize| -> Option<i32> {
        Some(i32::from_be_bytes(header.get(matrix + index * 4..matrix + index * 4 + 4)?.try_into().ok()?))
    };
    let (a, b) = (value(0)?, value(1)?);
    Some(match (a, b) {
        (0, b) if b > 0 => 90,
        (0, b) if b < 0 => 270,
        (a, 0) if a < 0 => 180,
        _ => 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn boxed(name: &[u8; 4], content: &[u8]) -> Vec<u8> {
        [&(content.len() as u32 + 8).to_be_bytes()[..], name, content].concat()
    }

    fn track(kind: &[u8; 4], a: i32, b: i32, version: u8) -> Vec<u8> {
        let mut header = vec![0u8; if version == 1 { 96 } else { 84 }];
        header[0] = version;
        let matrix = if version == 1 { 52 } else { 40 };
        header[matrix..matrix + 4].copy_from_slice(&(a << 16).to_be_bytes());
        header[matrix + 4..matrix + 8].copy_from_slice(&(b << 16).to_be_bytes());
        let handler = [&[0u8; 8][..], kind, &[0u8; 12]].concat();
        boxed(b"trak", &[boxed(b"tkhd", &header), boxed(b"mdia", &boxed(b"hdlr", &handler))].concat())
    }

    #[test]
    fn reads_the_turn_of_the_video_track() {
        for (a, b, expected) in [(1, 0, 0), (0, 1, 90), (-1, 0, 180), (0, -1, 270)] {
            for version in [0, 1] {
                let movie = [track(b"soun", 1, 0, 0), track(b"vide", a, b, version)].concat();
                let file = [boxed(b"ftyp", b"isom"), boxed(b"mdat", &[7; 50]), boxed(b"moov", &movie)].concat();
                assert_eq!(read(&mut std::io::Cursor::new(file)), Some(expected));
            }
        }
        assert_eq!(read(&mut std::io::Cursor::new(b"RIFF....AVI ".to_vec())), None);
    }
}
