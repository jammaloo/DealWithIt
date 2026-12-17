// Deal With It — BlazeFace full-range (FaceDetector) pipeline.
//
// Eye keypoints are detected once per image (normalized [0,1] coords) and
// cached; resizes only re-project them onto the displayed size.
// Inter-eye distance maps to the sprite's lens-centre distance
// (104px of 208), so the sprite width = eyeDist * (208/104) * padding.
const GLASSES_SPRITE_W = 208;
const GLASSES_SPRITE_H = 40;
const LENS_CENTRE_DIST = 104;      // px between lens centres in the sprite (155.5-51.5)
const LENS_MID_X_FRAC = 103.5 / GLASSES_SPRITE_W; // lens midpoint, fraction of sprite width
const GLASSES_PADDING = 1.15;      // displayed lens distance = eye distance * this
const LENS_CENTRE_Y_FRAC = 0.625;  // lens centres at 25/40 of sprite height

const WASM_PATH = 'scripts/vendor/mediapipe/wasm';
const MODEL_PATH = 'models/blaze_face_full_range.tflite'; // full-range: short-range misses faces at group-photo scale (scores 0.1-0.4)
const VISION_BUNDLE = 'scripts/vendor/mediapipe/vision_bundle.js'; // .js, not .mjs: nginx serves .mjs as application/octet-stream, which module loading rejects
const MAX_DETECT_PX = 1280;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// FaceDetector keypoint order (docs: keypoints[0] = right eye,
// keypoints[1] = left eye, from the viewer's perspective).
const RIGHT_EYE_KP = 0;
const LEFT_EYE_KP = 1;

const input = document.getElementById('image');
const overlay = document.getElementById('overlay');
const headline = document.getElementById('dealWithIt');
const dropZone = document.getElementById('dropZone');
const statusEl = document.getElementById('status');

let detector = null;
let detectorPromise = null;
let glassesEls = []; // tracked separately: #overlay's first child is #image itself
let cachedFaces = null;   // [{left:{x,y}, right:{x,y}}] normalized, per current image
let currentSource = null; // identity of the image cachedFaces belongs to
let requestSeq = 0;       // invalidates stale async detection/placement

function setStatus(text, isError = false) {
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
    statusEl.classList.toggle('is-error', isError);
}

// Detection -> [{left:{x,y}, right:{x,y}}] normalized eye centres.
// Keypoints are order-independent on screen: we take the leftmost
// eye as `left` so placement is correct regardless of label order.
function eyesFromDetections(result) {
    const faces = [];
    for (const d of result.detections || []) {
        const kp = d.keypoints || [];
        if (kp.length <= LEFT_EYE_KP) continue;
        const a = kp[RIGHT_EYE_KP], b = kp[LEFT_EYE_KP];
        const left = a.x <= b.x ? a : b;
        const right = a.x <= b.x ? b : a;
        faces.push({ left: { x: left.x, y: left.y }, right: { x: right.x, y: right.y } });
    }
    return faces;
}

// Pure geometry: normalized eye centres + displayed image size -> CSS box
// for one glasses sprite. Rotation is about (anchorX, anchorY) inside the
// sprite, which is the midpoint between the lens centres, so placement is
// exact at any head tilt and `transition` never spins through 360deg.
function glassesBox(left, right, displayW, displayH) {
    const lx = left.x * displayW, ly = left.y * displayH;
    const rx = right.x * displayW, ry = right.y * displayH;
    const dx = rx - lx, dy = ry - ly;
    const eyeDist = Math.hypot(dx, dy);
    const width = eyeDist * (GLASSES_SPRITE_W / LENS_CENTRE_DIST) * GLASSES_PADDING;
    const height = width * (GLASSES_SPRITE_H / GLASSES_SPRITE_W);
    const angleDeg = Math.atan2(dy, dx) * 180 / Math.PI; // (-180, 180]
    const midX = (lx + rx) / 2, midY = (ly + ry) / 2;
    return {
        left: midX - LENS_MID_X_FRAC * width,
        top: midY - LENS_CENTRE_Y_FRAC * height,
        width,
        height,
        angleDeg,
        anchorX: LENS_MID_X_FRAC,
        anchorY: LENS_CENTRE_Y_FRAC,
    };
}

