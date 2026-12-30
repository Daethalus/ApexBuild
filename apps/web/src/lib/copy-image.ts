/**
 * Whether this page can put an image on the clipboard. Browsers leave that out of
 * pages over plain http from another computer (`insecure-context.ts`).
 */
export const canCopyImages = () => typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write;

/** Copies the image at `url`, one of the app's own. Of an animation, its first frame. */
export async function copyImage(url: string): Promise<void> {
  // A promise in the item, not awaited before it: Safari only copies during the click.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": asPng(url) })]);
}

/** PNG is the one image type every browser takes on the clipboard. */
async function asPng(url: string): Promise<Blob> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d")?.drawImage(image, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The image could not be converted.");
  return blob;
}
