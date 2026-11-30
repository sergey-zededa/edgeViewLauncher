import { describe, it, expect, vi } from 'vitest';
import {
    charToStroke, textToStrokes, sendStrokes, describeSkipped, describeTypeResult, readClipboardText,
    XK_Shift_L, XK_Return, XK_Tab,
} from './typeText';

describe('charToStroke', () => {
    it('maps lowercase letters, digits, space and unshifted punctuation to their char code without shift', () => {
        for (const ch of 'abcxyz0189 -=[];\',./`\\') {
            expect(charToStroke(ch)).toEqual({ keysym: ch.charCodeAt(0), shift: false });
        }
    });

    it('shifts uppercase letters', () => {
        expect(charToStroke('A')).toEqual({ keysym: 0x41, shift: true });
        expect(charToStroke('Z')).toEqual({ keysym: 0x5A, shift: true });
    });

    it('shifts every US shifted symbol', () => {
        for (const ch of '~!@#$%^&*()_+{}|:"<>?') {
            expect(charToStroke(ch)).toEqual({ keysym: ch.charCodeAt(0), shift: true });
        }
    });

    it('maps newline to Return and tab to Tab', () => {
        expect(charToStroke('\n')).toEqual({ keysym: XK_Return, shift: false });
        expect(charToStroke('\t')).toEqual({ keysym: XK_Tab, shift: false });
        expect(XK_Return).toBe(0xFF0D);
        expect(XK_Tab).toBe(0xFF09);
        expect(XK_Shift_L).toBe(0xFFE1);
    });

    it('rejects characters that cannot be typed', () => {
        for (const ch of ['é', '€', '😀', '\u0000', '\u001b', '\u007f', ' ']) {
            expect(charToStroke(ch)).toBeNull();
        }
    });
});

describe('textToStrokes', () => {
    it('converts text and counts skipped characters', () => {
        const { strokes, skipped, skippedChars } = textToStrokes('Hé€llo é');
        expect(strokes.map((s) => s.keysym)).toEqual([0x48, 0x6c, 0x6c, 0x6f, 0x20]);
        expect(skipped).toBe(3);
        expect(skippedChars.sort()).toEqual(['é', '€'].sort());
    });

    it('treats CRLF and CR as one Enter', () => {
        const { strokes } = textToStrokes('a\r\nb\rc\n');
        expect(strokes.map((s) => s.keysym)).toEqual([0x61, XK_Return, 0x62, XK_Return, 0x63, XK_Return]);
    });

    it('counts an emoji as one skipped character', () => {
        expect(textToStrokes('a😀b').skipped).toBe(1);
    });

    it('handles empty / nullish input', () => {
        expect(textToStrokes('')).toEqual({ strokes: [], skipped: 0, skippedChars: [] });
        expect(textToStrokes(undefined).strokes).toEqual([]);
    });
});

describe('describe helpers', () => {
    it('describes skipped characters', () => {
        expect(describeSkipped(0)).toBe('');
        expect(describeSkipped(1, ['é'])).toBe("1 character that can't be typed on a US keyboard (é)");
        expect(describeSkipped(2, ['é', '€'])).toContain('2 characters');
    });

    it('describes results', () => {
        expect(describeTypeResult({ sent: 5, total: 5, skipped: 0, skippedChars: [], aborted: false })).toBe('Typed 5 characters.');
        const msg = describeTypeResult({ sent: 2, total: 9, skipped: 1, skippedChars: ['é'], aborted: true });
        expect(msg).toContain('Stopped after typing 2 of 9');
        expect(msg).toContain('Skipped 1 character');
    });
});

