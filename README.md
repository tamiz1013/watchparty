# 🎬 WatchParty

**⬇️ Download for Mac: https://tamiz1013.github.io/watchparty/** · [All releases](https://github.com/tamiz1013/watchparty/releases)

Watch **Netflix, YouTube, YouTube Music and your own video files** together with friends, in sync, with **voice chat, text chat and emoji reactions**. Anyone can upload a video to the group's shared library and everyone can watch it.

```
┌──────────────── WatchParty.app (Mac DMG / Windows) ────────────────┐
│  Netflix · YouTube · YT Music   │   Our Library (your own files)   │
│  in a secure built-in browser   │   streamed from your server      │
│           ▲ play / pause / seek kept in sync ▲                     │
│  Chat · Reactions · Voice (WebRTC) · Who's in sync / buffering     │
└───────────────┬────────────────────────────────────────────────────┘
                │ HTTPS + WebSocket                ▲ voice: peer-to-peer
┌───────────────▼──────── Your Ubuntu server (Docker) ───────────────┐
│ app     : rooms, sync clock, chat, uploads, ffmpeg conversion      │
│ caddy   : automatic HTTPS (Let's Encrypt)                          │
│ coturn  : voice relay for friends behind strict routers            │
│ jellyfin: (optional) the same library on phones, TVs, browsers     │
└────────────────────────────────────────────────────────────────────┘
```

## The two systems

| | **System 1: WatchParty app** (main) | **System 2: Jellyfin** (optional add-on) |
|---|---|---|
| Netflix / YouTube / YT Music | ✅ synced | ❌ |
| Your own video files | ✅ upload from the app, auto-converted | ✅ same folder, plus your big collection |
| Voice + chat + reactions | ✅ built in | ❌ (use Discord alongside) |
| Group watching | ✅ | ✅ "SyncPlay" |
| Devices | Mac, Windows | Phone, TV, any browser |

Use **WatchParty** for movie nights at the computer. Turn on **Jellyfin** if you also want to browse the library on a phone or TV. Both read the same files.

---

## 1 · Put the server on Ubuntu (10 minutes)

You need an Ubuntu 22.04/24.04 server with a public IP (any VPS: Hetzner, DigitalOcean, Contabo, or your own box with ports forwarded). 2 vCPU / 4 GB RAM is enough. Video conversion is faster with more CPU, and disk size sets how many movies you can keep.

**Recommended: use a domain** (for HTTPS). Point a DNS `A` record such as `watch.yourdomain.com` at the server IP. A free subdomain from DuckDNS works too.

```bash
git clone https://github.com/tamiz1013/watchparty.git
cd watchparty/deploy
sudo ./install.sh watch.yourdomain.com                  # HTTPS (recommended)
# sudo ./install.sh                                     # no domain: plain HTTP on the IP
# sudo ./install.sh watch.yourdomain.com --with-jellyfin   # + Jellyfin at jellyfin.yourdomain.com
```

The installer sets up Docker, a firewall (80, 443, 3478, 49160-49250/udp), random secrets, HTTPS and the voice relay. At the end it prints:

```
Server address : https://watch.yourdomain.com
Invite code    : 3f9a1c0b7e
```

For Jellyfin, also add a DNS record `jellyfin.yourdomain.com` pointing at the same IP.

**Day-to-day commands** (run in `deploy/`):

```bash
docker compose logs -f app        # live logs
docker compose restart app        # restart
git pull && sudo ./install.sh watch.yourdomain.com   # update (keeps data and secrets)
```

**Huge files:** instead of uploading through the app, copy them straight to the server. They are imported automatically:

```bash
scp "The Movie (2023).mkv" you@server:/srv/watchparty/inbox/
```

Data lives in `/srv/watchparty` (`data/` = database, `media/library/` = converted videos). Back up that folder.

## 2 · Build the Mac app (DMG)

On a Mac with Node 20+:

```bash
cd desktop
npm install
npm run dist:mac          # → dist/WatchParty-1.0.0-arm64.dmg and -x64.dmg
```

The app is built on **castLabs Electron**, a Chromium build with the Widevine DRM module that Netflix requires.

### One-time: make Netflix work (free Widevine signing)

Netflix only plays in apps whose DRM module is **VMP-signed**. castLabs does that for free:

```bash
python3 -m pip install --upgrade castlabs-evs
python3 -m castlabs_evs.account signup     # create a free account (email + password)
npm run dist:mac                           # the build now signs automatically
```

The build log shows `Widevine VMP signature applied (Netflix ready)`. Without this step, everything except Netflix still works.

> A Windows installer comes from `npm run dist:win`, best run on a Windows PC.

## 3 · Install for you and your friends

**Send friends one link: https://tamiz1013.github.io/watchparty/**. It picks the right Mac version and shows install steps. Permanent direct links that always point to the newest build:
- Apple Silicon: https://github.com/tamiz1013/watchparty/releases/latest/download/WatchParty-mac-arm64.dmg
- Intel: https://github.com/tamiz1013/watchparty/releases/latest/download/WatchParty-mac-x64.dmg

1. Use the `.dmg` that matches the Mac: **arm64** for Apple Silicon (M1–M4), **x64** for older Intel Macs.
2. Open the DMG and drag **WatchParty** into **Applications**.
3. **First launch:** the app is not signed with a paid Apple Developer ID, so macOS blocks a double-click. **Right-click → Open → Open.** If macOS says the app is "damaged", run this once:
   ```bash
   xattr -cr /Applications/WatchParty.app
   ```
