# Project instructions

## Project structure

- This is a static browser UPC/barcode lookup app with no package manager, backend, build system, or configured automated test suite.
- Keep the three-file app structure:
  - `index.html`: page structure, four tabs, forms, dialogs, embedded catalog JSON, and external script/style references.
  - `styles.css`: light visual system, responsive layout, and accessible component states.
  - `app.js`: local search, API lookups, barcode/image rendering, local storage, sync, history, and import/export.
- The large catalog is embedded in `<script id="upc-data" type="application/json">` in `index.html`. Do not reformat or modify it unless catalog updates are explicitly requested.
- Use vanilla JavaScript and existing CSS patterns. Do not introduce a package or build step for small UI changes.
- Preserve the bright light theme, CSS variables, and existing mixed Hindi/English copy where relevant.

## Product data and storage

- Catalog rows are `[itemCode, upc, name, uom, mrp]`. Keep item codes and barcodes as strings for matching and storage.
- Preserve local product storage key `upc_finder_custom_items_v1` and sync URL key `upc_finder_sync_url`.
- Lookup history and API response cache use `upc_finder_lookup_history_v1` and `upc_finder_api_cache_v1`; retain their bounded history/cache sizes and cache expiry.
- User-uploaded photos for catalog products use `upc_finder_product_images_v1`; validate image values and report storage failures.
- Keep the `byCode` variant index and `byUpc` lookup index in sync when products are added, edited, deleted, imported, or shared data is refreshed.
- Distinguish built-in, local, shared, and external products via their source/custom/shared fields. Built-in catalog products are read-only in the database view.
- Validate imported and user-entered records; deduplicate imports by barcode. Preserve variants that share an item code but differ in UPC, size, or price.
- If storage writes fail, tell the user. Do not silently discard changes.

## Search, APIs, and rendering

- The four tabs are Search & Lookup, Product Database, History, and Import / Export. Keep tab labels, panel IDs, keyboard/ARIA state, and event wiring synchronized.
- Search local built-in and saved products first. Keep local suggestions responsive while typing; call product-search APIs only on explicit Search/Enter when no local result exists and live fallback is enabled. A local barcode with no image or a failed image may use the APIs for photo enrichment after explicit Search/Enter.
- Respect API rate limits: do not add network requests to the input event, cache lookup results, and keep requests bounded/time-limited.
- Open Food Facts and the Open Beauty/Pet Food/Products Facts catalogs are fallbacks; UPCitemdb trial lookup is a barcode-only backup. APIs may be unavailable, incomplete, or rate-limited; preserve local functionality and report degraded results clearly.
- Treat all API/imported product text as untrusted. Use `escapeHtml()` for dynamic HTML; allow only HTTP(S) image URLs or compressed JPEG/PNG/WebP data URLs produced by the upload flow. Show the “No Photo” placeholder when an image is absent or fails.
- Preserve alternate API image URLs and merge image data when deduplicating the same barcode; try the remaining valid URLs if one image fails to load.
- Use JsBarcode for UPC-A/EAN-13 when the check digit is valid; otherwise use CODE128. Barcode CDN failure must not block product details. Preserve PNG download.
- Camera scanning uses Quagga and requires HTTPS or localhost. Handle missing library, permission/start failure, detection, and modal shutdown without breaking search.

## Sync and privacy

- Shared sync uses a Google Apps Script URL restricted to `https://script.google.com/`. GET loads shared products; POST sends new local products as JSON text.
- Preserve refresh-on-connect, periodic refresh, focus/visibility refresh, and local fallback if sync fails or is removed.
- Do not log or unnecessarily expose sync URLs, product data, or browser storage contents.

## Change and validation process

- Inspect the relevant section of `index.html`, `styles.css`, and `app.js` before editing. Keep changes focused and update related documentation/instructions when behavior or architecture changes.
- For save/edit/delete changes, verify storage persistence and index/table refresh. For import/export, verify CSV quoting, JSON shape, validation, and deduplication. For API changes, verify local-first behavior, explicit-trigger behavior, caching, timeouts, and offline fallback.
- There is no configured test runner. At minimum run `node --check app.js` and serve the root with `python3 -m http.server 4173`; verify the page returns successfully.
- When browser automation is unavailable, state which interactive flows were not exercised. Do not claim camera or third-party network behavior was tested unless it was.