describe('sendStrokes', () => {
    const makeRfb = () => ({ sendKey: vi.fn() });
    const events = (rfb) => rfb.sendKey.mock.calls.map(([keysym, code, down]) => [keysym, code, down]);

    it('sends down/up per key with a null code (keysym path), wrapping shifted chars in Shift_L', async () => {
        const rfb = makeRfb();
        const { strokes } = textToStrokes('aB');
        const res = await sendStrokes(rfb, strokes, { sleep: async () => { } });
        expect(res).toEqual({ sent: 2, total: 2, aborted: false });
        expect(events(rfb)).toEqual([
            [0x61, null, true], [0x61, null, false],
            [XK_Shift_L, null, true], [0x42, null, true], [0x42, null, false],
            [XK_Shift_L, null, false],
        ]);
    });

    it('holds shift across consecutive shifted characters and releases before unshifted ones', async () => {
        const rfb = makeRfb();
        const { strokes } = textToStrokes('AB!c');
        await sendStrokes(rfb, strokes, { sleep: async () => { } });
        const shiftEvents = events(rfb).filter((e) => e[0] === XK_Shift_L);
        expect(shiftEvents).toEqual([[XK_Shift_L, null, true], [XK_Shift_L, null, false]]);
        // shift released before 'c'
        const all = events(rfb);
        expect(all.indexOf(shiftEvents[1])).toBeLessThan(all.findIndex((e) => e[0] === 0x63));
    });

    it('throttles: chunks with a pause between them, extra pause after Enter', async () => {
        const rfb = makeRfb();
        const sleep = vi.fn(async () => { });
        const { strokes } = textToStrokes('abcdef\nghij');
        await sendStrokes(rfb, strokes, { chunkSize: 4, chunkDelayMs: 10, newlineDelayMs: 25, sleep });
        // 11 strokes / 4 per chunk = 3 chunks -> 2 pauses; second chunk (e f \n g) contains Enter
        expect(sleep.mock.calls.map((c) => c[0])).toEqual([10, 35]);
    });

    it('reports progress', async () => {
        const rfb = makeRfb();
        const onProgress = vi.fn();
        await sendStrokes(rfb, textToStrokes('abcde').strokes, { chunkSize: 2, sleep: async () => { }, onProgress });
        expect(onProgress.mock.calls).toEqual([[2, 5], [4, 5], [5, 5]]);
    });

    it('stops when cancelled and still releases Shift', async () => {
        const rfb = makeRfb();
        let cancelled = false;
        const { strokes } = textToStrokes('AAAAAAAA');
        const res = await sendStrokes(rfb, strokes, {
            chunkSize: 2,
            sleep: async () => { cancelled = true; },
            isCancelled: () => cancelled,
        });
        expect(res.aborted).toBe(true);
        expect(res.sent).toBe(2);
        const last = events(rfb).at(-1);
        expect(last).toEqual([XK_Shift_L, null, false]);
    });
});

describe('readClipboardText', () => {
    it('reads the native clipboard first, without touching the web Clipboard API', async () => {
        const native = vi.fn().mockResolvedValue('echo hi\n');
        const nav = { clipboard: { readText: vi.fn() } };
        expect(await readClipboardText({ native, nav })).toEqual({ text: 'echo hi\n' });
        expect(nav.clipboard.readText).not.toHaveBeenCalled();
    });

    it('reports a native failure instead of falling back to the WebKit paste prompt', async () => {
        const native = vi.fn().mockRejectedValue('The clipboard contents were not available in the requested format');
        const nav = { clipboard: { readText: vi.fn() } };
        expect((await readClipboardText({ native, nav })).error).toMatch(/not available in the requested format/);
        expect(nav.clipboard.readText).not.toHaveBeenCalled();
    });

    it('uses the web Clipboard API when there is no native reader', async () => {
        const nav = { clipboard: { readText: vi.fn().mockResolvedValue('echo hi\n') } };
        expect(await readClipboardText({ nav })).toEqual({ text: 'echo hi\n' });
    });

    it('reports an error when no clipboard reader is available', async () => {
        expect((await readClipboardText({ nav: {} })).error).toMatch(/not available/);
        expect((await readClipboardText({ nav: null })).error).toMatch(/not available/);
    });

    it('reports an error when the web read is refused', async () => {
        const nav = { clipboard: { readText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) } };
        expect(await readClipboardText({ nav })).toEqual({ error: 'NotAllowedError' });
    });
});