function layoutGlasses(faces, displayW, displayH) {
    // Reconcile sprite count with face count.
    while (glassesEls.length > faces.length) glassesEls.pop().remove();
    faces.forEach((face, i) => {
        const box = glassesBox(face.left, face.right, displayW, displayH);
        const isNew = i >= glassesEls.length;
        let el;
        if (isNew) {
            el = new Image();
            el.src = 'images/glasses.png';
            el.className = 'glasses dropping';
            el.alt = '';
            // Start off the top of the screen at final size/rotation,
            // then let the CSS transition drop it in vertically.
            el.style.width = box.width + 'px';
            el.style.height = box.height + 'px';
            el.style.left = box.left + 'px';
            el.style.top = '-1000px';
            el.style.transformOrigin = (box.anchorX * 100) + '% ' + (box.anchorY * 100) + '%';
            el.style.transform = 'rotate(' + box.angleDeg + 'deg)';
            overlay.appendChild(el);
            glassesEls.push(el);
            // Commit the off-screen position, then transition to the target.
            void el.offsetHeight;
            el.style.top = box.top + 'px';
            const end = () => { el.classList.remove('dropping'); };
            el.addEventListener('transitionend', function onEnd(e) {
                if (e.propertyName === 'top') { el.removeEventListener('transitionend', onEnd); end(); }
            });
            setTimeout(end, 1200); // fallback if no transition runs (reduced motion, hidden tab)
        } else {
            el = glassesEls[i];
            el.style.width = box.width + 'px';
            el.style.height = box.height + 'px';
            el.style.left = box.left + 'px';
            el.style.top = box.top + 'px';
            el.style.transformOrigin = (box.anchorX * 100) + '% ' + (box.anchorY * 100) + '%';
            el.style.transform = 'rotate(' + box.angleDeg + 'deg)';
        }
        // Resizes during the drop update `top` live, and the transition
        // retargets; once landed the class is gone so later resizes snap.
    });
}

function showFaces() {
    if (!cachedFaces || !input.clientWidth) return;
    layoutGlasses(cachedFaces, input.clientWidth, input.clientHeight);
    headline.classList.toggle('show', cachedFaces.length > 0);
}

async function loadDetector() {
    if (detector) return detector;
    if (!detectorPromise) {
        detectorPromise = (async () => {
            const { FilesetResolver, FaceDetector } = await import(new URL(VISION_BUNDLE, document.baseURI).href);
            const vision = await FilesetResolver.forVisionTasks(WASM_PATH);
            const options = (delegate) => ({
                baseOptions: { modelAssetPath: MODEL_PATH, delegate },
                runningMode: 'IMAGE',
                minDetectionConfidence: 0.3, // group/webcam tiles often score 0.3-0.5 on full-range
                minSuppressionThreshold: 0.3,
            });
            // Firefox's WebGL rejects MediaPipe's GPU-delegate readback
            // (readPixels RED/FLOAT vs R32F framebuffer) — the CPU
            // delegate is the known-good path there. Note the tasks
            // still need a WebGL context for image pre/post-processing.
            const isFirefox = /firefox/i.test(navigator.userAgent);
            if (isFirefox) {
                try {
                    return await FaceDetector.createFromOptions(vision, options('CPU'));
                } catch (cpuErr) {
                    console.warn('CPU delegate failed on Firefox, trying GPU', cpuErr);
                }
            }
            try {
                return await FaceDetector.createFromOptions(vision, options('GPU'));
            } catch (gpuErr) {
                console.warn('GPU delegate unavailable, falling back to CPU', gpuErr);
                return await FaceDetector.createFromOptions(vision, options('CPU'));
            }
        })();
    }
    try {
        return await detectorPromise;
    } catch (err) {
        detectorPromise = null; // allow retry
        throw err;
    }
}

// Draw the source into a downscaled canvas (<= MAX_DETECT_PX long edge).
// Accepts File | HTMLImageElement | ImageBitmap via drawImage-compatible sources.
function makeDetectionCanvas(source, srcW, srcH) {
    const scale = Math.min(1, MAX_DETECT_PX / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    // MediaPipe reads the canvas back via WebGL/readPixels on every
    // inference, so hint it to keep a CPU-readable backing store.
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(source, 0, 0, w, h);
    return canvas;
}

async function detectOnSource(source, srcW, srcH) {
    const myRequest = ++requestSeq;
    setStatus('Looking for faces…');
    try {
        const det = await loadDetector();
        if (myRequest !== requestSeq) return;
        const canvas = makeDetectionCanvas(source, srcW, srcH);
        const result = det.detect(canvas);
        if (myRequest !== requestSeq) return;
        cachedFaces = eyesFromDetections(result);
        showFaces();
        if (cachedFaces.length === 0) {
            setStatus('No face found in this image. Try a clearer, front-facing photo.');
        } else {
            setStatus('');
        }
    } catch (err) {
        console.error(err);
        if (myRequest !== requestSeq) return;
        cachedFaces = [];
        showFaces();
        setStatus('Face detection failed to start (WebGL/WASM unavailable?). ' +
            'Try a modern browser with hardware acceleration enabled.', true);
    }
}

async function showFile(file) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
        setStatus('That is not an image file.', true);
        return;
    }
    if (file.size > MAX_FILE_BYTES) {
        setStatus('Image is too large (max 25 MB).', true);
        return;
    }
    const seq = ++requestSeq;
    cachedFaces = null;
    currentSource = null;
    headline.classList.remove('show');
    clearGlasses();
    setStatus('Loading image…');

    let bitmap = null;
    try {
        // from-image applies EXIF orientation so detection matches display.
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
        bitmap = null; // fall through to the <img> path below
    }
    if (seq !== requestSeq) { bitmap?.close(); return; }

    if (bitmap) {
        // Display from the same bitmap via a canvas <img> replacement:
        // set the visible <img> to an object URL, detect on the bitmap.
        const url = URL.createObjectURL(file);
        revokeUrlOnLoad(url);
        input.src = url;
        currentSource = file;
        await input.decode().catch(() => {});
        if (seq !== requestSeq) { bitmap.close(); return; }
        await detectOnSource(bitmap, bitmap.width, bitmap.height);
        bitmap.close();
    } else {
        const url = URL.createObjectURL(file);
        revokeUrlOnLoad(url);
        input.src = url;
        currentSource = file;
        await input.decode().catch(() => {});
        if (seq !== requestSeq) return;
        if (!input.naturalWidth) {
            setStatus('Could not load that image.', true);
            return;
        }
        await detectOnSource(input, input.naturalWidth, input.naturalHeight);
    }
}

