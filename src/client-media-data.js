// 图片工具卡片的数据解析；与 media-config.mjs 同域打包，不访问 DOM、网络或 Node 模块。
import { imageFileReference, isMediaImageType } from './media-config.mjs';

export const IMAGE_FILE_PATH = '/plugins/dsh-volcengine-provider/image/file';

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mediaViewProps(raw) {
  const owner = isRecord(raw?.owner) ? raw.owner : {};
  return { ...raw, ...owner, block: owner.block ?? raw?.block };
}

export function isSettledMediaBlock(props) {
  if (props?.phase === 'result') return true;
  if (props?.phase === 'preparing' || props?.phase === 'start') return false;
  return isRecord(props?.block) && 'kind' in props.block;
}

export function argsOf(block) {
  if (!isRecord(block)) return {};
  let args = isRecord(block.call) ? block.call.args : block.args;
  if (typeof args === 'function') {
    try { args = args(); } catch { args = undefined; }
  }
  if (isRecord(args) && typeof args.read === 'function') {
    try { args = args.read(); } catch { args = undefined; }
  }
  if (isRecord(args)) return args;
  const raw = isRecord(block.call) ? block.call.argsRaw : block.argsRaw;
  if (typeof raw !== 'string' || raw === '') return {};
  try { const parsed = JSON.parse(raw); return isRecord(parsed) ? parsed : {}; }
  catch { return {}; }
}

export function promptOf(block) {
  const prompt = argsOf(block).prompt;
  return typeof prompt === 'string' ? prompt.trim() : '';
}

export function textOf(block) {
  if (!isRecord(block) || !Array.isArray(block.content)) return '';
  return block.content.filter(part => isRecord(part) && part.type === 'text' && typeof part.text === 'string' && part.text.trim())
    .map(part => part.text.trim()).join('\n\n');
}

export function isLayerResult(block) {
  return argsOf(block).layer_decomposition === true || block?.meta?.originals?.[0]?.z_index === 0;
}

export function mediaItemLabel(item) {
  if (item.zIndex === 0) return '底图';
  return item.zIndex === undefined ? item.name : `图层 ${item.zIndex}${item.layerName ? ` · ${item.layerName}` : ''}`;
}

function mediaResultDetails(value, transparentRequested) {
  const zIndex = value?.z_index;
  return {
    ...(Number.isSafeInteger(zIndex) && zIndex >= 0 ? { zIndex } : {}),
    layerName: typeof value?.name === 'string' ? value.name : '',
    description: typeof value?.description === 'string' ? value.description : '',
    transparent: zIndex > 0 || value?.background === 'transparent' || (value?.background === undefined && transparentRequested),
    bounds: isRecord(value?.bounding_box) ? value.bounding_box : undefined,
    ocr: typeof value?.text_recognition?.text === 'string' ? value.text_recognition : undefined
  };
}

function normalizedImage(part) {
  const value = part?.attachment;
  if (!isRecord(value) || typeof value.attachmentId !== 'string' || !value.attachmentId.trim() || !isMediaImageType(value.mediaType)) return undefined;
  return {
    attachmentId: value.attachmentId, mediaType: value.mediaType,
    bytes: Number(value.bytes ?? 0), width: Number(value.width ?? 0), height: Number(value.height ?? 0),
    name: typeof value.name === 'string' && value.name ? value.name : `图片.${value.mediaType === 'image/jpeg' ? 'jpg' : value.mediaType.slice(6)}`
  };
}

function originalItem(value) {
  const ref = imageFileReference(value?.attachment, value?.mediaType);
  if (!ref) return undefined;
  return {
    kind: 'original', id: ref.attachmentId, mediaType: value.mediaType, bytes: ref.bytes,
    width: Number(value.width ?? 0), height: Number(value.height ?? 0),
    name: ref.name, attachment: ref
  };
}

export function imageFileUrl(item, download = false) {
  if (item?.kind !== 'original') return '';
  const query = new URLSearchParams({
    attachmentId: item.attachment.attachmentId,
    name: item.attachment.name,
    bytes: String(item.attachment.bytes),
    mediaType: item.mediaType,
    ...(download ? { download: '1' } : {})
  });
  return `${IMAGE_FILE_PATH}?${query}`;
}

export function mediaGalleryData(block) {
  const meta = isRecord(block?.meta) ? block.meta : {};
  const originalValues = Array.isArray(meta.originals) ? meta.originals : [];
  const content = Array.isArray(block?.content) ? block.content : [];
  const normalizedParts = isLayerResult(block) && Array.isArray(meta.images) && meta.images.length
    ? meta.images.map(attachment => ({ attachment })) : content.filter(part => isRecord(part) && part.type === 'image');
  const transparentRequested = argsOf(block).background === 'transparent';
  const items = [];
  const seen = new Set();
  // fallbackCount 只统计存在替代引用的位置，不代表资源已经加载。
  let fallbackCount = 0, missingCount = 0;
  const count = Math.max(originalValues.length, normalizedParts.length);
  for (let index = 0; index < count; index++) {
    let item = originalItem(originalValues[index]);
    if (!item) {
      const ref = normalizedImage(normalizedParts[index]);
      if (!ref) {
        if (index < originalValues.length) missingCount++;
        continue;
      }
      item = { kind: 'normalized', fallback: index < originalValues.length, id: ref.attachmentId, name: ref.name, mediaType: ref.mediaType,
        bytes: ref.bytes, width: ref.width, height: ref.height, attachment: ref };
    }
    const details = mediaResultDetails(originalValues[index], transparentRequested);
    // 规范化未改变字节时，预览和另一位置的原文件可能恰好同摘要。
    const key = details.zIndex === undefined ? `${item.kind}:${item.id}` : `layer:${details.zIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (item.fallback) fallbackCount++;
    items.push({ ...item, ...details, key });
  }
  return { items, fallbackCount, missingCount };
}

export function mediaModel(block) {
  return isRecord(block?.meta) && typeof block.meta.model === 'string' ? block.meta.model : '';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '大小未知';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000000) return `${(bytes / 1000).toFixed(bytes < 10000 ? 1 : 0)} KB`;
  return `${(bytes / 1000000).toFixed(bytes < 10000000 ? 1 : 0)} MB`;
}

export function imageDimensions(item) {
  return item.width > 0 && item.height > 0 ? `${item.width}×${item.height} · ` : '';
}