4. Enter the **server address**, choose **Create account** and use the **invite code**. The first account becomes the admin.

As admin: **Settings → Invite friends → Invite message** copies a ready-to-send text with the address and code.

## Shipping updates to friends

```bash
git add -A && git commit -m "What changed"
npm run release                                   # 1.0.0 → 1.0.1
npm run release -- minor "Theater mode, faster sync"   # with release notes
```

This builds both Mac versions, publishes a GitHub Release, and that's it. Every friend's app checks GitHub every few hours (and at launch, or via **WatchParty → Check for Updates…**). They see an **"Update & restart"** card: one click downloads the new version, verifies its SHA-256 checksum, replaces the app and reopens it. The download page and the links above automatically serve the new version too.

> The updater is built in (`desktop/src/main/updater.js`) and works **without** a paid Apple Developer ID, which macOS's standard auto-updater requires. In-place updates need the app to be in /Applications. When run from the DMG, the card offers the download instead.

## 4 · Watching together

- **Rooms:** create a room in the lobby. Everyone who joins sees and hears the same thing.
- **Watch → Netflix / YouTube / YouTube Music:** opens for everyone. **Each person signs in with their own account once.** Logins are stored only on their own Mac.
- **Whoever opens a title shares it.** Open a Netflix episode or a YouTube video and everyone's app follows within ~2 seconds, paused, so you can press play together.
- **Play, pause and seek** with the site's own controls (Netflix, YouTube) or ours (Library). It applies to everyone, and a pill shows who did it.
- **Our Library:** upload any file (MKV, AVI, MOV, MP4…). The server converts it for smooth streaming and shows progress. Uploads survive Wi-Fi drops and resume. You can add `.srt` subtitles too.
- **Already have a folder of movies on the server?** Point `SHARED_PATH` at it: everything in it appears in the library, streams without being copied or converted, and uploads land there (see [the guide](docs/GUIDE.md)).
- **Folders:** organise the library by series, season or genre. Drag a video onto a folder, or use **⋯ → Move to folder…**. Deleting a folder never deletes videos.
- **On the server's Wi-Fi?** Uploads go straight to its local address at full speed (`⚡ Local network`).
- **No app? Use the browser.** The server is also a website: open its address and sign in. **Invite → Copy guest link** lets anyone join a room with just a name. Netflix stays desktop-only.
- **Voice:** click **Join voice**. ⌘D mutes. **Wear headphones**, otherwise your mic picks up the movie and friends hear an echo.
- **Chat & reactions** in the sidebar. In theater mode (⛶) messages and reactions float over the video.
- **People tab:** shows who is in sync, behind, buffering or watching an ad.
- Keyboard (Library videos): `Space` play/pause, `←/→` ±5s, `J/L` ±10s, `M` mute, `C` subtitles, `F` theater, `Enter` jump to chat.

### How the sync works
The server keeps one clock per room (`position`, `paused`, `updatedAt`). Each app measures its offset to the server clock, like NTP, and steers its player toward the room position every second. Library videos are corrected invisibly by speeding up or slowing down by up to 8%. Netflix and YouTube are corrected with a seek when they drift more than ~1.7 s. Late joiners and slow connections catch up on their own.

## About Netflix (please read)

- Netflix video is DRM-protected, so it **cannot be streamed from one person to others**. Screen sharing shows a black screen. WatchParty works like Teleparty: **every person plays Netflix on their own account**, and the app keeps everyone at the same second.
- So every friend needs access to a Netflix account. Follow Netflix's terms of use for whose account is used where.
- Quality inside desktop apps is set by Netflix: usually 720p, sometimes 1080p. It cannot be raised from the app.
- If Netflix shows an error code such as `M7701-1003`, the build was not VMP-signed. Do the castLabs step above.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Cannot reach the server" | Check the address (`https://…`) and that `docker compose ps` shows everything *running*. |
| Voice connects but nobody hears anything | Ports 3478 tcp/udp and 49160-49250/udp must be open in your **cloud provider's firewall** too (not only ufw). |
| Mic doesn't work | System Settings → Privacy & Security → Microphone → enable WatchParty. |
| Upload stuck on "Converting…" | Big 4K files take a while. Check `docker compose logs -f app`. |
| Someone is constantly "behind" | Their connection is slow. Library videos: they can wait a moment to buffer. Streaming sites: press **Sync**. |
| YouTube ads desync someone | Normal: ads are per person. Sync resumes automatically when the ad ends. |

## Project layout

```
server/    Node.js: Express + Socket.IO + SQLite + ffmpeg   (npm test = end-to-end tests)
desktop/   Electron (castLabs, Widevine) app: vanilla JS, no framework
deploy/    docker-compose (app, Caddy, coturn, Jellyfin) + install.sh for Ubuntu
```

Run locally for development (full walkthrough in [docs/GUIDE.md](docs/GUIDE.md)):

```bash
npm run setup        # once
npm run server       # http://localhost:4000 (prints the invite code)
npm run app          # you
npm run app:friend   # a second copy with its own login, to test sync on one Mac
npm run deploy       # deploy/update on the home server (deploy/deploy-home.sh)
```
