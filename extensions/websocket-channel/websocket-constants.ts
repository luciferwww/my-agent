export const WS_MAX_PAYLOAD_BYTES = 15 * 1024 * 1024;

export const ARTIFACT_IMAGE_PATH_PREFIX = '/_my_agent/artifact/image.';

export function artifactImageExtension(mediaType: string): string {
  return mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
}
