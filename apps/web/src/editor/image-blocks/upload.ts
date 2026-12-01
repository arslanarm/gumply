/** The editor registers how a gallery/carousel view adds picked images to a block. */
export type ImageBlockUploader = (blockPos: number, files: File[]) => void;

let uploader: ImageBlockUploader = () => {};

export function setImageBlockUploader(next: ImageBlockUploader): void {
  uploader = next;
}

export function requestImageBlockUpload(blockPos: number, files: File[]): void {
  if (files.length > 0) uploader(blockPos, files);
}
