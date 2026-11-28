"""
YouTube Downloader - LINK-ONLY backend.

This server NEVER downloads a video file. It only asks yt-dlp for the
direct (googlevideo) stream URLs and hands them back to the Chrome
extension, which then downloads the file over the user's own internet
via chrome.downloads.

Endpoints:
  GET  /health         -> {"ok": true}
  POST /formats        {url}              -> title/thumbnail/duration + combined formats
  POST /download-link  {url, format_id}   -> {url, filename, ext, filesize}

Designed for Render free tier: light, stateless, no ffmpeg, no storage.
"""

import re
from urllib.parse import urlparse

import yt_dlp
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

app = FastAPI(title="YouTube Downloader Backend (link-only)")

# The extension runs on chrome-extension:// origins, which cannot be
# enumerated ahead of time, so CORS is open. The API is unauthenticated
# and returns only public stream metadata, so this is acceptable for MVP.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}


class FormatsRequest(BaseModel):
    url: str


class DownloadLinkRequest(BaseModel):
    url: str
    format_id: str


def is_youtube_url(url: str) -> bool:
    """Accept watch / youtu.be / shorts / music.youtube.com URLs only."""
    try:
        parsed = urlparse(url.strip())
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.netloc or "").lower().split("@")[-1].split(":")[0]
    return host in ALLOWED_HOSTS


