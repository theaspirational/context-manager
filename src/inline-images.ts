/**
 * The images a block list carries, as a provider receives them, and their
 * inline size. The live window's image strip (both strategies) and the
 * compression prompt's image cap count and strip with these, so the two
 * never disagree about what an image is or how large it is.
 */
import type { ContentBlock } from '@animalabs/membrane';
import { releaseEditedRawForms } from './raw-forms.js';

/**
 * The base64 image an OpenAI Responses `image_generation_call` holds in its
 * `result`. membrane has no block for the item, so it rides whole as the
 * `rawItem` of a text block with no text (see raw-forms.ts), and its replay
 * sends the image again. Undefined for any other block, and for a call that
 * holds no image, such as a failed one.
 */
function generationCallImage(block: { type?: unknown }): string | undefined {
  if (block.type !== 'text') return undefined;
  const item = (block as { rawItem?: { type?: unknown; result?: unknown } | null }).rawItem;
  if (item?.type !== 'image_generation_call') return undefined;
  return typeof item.result === 'string' && item.result.length > 0 ? item.result : undefined;
}

/**
 * True for a block a provider receives as an image: an `image` block, a
 * `generated_image` (an image a model produced, which membrane sends back
 * as an image), or the text block that carries a Responses
 * `image_generation_call` with its image.
 */
export function isImageBlock(block: { type?: unknown }): boolean {
  return block.type === 'image' || block.type === 'generated_image' || generationCallImage(block) !== undefined;
}

/**
 * An image's price before calibration, as MessageStore prices it: an `image`
 * at its stamp or 1,600, and one a model produced at 1,600 whatever it
 * carries.
 */
export function imagePrice(image: ContentBlock): number {
  return image.type === 'image' ? image.tokenEstimate ?? 1600 : 1600;
}

/** Whether the character at `at` is a hex digit; false past the end. */
function isHexDigit(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * The length of the base64 that membrane's `dataUrlImage` gives for a `data:`
 * URL, worked out without building it. membrane percent-decodes every payload,
 * a base64 one too, and encodes one that isn't base64. A `%` that two hex
 * digits don't follow stays as it is, and a URL without a comma has no data.
 */
function dataUrlBytes(url: string): number {
  const comma = url.indexOf(',');
  if (comma < 0) return 0;
  let length = url.length - comma - 1;
  for (let at = url.indexOf('%', comma); at >= 0; at = url.indexOf('%', at + 1)) {
    if (isHexDigit(url, at + 1) && isHexDigit(url, at + 2)) length -= 2;
  }
  const base64 = url.slice(0, comma).split(';').slice(1).some((param) => param.trim().toLowerCase() === 'base64');
  return base64 ? length : 4 * Math.ceil(length / 3);
}

/**
 * Inline payload characters of an image: a base64 source, a `data:` URL
 * source as the base64 membrane makes of it, a `data` field beside
 * `mimeType`, as a generated image carries, or an `image_generation_call`'s
 * `result`. 0 for a remote URL.
 */
export function inlineImageBytes(block: unknown): number {
  const image = block as { data?: unknown; source?: { data?: unknown; url?: unknown } };
  const src = image.source;
  if (typeof src?.data === 'string') return src.data.length;
  if (typeof src?.url === 'string' && src.url.slice(0, 5).toLowerCase() === 'data:') return dataUrlBytes(src.url);
  if (typeof image.data === 'string') return image.data.length;
  return generationCallImage(block as { type?: unknown })?.length ?? 0;
}

/**
 * What identifies an image whatever copies of its block are made: a base64
 * source's data, a URL source's URL, a generated image's data, or an
 * `image_generation_call`'s result; otherwise its source object, or the block
 * itself.
 */
export function imagePayload(block: ContentBlock): unknown {
  const image = block as { data?: unknown; source?: { data?: unknown; url?: unknown } };
  const src = image.source;
  if (typeof src?.data === 'string') return src.data;
  if (typeof src?.url === 'string') return src.url;
  if (typeof image.data === 'string') return image.data;
  return generationCallImage(block) ?? (typeof src === 'object' && src !== null ? src : block);
}

/** The content array a `tool_result` nests, if it nests one. */
function nestedContent(block: ContentBlock): ContentBlock[] | undefined {
  const content = (block as { type: string; content?: unknown }).content;
  return block.type === 'tool_result' && Array.isArray(content) ? content as ContentBlock[] : undefined;
}

/**
 * Every image the content carries, in the order a strip meets them: blocks
 * in order, and the images nested in a `tool_result` where that block sits.
 */
export function* imagesIn(content: readonly ContentBlock[]): Generator<ContentBlock> {
  for (const block of content) {
    if (isImageBlock(block)) {
      yield block;
      continue;
    }
    const nested = nestedContent(block);
    if (nested) yield* imagesIn(nested);
  }
}

/** True when the content carries an image, nested in a `tool_result` or not. */
export function hasImage(content: readonly ContentBlock[]): boolean {
  return !imagesIn(content).next().done;
}

/**
 * The tokens a message's estimate gives back when the strip replaces this
 * image with the placeholder: the image's price as MessageStore prices it
 * (imagePrice), at round(raw × calibration) as `estimateTokens` prices a block,
 * less `placeholderPrice`, the placeholder text as the store prices it,
 * calibrated (ask the store for it once per pass). That's exact for a
 * top-level image. For one nested in a `tool_result`, which the store prices
 * as the rounded sum of its blocks, it can be a token off. It's negative for
 * an image priced below the placeholder, such as one stamped with a small
 * `tokenEstimate`: the strip then makes its message cost more.
 */
export function strippedImageSaving(image: ContentBlock, placeholderPrice: number, calibration: number): number {
  const factor = Number.isFinite(calibration) && calibration > 0 ? calibration : 1;
  return Math.round(imagePrice(image) * factor) - placeholderPrice;
}

/**
 * Replace images with a text placeholder, in the order `imagesIn` gives
 * them: `strip` is asked about each image once, and an image it answers
 * true for is replaced. Every raw form an edited block carried is
 * released, from the blocks that share it too (see raw-forms.ts), so a
 * replayed `rawXml` or `rawItem` can't carry an image the placeholder
 * replaced. A block is copied only when an image in it is replaced or it
 * gives up a raw form it shared with one; every other block keeps its
 * identity. Returns `content` itself when nothing was replaced.
 */
export function replaceImages(
  content: ContentBlock[],
  strip: (image: ContentBlock) => boolean,
  placeholder: string,
): ContentBlock[] {
  let changed = false;
  const next = content.map((block) => {
    if (isImageBlock(block)) {
      if (!strip(block)) return block;
      changed = true;
      return { type: 'text', text: placeholder } as ContentBlock;
    }
    const nested = nestedContent(block);
    if (!nested) return block;
    const inner = replaceImages(nested, strip, placeholder);
    if (inner === nested) return block;
    changed = true;
    return { ...block, content: inner } as ContentBlock;
  });
  return changed ? releaseEditedRawForms(content, next) : content;
}
