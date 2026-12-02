import type SignaturePad from 'react-signature-pad-wrapper';

/**
 * Max width of the stored signature image. The pad canvas is sized by the
 * device pixel ratio (often 1280px+ on tablets), which is far more than a
 * printed signature line needs and produced 25-100KB images.
 */
export const SIGNATURE_MAX_WIDTH = 800;

export function exportSignatureAsJpeg(
  signaturePad: SignaturePad,
  quality = 0.75,
): string {
  // A canvas resize after signing leaves the pixels blank while the stroke
  // data (and isEmpty() === false) survives: repaint from the strokes first
  signaturePad.redraw?.();

  const sourceCanvas = signaturePad.canvas?.current;
  if (!sourceCanvas) {
    return signaturePad.toDataURL('image/jpeg', quality);
  }

  const scale = Math.min(1, SIGNATURE_MAX_WIDTH / (sourceCanvas.width || 1));
  const flattenedCanvas = document.createElement('canvas');
  flattenedCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  flattenedCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));

  const context = flattenedCanvas.getContext('2d');
  if (!context) {
    return signaturePad.toDataURL('image/jpeg', quality);
  }

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, flattenedCanvas.width, flattenedCanvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(
    sourceCanvas,
    0,
    0,
    flattenedCanvas.width,
    flattenedCanvas.height,
  );

  return flattenedCanvas.toDataURL('image/jpeg', quality);
}