def error(status: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": message})


# yt-dlp client fallbacks. YouTube often blocks the default clients from
# datacenter IPs with "Sign in to confirm you're not a bot". The android
# client has worked reliably in prior testing, so it is tried first,
# then web, then yt-dlp defaults.
CLIENT_ATTEMPTS = [
    {"youtube": {"player_client": ["android"]}},
    {"youtube": {"player_client": ["web"]}},
    {"youtube": {"player_client": ["android", "web"]}},
    None,  # yt-dlp defaults
]


def base_opts() -> dict:
    return {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
    }


def _extract_once(url: str, extra: dict | None, extractor_args) -> dict:
    opts = base_opts()
    if extra:
        opts.update(extra)
    if extractor_args is not None:
        opts["extractor_args"] = extractor_args
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def _richness(info: dict) -> tuple:
    """Score an extraction by what the extension can actually offer:
    highest combined height first, then whether an audio option exists."""
    fmts = combined_formats(info)
    max_height = max((f["height"] for f in fmts), default=0)
    has_audio = any(f["height"] == 0 for f in fmts)
    return (max_height, 1 if has_audio else 0, len(fmts))


def extract_info(url: str, extra: dict | None = None) -> dict:
    """
    Extract video info, trying each player client in order.
    Note: the android client often returns ONLY the 360p combined
    format, so a successful-but-poor result is not accepted blindly -
    remaining clients are tried and the richest result wins. A result
    with a >=720p combined format plus an audio option is accepted
    immediately.
    """
    best: dict | None = None
    best_score: tuple | None = None
    last_exc: Exception | None = None
    for attempt in CLIENT_ATTEMPTS:
        try:
            info = _extract_once(url, extra, attempt)
        except Exception as exc:  # yt_dlp.utils.DownloadError and friends
            last_exc = exc
            continue
        if extra and "format" in extra:
            return info  # a specific format was requested; first success wins
        score = _richness(info)
        if best_score is None or score > best_score:
            best, best_score = info, score
        if score[0] >= 720 and score[1] == 1:
            break  # good enough: HD combined + audio option
    if best is not None:
        return best
    raise last_exc  # type: ignore[misc]


def mb(size) -> float | None:
    if not size:
        return None
    return round(size / (1024 * 1024), 2)


def combined_formats(info: dict) -> list[dict]:
    """
    Only formats that carry BOTH video and audio in one file
    (vcodec and acodec set). On YouTube that is typically:
      - 360p mp4 (format 18)
      - 720p mp4 (format 22, when the video provides it)
    Separate DASH video-only streams are deliberately NOT offered in
    this MVP (they would need a server-side merge for audio).
    Plus one audio-only m4a option.
    """
    formats = info.get("formats") or []
    by_height: dict[int, dict] = {}
    audio_best = None

    for f in formats:
        vcodec = f.get("vcodec") or "none"
        acodec = f.get("acodec") or "none"
        if vcodec != "none" and acodec != "none":
            height = f.get("height")
            if not height:
                continue
            entry = {
                "format_id": str(f.get("format_id")),
                "label": f"{height}p",
                "height": height,
                "ext": f.get("ext") or "mp4",
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "filesize_approx_mb": mb(f.get("filesize") or f.get("filesize_approx")),
            }
            # Prefer mp4 when the same height exists in several containers.
            existing = by_height.get(height)
            if existing is None or (existing["ext"] != "mp4" and entry["ext"] == "mp4"):
                by_height[height] = entry
        elif vcodec == "none" and acodec != "none":
            # Audio-only: prefer m4a (plays everywhere), then highest bitrate.
            score = (1 if f.get("ext") == "m4a" else 0, f.get("abr") or 0)
            if audio_best is None or score > audio_best[0]:
                audio_best = (score, f)

    result = [by_height[h] for h in sorted(by_height, reverse=True)]
    if audio_best is not None:
        f = audio_best[1]
        result.append(
            {
                "format_id": str(f.get("format_id")),
                "label": "Audio only",
                "height": 0,
                "ext": f.get("ext") or "m4a",
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "filesize_approx_mb": mb(f.get("filesize") or f.get("filesize_approx")),
            }
        )
    return result


def safe_filename(title: str, ext: str) -> str:
    name = re.sub(r'[\\/:*?"<>|]', "", title or "video").strip()
    name = re.sub(r"\s+", " ", name)[:120].strip() or "video"
    return f"{name}.{ext}"


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/formats")
def formats(req: FormatsRequest):
    if not is_youtube_url(req.url):
        return error(400, "Ye YouTube ka link nahi hai. Sirf youtube.com / youtu.be links chalenge.")
    try:
        info = extract_info(req.url)
    except Exception as exc:
        return error(502, f"Video ki info nahi mil saki: {str(exc)[:200]}")
    fmts = combined_formats(info)
    if not fmts:
        return error(404, "Is video ke liye koi combined (audio+video) format nahi mila.")
    return {
        "title": info.get("title"),
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "formats": fmts,
    }


@app.post("/download-link")
def download_link(req: DownloadLinkRequest):
    if not is_youtube_url(req.url):
        return error(400, "Ye YouTube ka link nahi hai. Sirf youtube.com / youtu.be links chalenge.")
    try:
        info = extract_info(req.url, extra={"format": str(req.format_id)})
    except Exception as exc:
        return error(502, f"Download link nahi mil saka: {str(exc)[:200]}")

    # With a single format selected, the direct URL is on the info dict
    # itself or on the first requested format.
    direct_url = info.get("url")
    ext = info.get("ext") or "mp4"
    filesize = info.get("filesize") or info.get("filesize_approx")
    if not direct_url:
        requested = info.get("requested_formats") or []
        if requested:
            direct_url = requested[0].get("url")
            ext = requested[0].get("ext") or ext
            filesize = filesize or requested[0].get("filesize") or requested[0].get("filesize_approx")
    if not direct_url:
        # Fallback: look the format up in the full format list.
        for f in info.get("formats") or []:
            if str(f.get("format_id")) == str(req.format_id) and f.get("url"):
                direct_url = f["url"]
                ext = f.get("ext") or ext
                filesize = f.get("filesize") or f.get("filesize_approx")
                break
    if not direct_url:
        return error(404, "Is quality ka direct link nahi mila. Dusri quality try karo.")

    return {
        "url": direct_url,
        "filename": safe_filename(info.get("title") or "video", ext),
        "ext": ext,
        "filesize": filesize,
        "filesize_approx_mb": mb(filesize),
    }