// Keep exactly one blob URL alive for the visible image.
let liveObjectUrl = null;
function revokeUrlOnLoad(url) {
    const prev = liveObjectUrl;
    liveObjectUrl = url;
    if (prev && prev !== url) {
        input.addEventListener('load', () => URL.revokeObjectURL(prev), { once: true });
    }
}

function clearGlasses() {
    for (const el of glassesEls) el.remove();
    glassesEls = [];
}

async function showUrl(url) {
    const seq = ++requestSeq;
    cachedFaces = null;
    currentSource = null;
    headline.classList.remove('show');
    clearGlasses();
    setStatus('Loading image…');
    input.src = url;
    currentSource = url;
    try {
        await input.decode();
    } catch {
        if (seq === requestSeq) setStatus('Could not load that image (wrong URL, blocked, or not an image).', true);
        return;
    }
    if (seq !== requestSeq) return;
    await detectOnSource(input, input.naturalWidth, input.naturalHeight);
}

// --- Drop / paste -----------------------------------------------------------
let dragDepth = 0;
function setDropVisible(visible) {
    dropZone.style.display = visible ? 'flex' : '';
}

document.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; setDropVisible(true); }
});
document.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) { dragDepth = 0; setDropVisible(false); }
});
document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    setDropVisible(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) showFile(file);
});
window.addEventListener('dragend', () => { dragDepth = 0; setDropVisible(false); });

document.addEventListener('paste', (e) => {
    const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (file) showFile(file);
});

// --- URL customize -----------------------------------------------------------
document.getElementById('customize').addEventListener('click', (e) => {
    e.preventDefault();
    const isRemote = input.src.startsWith('http') && !input.src.includes(location.host);
    const url = prompt('Please enter the URL of the image', isRemote ? input.src : '');
    if (!url) return;
    let parsed;
    try { parsed = new URL(url, location.href); } catch { alert('Invalid URL provided'); return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { alert('Invalid URL provided'); return; }
    const target = parsed.href;
    // Same-origin files need no proxy. Cross-origin URLs go through img.php
    // so canvas/WASM reads are not blocked by CORS (see README).
    const src = parsed.origin === location.origin ? target : 'img.php?url=' + encodeURIComponent(target);
    const hash = encodeURIComponent(target);
    if (window.location.hash === '#' + hash) {
        showUrl(src); // unchanged hash: no hashchange event will fire
    } else {
        window.location.hash = hash; // hashchange -> initFromHash -> showUrl
    }
});

function initFromHash() {
    const raw = window.location.hash.substring(1);
    if (!raw) return showUrl('images/example.jpg');
    let target;
    try { target = decodeURIComponent(raw); } catch { target = raw; }
    let parsed;
    try { parsed = new URL(target, location.href); } catch { return showUrl('images/example.jpg'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return showUrl('images/example.jpg');
    const src = parsed.origin === location.origin ? parsed.href : 'img.php?url=' + encodeURIComponent(parsed.href);
    showUrl(src);
}

// --- Resize: re-project cached landmarks only, never re-detect ---------------
let resizeTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(showFaces, 100);
});

window.addEventListener('hashchange', initFromHash);

input.addEventListener('load', () => {
    // Display size may have changed after decode; cached faces re-project.
    if (cachedFaces) showFaces();
});

initFromHash();

// Preload the sprite so first placement does not pop in unstyled.
new Image().src = 'images/glasses.png';
