// "Paste" support for the VNC window (vnc.html).
//
// QEMU's VNC server has no clipboard channel, so pasting local text into a VM
// means replaying it as keystrokes. This module maps text to X11 keysyms using
// a US keyboard layout and sends them through `rfb.sendKey`, throttled so a long
// script isn't dropped by the guest's keyboard buffer.

/**
 * Read the local clipboard as text. Resolves `{ text }` on success, or
 * `{ error }` when it can't be read; the caller then asks the user to paste
 * the text by hand.
 *
 * `native` (the Tauri clipboard plugin's readText) is tried first: it reads
 * the OS clipboard without a prompt. The web Clipboard API is only the
 * fallback when there is no native reader (a plain browser), because in the
 * app's WKWebView it pops WebKit's own "Paste" callout and then usually
 * fails anyway. A native failure (e.g. the clipboard holds no text) goes
 * straight to the error.
 */
export async function readClipboardText({ native, nav = typeof navigator !== 'undefined' ? navigator : undefined } = {}) {
    if (typeof native === 'function') {
        try {
            const text = await native();
            return { text: typeof text === 'string' ? text : '' };
        } catch (e) {
            return { error: (e && e.message) || String(e || 'The clipboard has no text.') };
        }
    }
    const clip = nav && nav.clipboard;
    if (!clip || typeof clip.readText !== 'function') {
        return { error: 'Clipboard access is not available in this window.' };
    }
    try {
        const text = await clip.readText();
        return { text: typeof text === 'string' ? text : '' };
    } catch (e) {
        return { error: (e && e.message) || 'Clipboard access was refused.' };
    }
}

export const XK_Shift_L = 0xFFE1;
export const XK_Return = 0xFF0D;
export const XK_Tab = 0xFF09;

// Printable ASCII that needs Shift held on a US keyboard (besides A-Z).
const SHIFTED_SYMBOLS = new Set('~!@#$%^&*()_+{}|:"<>?');

/**
 * Map one character to the keystroke that types it on a US keyboard.
 * Returns `{ keysym, shift }`, or `null` if it can't be typed.
 */
export function charToStroke(ch) {
    if (ch === '\n') return { keysym: XK_Return, shift: false };
    if (ch === '\t') return { keysym: XK_Tab, shift: false };
    const code = ch.codePointAt(0);
    if (code === undefined || code < 0x20 || code > 0x7E) return null;
    const upper = code >= 0x41 && code <= 0x5A;
    return { keysym: code, shift: upper || SHIFTED_SYMBOLS.has(ch) };
}

/**
 * Convert text to keystrokes. CRLF and lone CR are treated as a single Enter.
 * Returns `{ strokes, skipped, skippedChars }`; `skippedChars` is the de-duplicated
 * list of characters that were dropped (for the user-facing message).
 */
export function textToStrokes(text) {
    const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
    const strokes = [];
    const skippedSet = new Set();
    let skipped = 0;
    for (const ch of normalized) {
        const stroke = charToStroke(ch);
        if (stroke) {
            strokes.push(stroke);
        } else {
            skipped++;
            skippedSet.add(ch);
        }
    }
    return { strokes, skipped, skippedChars: [...skippedSet] };
}

function describeChar(ch) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp === 0x7F) return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    return ch;
}

/** "3 characters that can't be typed on a US keyboard (é, ü)". */
export function describeSkipped(skipped, skippedChars = []) {
    if (!skipped) return '';
    const noun = skipped === 1 ? 'character' : 'characters';
    const sample = skippedChars.slice(0, 5).map(describeChar).join(', ');
    const more = skippedChars.length > 5 ? ', …' : '';
    return `${skipped} ${noun} that can't be typed on a US keyboard${sample ? ` (${sample}${more})` : ''}`;
}

/** Result message after typing finished (or was stopped). */
export function describeTypeResult({ sent, total, skipped, skippedChars, aborted }) {
    const noun = (n) => (n === 1 ? 'character' : 'characters');
    let msg = aborted
        ? `Stopped after typing ${sent} of ${total} ${noun(total)}.`
        : `Typed ${sent} ${noun(sent)}.`;
    if (skipped) msg += ` Skipped ${describeSkipped(skipped, skippedChars)}.`;
    return msg;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send strokes through `rfb.sendKey`, in small chunks with short pauses.
 *
 * Shift is held across consecutive shifted characters and always released at
 * the end, even when cancelled. The key `code` is passed as null so noVNC uses
 * the keysym path (QEMU maps it with its keymap) instead of a physical scancode.
 *
 * Options: chunkSize, chunkDelayMs, newlineDelayMs, sleep, isCancelled(), onProgress(sent, total).
 * Resolves `{ sent, total, aborted }`.
 */
export async function sendStrokes(rfb, strokes, options = {}) {
    const {
        chunkSize = 8,
        chunkDelayMs = 15,
        newlineDelayMs = 40,
        sleep = defaultSleep,
        isCancelled = () => false,
        onProgress = () => { },
    } = options;

    const total = strokes.length;
    let sent = 0;
    let shiftDown = false;
    let aborted = false;

    try {
        for (let i = 0; i < total; i += chunkSize) {
            if (isCancelled()) { aborted = true; break; }
            const chunk = strokes.slice(i, i + chunkSize);
            let extraDelay = 0;
            for (const { keysym, shift } of chunk) {
                if (shift && !shiftDown) {
                    rfb.sendKey(XK_Shift_L, null, true);
                    shiftDown = true;
                } else if (!shift && shiftDown) {
                    rfb.sendKey(XK_Shift_L, null, false);
                    shiftDown = false;
                }
                rfb.sendKey(keysym, null, true);
                rfb.sendKey(keysym, null, false);
                sent++;
                if (keysym === XK_Return) extraDelay = newlineDelayMs;
            }
            onProgress(sent, total);
            if (i + chunkSize < total) await sleep(chunkDelayMs + extraDelay);
        }
    } finally {
        if (shiftDown) rfb.sendKey(XK_Shift_L, null, false);
    }
    return { sent, total, aborted };
}
