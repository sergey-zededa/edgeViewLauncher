// Window / viewport sizing helpers for the standalone VNC window (vnc.html).

/**
 * Remote framebuffer size. noVNC 1.7 has no public accessor, so read the
 * Display object's `width`/`height` getters (`_fbWidth`/`_fbHeight` behind
 * them), then the RFB's own `_fbWidth`/`_fbHeight`, then the canvas element.
 * Returns `{ width, height }` or null when unknown.
 */
export function getFramebufferSize(rfb, root) {
    const d = rfb && rfb._display;
    let width = (d && (d.width || d._fbWidth)) || (rfb && rfb._fbWidth);
    let height = (d && (d.height || d._fbHeight)) || (rfb && rfb._fbHeight);
    if (!width || !height) {
        const canvas = root && root.querySelector && root.querySelector('canvas');
        if (canvas && canvas.width && canvas.height) {
            width = canvas.width;
            height = canvas.height;
        }
    }
    return width && height ? { width, height } : null;
}

/**
 * Window (inner) size for a remote framebuffer, clamped to the screen.
 *
 * `chromeHeight` is the space the header and toolbar take around the canvas.
 * A framebuffer that doesn't fit is shrunk keeping its aspect ratio (the
 * viewer scales it down to match). `minWidth` keeps the toolbar from
 * wrapping, but never beats the screen limit.
 */
export function computeWindowSize({
    fbWidth, fbHeight,
    chromeWidth = 0, chromeHeight = 0,
    minWidth = 0,
    maxWidth = Infinity, maxHeight = Infinity,
}) {
    const availW = Math.max(1, maxWidth - chromeWidth);
    const availH = Math.max(1, maxHeight - chromeHeight);
    const scale = Math.min(1, availW / fbWidth, availH / fbHeight);
    const contentW = Math.round(fbWidth * scale);
    const contentH = Math.round(fbHeight * scale);
    const width = Math.min(maxWidth, Math.max(contentW + chromeWidth, minWidth));
    const height = Math.min(maxHeight, contentH + chromeHeight);
    return {
        width: Math.round(width),
        height: Math.round(height),
        clamped: scale < 1,
    };
}

/**
 * Whether the framebuffer has to be scaled down to fit the viewer area.
 * Scaling is only ever used to shrink: a framebuffer that fits is shown 1:1
 * (no blurry upscaling). Unknown sizes keep scaling on, so nothing is ever
 * cut off.
 */
export function needsScaling({ fbWidth, fbHeight, viewWidth, viewHeight }) {
    if (!fbWidth || !fbHeight || !viewWidth || !viewHeight) return true;
    return fbWidth > viewWidth || fbHeight > viewHeight;
}

/**
 * Largest inner window size the screen allows, in CSS pixels (Infinity when
 * unknown). Subtracts the window decorations (title bar, borders) measured
 * as outer minus inner size; implausible readings count as none.
 */
export function getScreenLimits(win = typeof window !== 'undefined' ? window : undefined) {
    const s = win && win.screen;
    const deco = (outer, inner) => {
        const d = (outer || 0) - (inner || 0);
        return d > 0 && d < 200 ? d : 0;
    };
    const maxWidth = (s && s.availWidth) || Infinity;
    const maxHeight = (s && s.availHeight) || Infinity;
    return {
        maxWidth: maxWidth - deco(win && win.outerWidth, win && win.innerWidth),
        maxHeight: maxHeight - deco(win && win.outerHeight, win && win.innerHeight),
    };
}
