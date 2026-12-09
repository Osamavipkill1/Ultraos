<p align="center">
  <img src="Ultraos.png" alt="Alt text" width="200" />
</p>

# Ultraos
An ultra lightweight proxy used for bypassing internet censorship or accessing websites in a controlled sandbox using the power of service-workers. A maintained version of ultraviolet that supports Android phones with alot of fearutes

## Features
- seriously fast and lightweight compared to other proxies
- supports downloading sites and launching them offline later with zero internet access: use the param `&s=true` at the end of the url of the website that needs to be saved (e.g. `http://{ip}:8080/p=https://site.com&s=true`) **saved_sites must be set to `true` in `config.json`**, the app starts capturing and saving all the traffic so when offline the app replays this saved traffic
- full web apps support. if it works in a normal browser, it will work here
- i forgot lol

## Installation

[Releases](https://github.com/Osamavipkill1/Ultraos/releases)

### automated setup script:

```bash
curl -fsSL https://raw.githubusercontent.com/Osamavipkill1/Ultraos/refs/heads/main/install.sh | bash
```
you can choose which version to install and what directory to install in with

```
curl -fsSL https://raw.githubusercontent.com/Osamavipkill1/Ultraos/refs/heads/main/install.sh | ULTRAOS_VERSION=v1.2.2 ULTRAOS_DIR=MyScripts bash
```

### manual setup

**npm is required**

download:
```
git clone https://github.com/Osamavipkill1/Ultraos.git && cd Ultraos
```

install:
```
npm install
```

run:
```
npm start
```

configs can be found in `config.json` 

Service workers only run on HTTPS or on `localhost`. On a plain `http://` address, Chrome needs the address added at `chrome://flags/#unsafely-treat-insecure-origin-as-secure` (the home page explains this). When publishing online, put the app behind a reverse proxy that serves HTTPS and passes WebSocket upgrades on `/wisp/`.

## Settings

Everything is in `config.json` at the app folder. Restart the server after changing it. Set the `CONFIG` environment variable to use a different file.

| Setting | Default | What it does |
| --- | --- | --- |
| `port` | `80` | Port to listen on |
| `adBlocker` | `true` | Fails ad and tracking requests straight away so game sites carry on without ads |
| `savedSites` | `true` | Turns the saved-sites feature (`&s=true`, offline copies) on or off |
| `savedSitesDir` | `data/saved` | Where saved sites are stored |
| `rerouteLeaks` | `true` | Sends requests that skipped the proxy through it |
| `crossOriginIsolation` | `true` | Adds COOP/COEP headers, only needed by games using SharedArrayBuffer threads |
| `trustProxy` | `false` | Reads the client address from `X-Forwarded-For` (turn on behind a reverse proxy) |
| `compression` | `true` | Gzip for the app's own files |
| `disableCache` | `true` | Sends `no-store` on every response from this server. Set to `false` when publishing so files revalidate instead of downloading again |
| `debug.enabled` | `true` | Turns on `/debug.html`, request and page reporting, and the log file |
| `debug.logFile` | `logs.txt` | Where problems are written (rotates to `logs.txt.old`) |
| `debug.maxLogFileMB` | `5` | Size at which the log file rotates |
| `debug.logEverything` | `false` | Log every request and page event, not only problems |
| `debug.maxRequests` | `2000` | Requests kept in memory for the debug page |
| `debug.maxEvents` | `1000` | Page events kept in memory for the debug page |
| `debug.reportFilter` | `crazygames` | Host text used by the "Requests matching" section of the debug report |
| `debug.peekHosts` | `["crazygames.com"]` | Hosts whose responses get a content type and first-bytes snapshot in the report |
| `debug.probeTerms` | see file | Terms searched for in those hosts' scripts |

## Debug page

`/debug.html` shows requests and page errors from every device using the proxy, and the same problems go to the log file. It is open to anyone who can reach the server, and the log records the addresses visited, so set `debug.enabled` to `false` on a public server.

## License

Licensed under the GNU Affero General Public License v3.0. See `LICENSE`. Third-party notices are on the credits page (`/credits.html`).
