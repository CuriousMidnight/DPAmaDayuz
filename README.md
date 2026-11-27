# DashPlay — Embeddable Stream Player

A clean, full-viewport browser video player for **MPEG-DASH (`.mpd`)**, **HLS (`.m3u8`)**, **FLV (`.flv`)**, **MP4 (`.mp4`)**, and **MKV (`.mkv`)** streams with key decryption, designed to be embedded directly via `<iframe>` or hosted on GitHub Pages.

## Configuration (`channels.json`)

Edit `channels.json` to configure your stream URLs, button titles, and keys.

- **Single stream**: When only 1 stream is configured, the top-right channel switcher is hidden.
- **Multiple streams (2 or 3+)**: When 2 or more streams are configured, small translucent buttons (matching each stream's `title`, e.g. `Main`, `Cam 1`, `Cam 2`) appear in the top-right corner of the player so viewers can switch channels.

### Example `channels.json` (Single Stream)

```json
{
  "streams": [
    {
      "title": "Main",
      "url": "https://survapi.channel.or.jp/ex/proxy/fe41317c?type=dash",
      "type": "dash",
      "keys": [
        "0ec16ee185e53f178347eeb388be70f8:5805464675410d84e9289ee2c47dd042",
        "6d3ba563605830c3a1694611e40524d0:43759f4fa791544cb30cedfeec4f673a",
        "c127f9fb374545e1e1804ce04da3af1c:fcaece86dd4425e8c3479a6e76728855"
      ]
    }
  ]
}
```

### Example `channels.json` (Multi-Stream: Main + Cam 1 + Cam 2)

```json
{
  "streams": [
    {
      "title": "Main",
      "url": "https://example.com/main.mpd",
      "type": "dash",
      "keys": [
        "kid1hex:key1hex"
      ]
    },
    {
      "title": "Cam 1",
      "url": "https://example.com/cam1.mpd",
      "type": "dash",
      "keys": [
        "kid2hex:key2hex"
      ]
    },
    {
      "title": "Cam 2",
      "url": "https://example.com/cam2.m3u8"
    }
  ]
}
```

## Embedding via `<iframe>`

```html
<iframe
  src="https://your-domain.com/index.html"
  width="100%"
  height="540"
  frameborder="0"
  allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
  allowfullscreen
></iframe>
```

Optional query parameters:
- `?ch=2` or `?ch=Cam%201` — Start on a specific channel by 1-based index or title.
- `?config=other.json` — Load a different JSON config file.
