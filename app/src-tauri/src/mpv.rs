//! Hands a stream to an external desktop player (mpv, VLC, Kodi, or custom executable),
//! for formats the webview cannot decode (MKV, HEVC, DASH, ...).
//! Cross-platform support for Windows, macOS, and Linux.

use std::{collections::HashMap, path::PathBuf, process::Command};

use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ExternalPlayer {
    Mpv,
    Vlc,
    Kodi,
}

pub fn open(
    mpv_path: Option<&str>,
    url: &str,
    title: &str,
    headers: &HashMap<String, String>,
    subtitles: &[String],
) -> Result<(), String> {
    open_with(ExternalPlayer::Mpv, mpv_path, url, title, headers, subtitles)
}

pub fn open_with(
    player: ExternalPlayer,
    custom_path: Option<&str>,
    url: &str,
    title: &str,
    headers: &HashMap<String, String>,
    subtitles: &[String],
) -> Result<(), String> {
    let exe = custom_path
        .filter(|p| !p.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| find_player(player))
        .ok_or_else(|| missing_message(player))?;

    let mut cmd = Command::new(&exe);

    match player {
        ExternalPlayer::Mpv => {
            cmd.arg(format!("--force-media-title={title}"));
            for (key, value) in headers {
                match key.to_ascii_lowercase().as_str() {
                    "referer" => cmd.arg(format!("--referrer={value}")),
                    "user-agent" => cmd.arg(format!("--user-agent={value}")),
                    // `-append` adds one entry, so values containing commas stay intact.
                    _ => cmd.arg(format!("--http-header-fields-append={key}: {value}")),
                };
            }
            for sub in subtitles {
                cmd.arg(format!("--sub-file={sub}"));
            }
            cmd.arg("--").arg(url);
        }
        ExternalPlayer::Vlc => {
            cmd.arg(format!("--meta-title={title}"));
            for (key, value) in headers {
                match key.to_ascii_lowercase().as_str() {
                    "referer" => {
                        cmd.arg(format!("--http-referrer={value}"));
                    }
                    "user-agent" => {
                        cmd.arg(format!("--http-user-agent={value}"));
                    }
                    _ => {}
                }
            }
            for sub in subtitles {
                cmd.arg(format!("--sub-file={sub}"));
            }
            cmd.arg(url);
        }
        ExternalPlayer::Kodi => {
            // Kodi accepts direct/proxied media URLs directly as CLI argument.
            cmd.arg(url);
        }
    }

    cmd.spawn()
        .map(drop)
        .map_err(|e| format!("Failed to launch {}: {e}", exe.display()))
}

fn missing_message(player: ExternalPlayer) -> String {
    match player {
        ExternalPlayer::Mpv => {
            "mpv was not found. Install it (https://mpv.io) or set its path in Settings.".into()
        }
        ExternalPlayer::Vlc => {
            "VLC was not found. Install it (https://www.videolan.org/vlc/) or set its path in Settings.".into()
        }
        ExternalPlayer::Kodi => {
            "Kodi was not found. Install it (https://kodi.tv) or set its path in Settings.".into()
        }
    }
}

fn find_player(player: ExternalPlayer) -> Option<PathBuf> {
    let bin_name = match player {
        ExternalPlayer::Mpv => if cfg!(windows) { "mpv.exe" } else { "mpv" },
        ExternalPlayer::Vlc => if cfg!(windows) { "vlc.exe" } else { "vlc" },
        ExternalPlayer::Kodi => if cfg!(windows) { "kodi.exe" } else { "kodi" },
    };

    let on_path = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
        .map(|dir| dir.join(bin_name));

    let common: Vec<PathBuf> = match player {
        ExternalPlayer::Mpv => {
            if cfg!(target_os = "macos") {
                [
                    "/opt/homebrew/bin/mpv",
                    "/usr/local/bin/mpv",
                    "/Applications/mpv.app/Contents/MacOS/mpv",
                ]
                .iter()
                .map(PathBuf::from)
                .collect()
            } else if cfg!(windows) {
                ["ProgramFiles", "LOCALAPPDATA", "USERPROFILE"]
                    .iter()
                    .filter_map(std::env::var_os)
                    .flat_map(|base| {
                        let base = PathBuf::from(base);
                        [base.join("mpv").join(bin_name), base.join("scoop").join("shims").join(bin_name)]
                    })
                    .collect()
            } else {
                ["/usr/bin/mpv", "/usr/local/bin/mpv"].iter().map(PathBuf::from).collect()
            }
        }
        ExternalPlayer::Vlc => {
            if cfg!(target_os = "macos") {
                [
                    "/Applications/VLC.app/Contents/MacOS/VLC",
                    "/opt/homebrew/bin/vlc",
                    "/usr/local/bin/vlc",
                ]
                .iter()
                .map(PathBuf::from)
                .collect()
            } else if cfg!(windows) {
                ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
                    .iter()
                    .filter_map(std::env::var_os)
                    .map(|base| PathBuf::from(base).join("VideoLAN").join("VLC").join(bin_name))
                    .collect()
            } else {
                ["/usr/bin/vlc", "/usr/local/bin/vlc", "/snap/bin/vlc"]
                    .iter()
                    .map(PathBuf::from)
                    .collect()
            }
        }
        ExternalPlayer::Kodi => {
            if cfg!(target_os = "macos") {
                ["/Applications/Kodi.app/Contents/MacOS/Kodi", "/opt/homebrew/bin/kodi"]
                    .iter()
                    .map(PathBuf::from)
                    .collect()
            } else if cfg!(windows) {
                ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
                    .iter()
                    .filter_map(std::env::var_os)
                    .map(|base| PathBuf::from(base).join("Kodi").join(bin_name))
                    .collect()
            } else {
                ["/usr/bin/kodi", "/usr/local/bin/kodi"].iter().map(PathBuf::from).collect()
            }
        }
    };

    on_path.chain(common).find(|p| p.is_file())
}
