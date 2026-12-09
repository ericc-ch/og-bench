# Chromium

Reference engine: renders the card HTML in Playwright Chromium and serves the
engine contract from the root `README.md`.

## Run

```sh
cd engines/chromium
bun install
bunx playwright install chromium   # once, only needed when no system Chromium exists
node --experimental-strip-types server.ts
```

Listens on `http://127.0.0.1:8800`. One browser starts with the process; each
render gets a new page in a 1200x630, deviceScaleFactor 1 context, and the page
is closed before the request is answered. The Geist `@font-face` rules for 400
and 700 are injected per page as data URLs, so the cards stay untouched.

## Browser selection

Set `CHROMIUM_EXECUTABLE_PATH` to the Chromium binary to drive. The server
refuses to start without it. Playwright's downloaded browser needs host
libraries that NixOS does not provide (`libglib-2.0.so.0` and others), so the
reference uses a system Chromium:

```sh
CHROMIUM_EXECUTABLE_PATH=$(nix build --no-link --print-out-paths nixpkgs#chromium)/bin/chromium \
  node --experimental-strip-types server.ts
```

`GET /info` reports the Playwright version, not the engine build, so the
reference run records which driver produced the images.
