# <img src="icons/favicon.svg" alt="CarPlayer logo" height="48" style="vertical-align: middle;"> CarPlayer

A simple web video player that lets passengers, especially kids, watch videos while driving by bypassing standard in-car
entertainment restrictions.

<img src="docs/screenshots/in-car.png" alt="CarPlayer dashboard on the car screen" width="800">

> Disclaimer: Use responsibly. This project is intended for passengers only. The driver must stay focused on the road at
> all times.

## How to use in the car

1. Open your car's browser.
2. Go to: <https://carplayer.oxyconit.com/>.
3. Pick a tab in the dock at the bottom: Play link, Jellyfin, Invidious, IPTV, Radio or Mirror screen.
4. Type the link or settings on the car screen, or scan the QR code with your phone and send them from there.
5. Watch or listen. The app keeps playing while the car is in Drive.

## Functions

### Dashboard

- Widgets: clock, weather, GPS speed, G-Force meter, calculator, todo list, Jellyfin rows and Favorites.

### Video

- Play direct video links (.mp4, .webm, HLS .m3u8, live streams), typed in or sent from your phone ("Play link").
- Play videos from your Jellyfin server and search its library; video codec and buffer are set in the Jellyfin tab.
- Invidious: search and play videos from your own Invidious instance, through its API. With an
  empty search field the tab shows the instance's popular videos. An instance behind a login can be opened
  to the app with a secret path that your reverse proxy strips: `https://invidious.example/<key>`.
- Heart button in the player saves the current video to Favorites.
- Playback speed, captions, audio track and quality selection; live streams show a red "LIVE" badge.
- Resume where you left off, and recent history on the History tab.
- Dolby audio (AC-3 / E-AC-3) is converted in the browser as a last resort, when a stream has no other audio track.

### TV and radio

- IPTV: your own M3U playlist with a program guide (XMLTV) shown as a timeline in your local time zone.
  Mark channels with a heart and filter them with the Favorites chip.
- Radio: search the radio-browser.info directory, see popular stations in your country (from the browser language),
  in other countries or worldwide, add your own stream links and keep them in "My stations". No stations are
  pre-added.

### Phone and car

- Send links and settings from your phone with a QR code, without typing long URLs in the car.
- Open link: send any web page from your phone and open it in the car browser.
- Mirror: show a phone or laptop screen in the car.
- Move all settings between devices with "Move settings" on the About page.

## Relay backend (VPS)

QR code sharing sends small payloads through a short-lived HTTP relay session:

1. Car creates a relay session (`sessionId`, `readToken`, `writeToken`) with TTL.
2. QR contains only `sessionId` + `writeToken`.
3. Phone sends a payload (for example `video-url`, `jellyfin-config`, `iptv-config`, `radio-station`, `invidious-config`,
   `redirect-url` or `settings-import`) to the relay.
4. Car polls relay and consumes queued payloads. The relay keeps them in memory only, for at most 180 seconds.

Why not P2P? It avoids LTE/hotspot NAT issues entirely because it is an HTTPS relay

### Deploy QR relay on your VPS (Docker Compose)

Start from project root: `docker compose up -d --build`

## Screenshots

All screenshots are taken at 773x601, the size of the Tesla browser with its enlarged UI.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/dashboard.png" alt="Dashboard with GPS speed, weather and favorites, in dark and light theme"></td>
    <td width="50%"><img src="docs/screenshots/player.png" alt="Video player with captions, speed and favorite controls"></td>
  </tr>
  <tr>
    <td>Dashboard with widgets, in dark and light theme</td>
    <td>Video player</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/iptv.png" alt="IPTV channel list with a program guide timeline"></td>
    <td><img src="docs/screenshots/radio.png" alt="Radio stations with one playing"></td>
  </tr>
  <tr>
    <td>IPTV with the program guide</td>
    <td>Radio</td>
  </tr>
</table>

<img src="docs/screenshots/phone-to-car.png" alt="QR code on the car screen and the Send to Car form on a phone" width="800">

Scan the QR code in the car, paste a link on your phone and tap "Send to Car".

The videos are the Blender open movies Big Buck Bunny and Tears of Steel (CC BY). The IPTV channels and the program
guide are made up for the screenshot.

## Development

We use vanilla HTML, CSS and JS files - we don't need any bundler or compiler.

### Installation

```bash
git clone git@github.com:KamilDzierbicki/carplayer.git
cd carplayer
```

### Run locally

### Option 1: Go Server (Recommended, required for sharing link via QR code) - 

```bash
go run main.go
```
*The app will be available at `http://localhost:8080/`. This runs both the static site and the relay backend.*

### Option 2: Any static server

Playback works with any static file server (for example `python3 -m http.server`), but QR code sharing needs the
relay from Option 1. Opening `index.html` straight from disk does not work, because browsers block ES modules on
`file://` pages.

## Limitations

- CORS must be enabled on media hosts (`Access-Control-Allow-Origin`).
- Browser must support WebCodecs + MediaSource for full functionality.
- Some videos needs your own CORS proxy, and some IPTV and EPG servers need one too.

## Contributing

Contributions are welcome.

The status of this project is POC. When I have time, I will rewrite it using a more modern approach.
I did a lot of testing and debugging, so a lot of dead code left.

1. Fork the repository.
2. Create a feature branch:`git checkout -b feature/my-change`
3. Make focused changes in small commits.
4. Run manual checks locally.
5. Open a Pull Request with:
    - what changed,
    - why it changed,
    - how it was tested (steps/screenshots/GIF if UI impact).

## License

This project is licensed under the MIT License.
