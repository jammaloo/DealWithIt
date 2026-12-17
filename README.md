# DealWithIt

Drop (or paste) a photo and it puts pixel sunglasses over the faces.
Runs entirely in the browser with MediaPipe FaceLandmarker.

## Run

Needs a static server (ES modules + WASM won't load from `file://`):

```sh
python3 -m http.server 8811
# or with PHP (needed for the img.php proxy):
php -S localhost:8811
```

Then open http://127.0.0.1:8811/

## How it works

- `scripts/main.js` lazy-loads the MediaPipe vision bundle and the
  FaceLandmarker model on first use, detects faces on a downscaled
  (≤1280px) canvas, and caches the normalized iris/eye centres.
  Window resizes only re-project the cached landmarks — no re-detection.
- Glasses are positioned from the two iris centres (fallback: eyelid
  contour means) mapped onto the sprite's lens centres, rotating about
  that midpoint so placement stays exact at any head tilt.

## Vendored assets

| Asset | Source | Version |
|---|---|---|
| `scripts/vendor/mediapipe/vision_bundle.mjs`, `wasm/vision_wasm_internal.{js,wasm}` | `@mediapipe/tasks-vision` npm package | 1.4.0 |
| `models/face_landmarker.task` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` | float16 v1, sha256 `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` |

Licences for the bundle are alongside it in `scripts/vendor/mediapipe/`
(`LICENSE`, `NOTICE`).

To update: download a newer `@mediapipe/tasks-vision` tarball, drop in
`vision_bundle.mjs` + `wasm/vision_wasm_internal.*`, and replace the
`.task` file, then update the table above.

## Notes

- HTTPS is required in most browsers for WebGL/WASM GPU delegate;
  the app falls back to CPU automatically.
- `img.php` proxies cross-origin image URLs for the *Customize* feature
  (single fetch, 10 MB cap, host validation). It is an open proxy by
  design for this toy app — don't expose it on a public server without
  understanding that, or delete the file and drop the feature.
