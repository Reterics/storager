import { useEffect, useState } from 'react';
import { db } from '../database/firebase/config.ts';
import { loadSignature } from '../database/firebase/signatures.ts';

/**
 * Resolves the signature image of a printable form. Legacy documents carry the
 * image inline (`signature`); migrated/new ones only carry `signatureRef`.
 */
export function useSignatureImage(
  signature?: string,
  signatureRef?: string,
): { image?: string; loading: boolean } {
  const [loaded, setLoaded] = useState<{ ref: string; image?: string }>();

  const needsFetch = !signature && !!signatureRef;

  useEffect(() => {
    if (!needsFetch || !signatureRef) return;
    let active = true;
    void loadSignature(db, signatureRef).then((image) => {
      if (active) setLoaded({ ref: signatureRef, image: image ?? undefined });
    });
    return () => {
      active = false;
    };
  }, [needsFetch, signatureRef]);

  if (signature) return { image: signature, loading: false };
  if (!signatureRef) return { image: undefined, loading: false };
  if (loaded?.ref === signatureRef) {
    return { image: loaded.image, loading: false };
  }
  return { image: undefined, loading: true };
}
