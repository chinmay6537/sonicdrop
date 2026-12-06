// Shrinks a photo before sending: every byte costs airtime over sound.

export interface Compressed {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
  url: string;
}

let canvas: HTMLCanvasElement | null = null;
let webpOk: boolean | null = null;

/** Safari only gained WebP encoding recently; fall back to JPEG. */
function supportsWebp(): boolean {
  if (webpOk === null) {
    const c = document.createElement('canvas');
    c.width = c.height = 2;
    webpOk = c.toDataURL('image/webp').startsWith('data:image/webp');
  }
  return webpOk;
}

/** Resize so the long edge is `longEdge` px, then encode at `quality`. */
export async function compressImage(bitmap: ImageBitmap, longEdge: number, quality = 0.6): Promise<Compressed> {
  const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  canvas ??= document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, w, h);
  const mime = supportsWebp() ? 'image/webp' : 'image/jpeg';
  const blob = await new Promise<Blob>((res, rej) =>
    canvas!.toBlob((b) => (b ? res(b) : rej(new Error('could not encode image'))), mime, quality),
  );
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime, width: w, height: h, url: URL.createObjectURL(blob) };
}
