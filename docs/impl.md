# WebTmux Implementation Notes

This document summarizes how the repository is organized and how the main runtime path works.

## High-level shape

WebTmux is a single-binary Go application that serves a browser terminal and, when the launched command is `tmux`, adds tmux-aware UI and control messages on top of the original GoTTY-style terminal protocol.

At a high level:

1. `main.go` parses CLI/config, builds backend and server options, and starts the HTTP server.
2. `server/` serves the HTML/assets, upgrades WebSocket connections, authenticates clients, and wires together the PTY backend and the WebTTY protocol bridge.
3. `backend/localcommand/` launches the target command inside a PTY and exposes it as a `server.Slave`.
4. `webtty/` bridges browser messages and PTY I/O over the WebSocket protocol.
5. `pkg/tmux/` shells out to `tmux` to inspect layout and perform pane/window/session actions.
6. `resources/` and `bindata/` hold the frontend assets that are actually served by the binary.

## Repository layout

### Runtime backend

- `main.go`
  CLI entrypoint. It loads defaults, applies config and flags, sets up authentication defaults, creates the backend factory, and starts `server.Server`.

- `server/`
  HTTP/WebSocket serving layer.
  Important files:
  - `server.go`: server construction, static/template loading, tmux session detection, listener startup, graceful shutdown.
  - `handlers.go`: WebSocket auth/init flow, backend creation per connection, `webtty.WebTTY` setup, tmux layout polling.
  - `options.go`: server-facing configuration model.
  - `middleware.go`: logging, auth, and response wrapping.

- `backend/localcommand/`
  PTY backend implementation that starts the configured command with `github.com/creack/pty`.
  `factory.go` adapts it to the `server.Factory` interface, and `local_command.go` handles process lifecycle, resize, and env/header forwarding.

- `webtty/`
  Transport/protocol layer between browser and PTY.
  Important files:
  - `webtty.go`: main read/write loops between master (browser) and slave (PTY).
  - `tmux.go`: tmux-specific message handling.
  - `message_types.go`: protocol byte constants.
  - `master.go` / `slave.go`: interfaces used by the bridge.

- `pkg/tmux/`
  Tmux integration layer.
  - `controller.go`: shells out to `tmux` commands such as `list-panes`, `select-pane`, `split-window`, `copy-mode`, etc.
  - `types.go`: JSON-serializable layout model sent to the browser.

### Frontend and assets

- `resources/`
  Source assets for the browser UI that are currently served by the app.
  - `index.html`: main page template.
  - `js/webtmux.js`: main frontend controller for xterm, WebSocket, tmux layout updates, and mobile/copy-mode behavior.
  - `js/components/`: sidebar and mobile controls custom elements.

- `bindata/`
  Embedded asset filesystem used by the server.
  - `bindata.go`: production `embed.FS`.
  - `bindata_dev.go`: development filesystem backed by `os.DirFS("bindata")`.
  - `static/`: the concrete files served at runtime.

- `js/`
  A separate TypeScript/Webpack frontend stack inherited from the older GoTTY-style client.
  It builds to `bindata/static/js/gotty.js`, but the current HTML template serves `./js/webtmux.js` from `resources/`/`bindata/static/js/`.
  In practice, this means `js/` exists in the repository but is not the primary path for the tmux-specific UI described in `resources/js/webtmux.js`.

### Support packages

- `pkg/homedir/`: `~` expansion.
- `pkg/randomstring/`: random path generation.
- `utils/`: config/default/flag reflection helpers.
- `builds/`: prebuilt release artifacts checked into the repository.

## Startup flow

The main startup path is:

1. `main.go` creates `server.Options` and `localcommand.Options`.
2. `utils.ApplyDefaultValues` fills struct-tag defaults.
3. `utils.GenerateFlags` reflects those options into CLI flags.
4. Config from `--config` is applied if present.
5. Flags override config.
6. Authentication is finalized:
   - `--no-auth` disables auth.
   - `--credential` enables basic auth with the provided value.
   - otherwise a random `admin:<password>` credential is generated and printed.
7. `localcommand.NewFactory(...)` captures the command and argv the user wants to run.
8. `server.New(...)` loads templates/assets from `bindata.Fs`, configures the WebSocket upgrader, and detects whether the launched command is a tmux invocation.
9. `Server.Run(...)` optionally starts the tmux controller, registers HTTP handlers, and begins serving.

## Request and connection flow

### HTTP side

`server.setupHandlers` mounts:

- `/` or the configured base path: rendered `index.html`
- `js/`, `css/`, `favicon.ico`, `icon.svg`, `icon_192.png`: static assets from `bindata/static`
- `manifest.json`: rendered manifest template
- `auth_token.js`: exposes the server-side auth token to the page bootstrap code
- `config.js`: exposes small runtime config values
- `ws`: WebSocket endpoint

If enabled, the site handler is wrapped with:

- HTTP Basic Auth
- gzip compression
- logging and response middleware

### WebSocket side

