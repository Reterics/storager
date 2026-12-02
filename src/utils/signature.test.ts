import { describe, it, expect, vi } from 'vitest';
import type SignaturePad from 'react-signature-pad-wrapper';
import { exportSignatureAsJpeg } from './signature';

describe('exportSignatureAsJpeg', () => {
  it('repaints the strokes before exporting', () => {
    // A resize wipes the canvas pixels but keeps the stroke data: exporting
    // without a redraw saved blank (black before 2026-02, white after) images
    const calls: string[] = [];
    const pad = {
      redraw: vi.fn(() => calls.push('redraw')),
      toDataURL: vi.fn(() => {
        calls.push('export');
        return 'data:image/jpeg;base64,X';
      }),
      canvas: { current: null },
    } as unknown as SignaturePad;

    expect(exportSignatureAsJpeg(pad)).toBe('data:image/jpeg;base64,X');
    expect(calls).toEqual(['redraw', 'export']);
  });
});
