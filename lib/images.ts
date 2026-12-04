import type {
  ResponseInputContent,
  ResponseInputImage,
} from "openai/resources/responses/responses";

export type WireImage = { mediaType: string; data: string; photoId?: string };
export type ImageBlock = ResponseInputImage;
export type ContentBlock = ResponseInputContent;

// Cap any single image at 5 MB. Browser resizing keeps photos far under this,
// but guard anyway so a stray large image is skipped cleanly.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_MEDIA = new Set(["image/jpeg", "image/png", "image/webp"]);

// Strip an optional data-url prefix to get raw base64.
function rawBase64(data: string): string {
  return data.includes(",") ? data.split(",")[1] : data;
}

export function textBlock(text: string): ContentBlock {
  return { type: "input_text", text };
}

export function toImageBlock(img: WireImage | undefined): ImageBlock | null {
  if (
    !img ||
    typeof img.data !== "string" ||
    !img.data ||
    !ALLOWED_MEDIA.has(img.mediaType)
  )
    return null;
  const data = rawBase64(img.data);
  if (data.length * 0.75 > MAX_IMAGE_BYTES) return null;
  return {
    type: "input_image",
    detail: "auto",
    image_url: `data:${img.mediaType};base64,${data}`,
  };
}

// Image block for an already-hosted photo (e.g. eBay Picture Services after
// the batched upload step) — OpenAI fetches the URL itself, so the photo
// never has to ride through our serverless functions again.
export function urlImageBlock(url: string): ImageBlock | null {
  if (!/^https:\/\//i.test(url)) return null;
  return { type: "input_image", detail: "auto", image_url: url };
}

// Build "Photo N:" text + image content blocks for a set of images, matching
// _images_to_content() in the Python script.
export function labeledContent(
  images: WireImage[],
  labelStart = 1,
): ContentBlock[] {
  const content: ContentBlock[] = [];
  images.forEach((img, i) => {
    const block = toImageBlock(img);
    if (!block) return;
    content.push(textBlock(`Photo ${labelStart + i}:`));
    content.push(block);
  });
  return content;
}