The browser first sends a JSON init message containing:

- `AuthToken`
- `Arguments`

`server.processWSConn` validates the token, parses optional query arguments, creates a new backend slave through the factory, computes the window title, and constructs `webtty.WebTTY`.

If tmux integration is active, the server also attaches a `pkg/tmux.Controller` and starts a polling goroutine that refreshes layout every 500ms and pushes updates when the JSON layout changes.

## PTY and protocol bridge

`webtty.WebTTY` is the central bridge:

- one goroutine reads from the PTY slave and forwards output to the browser
- one goroutine reads from the browser and applies input/control actions to the PTY or tmux controller

The base protocol still follows the GoTTY model:

- browser input is prefixed with message type bytes such as input, resize, ping, and encoding changes
- PTY output is base64-encoded before sending to the browser
- initialization messages set window title, buffer size, reconnect policy, and preferences

On top of that, WebTmux adds tmux-specific message types handled in `webtty/tmux.go`, including:

- select pane
- select window
- split pane
- close pane
- enter/exit copy mode
- scroll up/down in copy mode
- create window
- switch session

The tmux layout itself is serialized from `pkg/tmux.Layout` and sent as JSON to the browser.

## Tmux integration model

Tmux support is opportunistic rather than foundational:

- `server.detectTmuxSession()` checks whether the launched command looks like `tmux`.
- It extracts the session name from `-s` or `-t`, with `"0"` as a fallback.
- `pkg/tmux.Controller` then uses `exec.Command("tmux", ...)` for every operation.

The controller is stateful only in a light caching sense:

- `RefreshLayout()` rebuilds a full layout snapshot by calling `display-message`, `list-sessions`, `list-windows`, and `list-panes`.
- Mutating actions such as `SelectPane`, `SplitPane`, or `NewWindow` execute tmux commands and then refresh the cached layout.

There is no long-lived tmux control-mode socket here. The implementation is polling-based and command-driven.

## Frontend structure

The currently served frontend is the asset set under `resources/`.

`resources/index.html` is a thin shell that:

- loads xterm styles from CDN
- loads `auth_token.js` and `config.js`
- imports `./js/webtmux.js`
- mounts terminal and sidebar/mobile UI containers

`resources/js/webtmux.js` is the main browser controller. It is responsible for:

- creating the xterm terminal
- opening the WebSocket
- sending auth/init and resize/input messages
- handling tmux layout and mode updates
- translating wheel/touch gestures into tmux copy-mode scrolling
- exposing pane/window/session actions for the sidebar and mobile controls

`resources/js/components/` contains the custom UI elements for:

- pane/sidebar visualization
- mobile touch controls

## Asset pipeline

The asset story is slightly mixed and worth calling out explicitly.

### What the server serves

The Go server reads assets from `bindata.Fs`, specifically from `bindata/static/`.

### Where those files come from

- In production builds, `bindata/bindata.go` embeds `bindata/static/*`.
- In `dev` builds, `bindata/bindata_dev.go` serves directly from the `bindata/` directory on disk.

### How assets are refreshed

The `Makefile` does not currently build the TypeScript app in `js/` as part of `make build`.
Instead, it mainly copies files from `resources/js/` into `bindata/static/js/` through `sync-assets` / `assets`.

That means the effective served frontend path is:

`resources/...` -> copied into `bindata/static/...` -> embedded/served by `server/`

The `js/` TypeScript bundle is present and can still emit files into `bindata/static/js/`, but it is not the primary pipeline used by the current `Makefile` and `index.html`.

## Interfaces and boundaries

The main abstraction boundaries are:

- `server.Factory`
  Creates one backend slave per WebSocket connection.

- `server.Slave` / `webtty.Slave`
  A PTY-like object that supports `Read`, `Write`, `ResizeTerminal`, `Close`, and title variables.

- `webtty.Master`
  The browser-side transport abstraction, implemented through a WebSocket wrapper.

- `webtty.TmuxController`
  Small interface that lets `webtty` stay decoupled from the concrete tmux implementation.

This keeps the server layer focused on HTTP/session setup and leaves protocol translation inside `webtty`.

## Operational notes

- Authentication is secure-by-default at the application level because random credentials are generated unless disabled.
- WebSocket origin checks are permissive by default unless `WSOrigin` is configured.
- PTY input is disabled unless `PermitWrite` is enabled.
- Tmux layout updates are generated by polling every 500ms, not by event subscription.
- The implementation assumes Unix PTY support and intentionally does not target Windows.

## Practical reading order

If you want to understand the code quickly, read in this order:

1. `main.go`
2. `server/server.go`
3. `server/handlers.go`
4. `backend/localcommand/factory.go`
5. `backend/localcommand/local_command.go`
6. `webtty/webtty.go`
7. `webtty/tmux.go`
8. `pkg/tmux/controller.go`
9. `resources/index.html`
10. `resources/js/webtmux.js`

That path matches the actual runtime from process startup to browser interaction.
