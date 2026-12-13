# Icons and page metadata

Status: live

The hub's pages carry the docketship name, description and logo in browser tabs, home screens and link previews.

## Routes

`GET` and `HEAD`, no session, `Cache-Control: public, max-age=86400`:

| Path | File |
|---|---|
| `/favicon.svg` | The mark on a rounded dark tile, lifted 4.75 grid units above box centre, 20-unit corners. |
| `/favicon.ico` | The same tile at 16, 32 and 48 pixels. |
| `/apple-touch-icon.png` | 180x180, full square. |
| `/icon-192.png`, `/icon-512.png` | The tile, `purpose: any`. |
| `/icon-maskable-512.png` | Full square, mark inside the 80% safe circle and 1.5 units left of box centre. |
| `/og.png` | 1200x630 link preview: the header lockup over the tagline. |
| `/site.webmanifest` | Name, description, colors, icons; `display: standalone`. |

## Head tags

`src/page/brand-head.ts` writes the head block for the app shell, sign-in, `/account`, `/docs` and `/api/docs`.
Link-preview readers need an absolute image URL, so `og:image` appears only when `hub.origin` is set.

## Source

`scripts/gen-brand-assets.ts` draws every image from `MARK_PATH` (`src/page/v2/logo-mark-path.ts`) and writes
`src/page/brand-assets.ts` and `docs/images/social-preview.png` (1280x640, uploaded by hand in the GitHub
repository's Social preview setting).

## Not covered

The wall frame page (`src/frame/page/`) is a kiosk with no tab or home-screen icon.
