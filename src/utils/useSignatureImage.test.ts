import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useSignatureImage } from './useSignatureImage';
import { loadSignature } from '../database/firebase/signatures';

vi.mock('../database/firebase/config.ts', () => ({ db: {} }));
vi.mock('../database/firebase/signatures.ts', () => ({
  loadSignature: vi.fn(),
}));

describe('useSignatureImage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('uses an inline signature directly', () => {
    const { result } = renderHook(() =>
      useSignatureImage('data:image/jpeg;base64,X', 'ref'),
    );
    expect(result.current).toEqual({
      image: 'data:image/jpeg;base64,X',
      loading: false,
    });
    expect(loadSignature).not.toHaveBeenCalled();
  });

  it('is not loading when there is no signature at all', () => {
    const { result } = renderHook(() => useSignatureImage());
    expect(result.current).toEqual({ image: undefined, loading: false });
  });

  it('loads a referenced signature and reports loading until then', async () => {
    vi.mocked(loadSignature).mockResolvedValueOnce('data:image/png;base64,Y');
    const { result } = renderHook(() => useSignatureImage(undefined, 'ref1'));

    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.image).toBe('data:image/png;base64,Y');
    expect(loadSignature).toHaveBeenCalledWith({}, 'ref1');
  });

  it('stops loading when the referenced signature is missing', async () => {
    vi.mocked(loadSignature).mockResolvedValueOnce(null);
    const { result } = renderHook(() => useSignatureImage(undefined, 'gone'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.image).toBeUndefined();
  });
});
