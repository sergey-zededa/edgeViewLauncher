import { describe, it, expect } from 'vitest';
import { vncViewersFor, protocolOf } from './tunnelViewers';

describe('vncViewersFor', () => {
    it('a vnc (WebSocket) tunnel offers only the built-in viewer', () => {
        expect(vncViewersFor({ protocol: 'vnc' })).toEqual({ builtIn: true, external: false });
    });

    it('a vnc-tcp or raw TCP tunnel offers only the external viewer', () => {
        expect(vncViewersFor({ protocol: 'vnc-tcp' })).toEqual({ builtIn: false, external: true });
        expect(vncViewersFor({ protocol: 'tcp' })).toEqual({ builtIn: false, external: true });
    });

    it('an unknown protocol offers both', () => {
        expect(vncViewersFor({})).toEqual({ builtIn: true, external: true });
        expect(vncViewersFor(null)).toEqual({ builtIn: true, external: true });
    });
});

describe('protocolOf', () => {
    it('uses the backend Protocol when present', () => {
        expect(protocolOf({ Type: 'VNC', Protocol: 'vnc' })).toBe('vnc');
        expect(protocolOf({ Type: 'VNC', Protocol: 'VNC-TCP' })).toBe('vnc-tcp');
    });
    it('falls back to Type: only TCP is unambiguous', () => {
        expect(protocolOf({ Type: 'TCP' })).toBe('tcp');
        expect(protocolOf({ Type: 'VNC' })).toBeUndefined();
        expect(protocolOf(undefined)).toBeUndefined();
    });
});
