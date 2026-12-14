import { describe, it, expect } from 'vitest';
import { computeWindowSize, getFramebufferSize, needsScaling, getScreenLimits } from './viewport';

describe('computeWindowSize', () => {
    const base = { chromeHeight: 90, minWidth: 680, maxWidth: 1920, maxHeight: 1055 };

    it('sizes to the framebuffer plus chrome when it fits', () => {
        expect(computeWindowSize({ ...base, fbWidth: 1024, fbHeight: 768 }))
            .toEqual({ width: 1024, height: 858, clamped: false });
    });

    it('enforces the minimum width', () => {
        expect(computeWindowSize({ ...base, fbWidth: 400, fbHeight: 300 }).width).toBe(680);
    });

    it('shrinks an oversized framebuffer to the screen, keeping its aspect ratio', () => {
        const r = computeWindowSize({ ...base, fbWidth: 3840, fbHeight: 2160 });
        expect(r.clamped).toBe(true);
        expect(r.height).toBe(1055);
        expect(r.width).toBeLessThanOrEqual(1920);
        expect(r.width / (r.height - 90)).toBeCloseTo(16 / 9, 1);
    });

    it('clamps on height alone for a tall framebuffer', () => {
        const r = computeWindowSize({ ...base, maxHeight: 800, fbWidth: 1280, fbHeight: 1024 });
        expect(r.height).toBe(800);
        expect(r.width).toBe(Math.round(1280 * (710 / 1024)));
        expect(r.clamped).toBe(true);
    });

    it('never exceeds the screen even when the minimum width is larger', () => {
        const r = computeWindowSize({ ...base, maxWidth: 600, fbWidth: 300, fbHeight: 200 });
        expect(r.width).toBe(600);
    });

    it('treats missing screen limits as unbounded', () => {
        const r = computeWindowSize({ fbWidth: 5000, fbHeight: 3000, chromeHeight: 90, minWidth: 680 });
        expect(r).toEqual({ width: 5000, height: 3090, clamped: false });
    });
});

describe('needsScaling', () => {
    it('is off when the framebuffer fits (no upscaling)', () => {
        expect(needsScaling({ fbWidth: 1024, fbHeight: 768, viewWidth: 1024, viewHeight: 768 })).toBe(false);
        expect(needsScaling({ fbWidth: 640, fbHeight: 480, viewWidth: 1440, viewHeight: 900 })).toBe(false);
    });

    it('is on when either dimension overflows', () => {
        expect(needsScaling({ fbWidth: 1920, fbHeight: 1080, viewWidth: 1440, viewHeight: 1200 })).toBe(true);
        expect(needsScaling({ fbWidth: 1024, fbHeight: 768, viewWidth: 1440, viewHeight: 700 })).toBe(true);
    });

    it('stays on when a size is unknown', () => {
        expect(needsScaling({ fbWidth: 0, fbHeight: 0, viewWidth: 800, viewHeight: 600 })).toBe(true);
        expect(needsScaling({ fbWidth: 800, fbHeight: 600, viewWidth: 0, viewHeight: 0 })).toBe(true);
    });
});

describe('getFramebufferSize', () => {
    it('reads the noVNC 1.7 Display width/height getters', () => {
        expect(getFramebufferSize({ _display: { width: 800, height: 600 } })).toEqual({ width: 800, height: 600 });
    });

    it('falls back to the RFB fields, then the canvas element', () => {
        expect(getFramebufferSize({ _display: { width: 0, height: 0 }, _fbWidth: 10, _fbHeight: 20 }))
            .toEqual({ width: 10, height: 20 });
        const root = document.createElement('div');
        const c = document.createElement('canvas');
        c.width = 640; c.height = 480;
        root.appendChild(c);
        expect(getFramebufferSize({}, root)).toEqual({ width: 640, height: 480 });
    });

    it('returns null when unknown', () => {
        expect(getFramebufferSize({}, document.createElement('div'))).toBeNull();
        expect(getFramebufferSize(null)).toBeNull();
    });
});

describe('getScreenLimits', () => {
    it('reads availWidth/availHeight minus the window decorations', () => {
        const win = {
            screen: { availWidth: 1440, availHeight: 875 },
            outerWidth: 1026, innerWidth: 1024, outerHeight: 796, innerHeight: 768,
        };
        expect(getScreenLimits(win)).toEqual({ maxWidth: 1438, maxHeight: 847 });
    });

    it('ignores missing or implausible decoration readings', () => {
        expect(getScreenLimits({ screen: { availWidth: 1440, availHeight: 875 } }))
            .toEqual({ maxWidth: 1440, maxHeight: 875 });
        expect(getScreenLimits({ screen: { availWidth: 1440, availHeight: 875 }, outerHeight: 0, innerHeight: 768 }))
            .toEqual({ maxWidth: 1440, maxHeight: 875 });
    });

    it('is unbounded without a screen', () => {
        expect(getScreenLimits({})).toEqual({ maxWidth: Infinity, maxHeight: Infinity });
    });
});
