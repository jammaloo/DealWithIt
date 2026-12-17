# DealWithIt

Drop (or paste) a photo and it puts pixel sunglasses over the faces.
Runs entirely in the browser with MediaPipe FaceDetector (BlazeFace full-range).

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
  BlazeFace model on first use, detects faces on a downscaled
  (≤1280px) canvas, and caches the normalized eye keypoints.
  Window resizes only re-project the cached keypoints — no re-detection.
- Glasses are positioned from the two eye keypoints mapped onto the
  sprite's lens centres, rotating about that midpoint so placement
  stays exact at any head tilt.
- Firefox uses the CPU delegate (its WebGL rejects MediaPipe's
  GPU-delegate readback); other browsers try GPU first, then CPU.

## Vendored assets

| Asset | Source | Version |
|---|---|---|
| `scripts/vendor/mediapipe/vision_bundle.js`, `wasm/vision_wasm_internal.{js,wasm}` | `@mediapipe/tasks-vision` npm package | 1.4.0 |
| `models/blaze_face_full_range.tflite` | `https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite` | float16 v1, sha256 `3698b18f063835bc609069ef052228fbe86d9c9a6dc8dcb7c7c2d69aed2b181b` |

Licences for the bundle are alongside it in `scripts/vendor/mediapipe/`
(`LICENSE`, `NOTICE`).

To update: download a newer `@mediapipe/tasks-vision` tarball, drop in
`vision_bundle.js` + `wasm/vision_wasm_internal.*`, and replace the
`.tflite` file, then update the table above.

## Notes

- HTTPS is required in most browsers for WebGL/WASM GPU delegate;
  the app falls back to CPU automatically.
- `img.php` proxies cross-origin image URLs for the *Customize* feature
  (single fetch, 10 MB cap, host validation). It is an open proxy by
  design for this toy app — don't expose it on a public server without
  understanding that, or delete the file and drop the feature.

## Deployment note (nginx)

The bundle ships as `vision_bundle.js` (not `.mjs`) because nginx's
default `mime.types` has no `.mjs` entry and serves it as
`application/octet-stream`, which browsers refuse for module scripts
(Firefox: *"blocked because of a disallowed MIME type"*). Prefer the
proper fix server-side — see `nginx-mime-fix.conf` — and the `.js` name
keeps the app working either way.
