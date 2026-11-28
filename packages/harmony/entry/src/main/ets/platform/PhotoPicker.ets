import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { image } from '@kit.ImageKit';
import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

// A picture the user picked, ready to upload: JPEG bytes no larger than core takes, and its size.
export interface PickedPhoto {
  bytes: Uint8Array;
  width: number;
  height: number;
}

// Core takes up to 10 MB; a phone photo is re-encoded well under that, at most 2560 px on its long
// side, as the Android app sends at 0.8 quality.
const MAX_SIDE = 2560;
const MAX_BYTES = 10 * 1024 * 1024;

function readAll(uri: string): ArrayBuffer {
  const file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
  try {
    const size = fileIo.statSync(file.fd).size;
    const buffer = new ArrayBuffer(size);
    let read = 0;
    while (read < size) {
      const got = fileIo.readSync(file.fd, buffer, { offset: read, length: size - read });
      if (got <= 0) break;
      read += got;
    }
    return read === size ? buffer : buffer.slice(0, read);
  } finally {
    fileIo.closeSync(file);
  }
}

async function prepare(uri: string): Promise<PickedPhoto | null> {
  const source = image.createImageSource(readAll(uri));
  try {
    const info = await source.getImageInfo();
    const scale = Math.min(1, MAX_SIDE / Math.max(info.size.width, info.size.height));
    const width = Math.max(1, Math.round(info.size.width * scale));
    const height = Math.max(1, Math.round(info.size.height * scale));
    const pixels = await source.createPixelMap({ desiredSize: { width: width, height: height } });
    const packer = image.createImagePacker();
    try {
      const packed = await packer.packToData(pixels, { format: 'image/jpeg', quality: 80 });
      if (packed.byteLength > MAX_BYTES) return null;
      return { bytes: new Uint8Array(packed), width: width, height: height };
    } finally {
      packer.release();
      pixels.release();
    }
  } finally {
    source.release();
  }
}

// Pictures picked through the system's own picker, which hands over only those picked: the app
// needs no permission to the gallery. Up to `max`; none when the user backs out.
export async function pickPhotos(max: number): Promise<PickedPhoto[]> {
  try {
    const picker = new photoAccessHelper.PhotoViewPicker();
    const result = await picker.select({ MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE, maxSelectNumber: max });
    const out: PickedPhoto[] = [];
    for (const uri of result.photoUris) {
      const photo = await prepare(uri);
      if (photo !== null) out.push(photo);
    }
    return out;
  } catch (error) {
    console.error(`[antumi] photo pick failed: ${(error as BusinessError).message}`);
    return [];
  }
}
