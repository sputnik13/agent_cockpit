/**
 * Images in a prompt, as the pane shows them (docs/design/agent-pane-controls.md "Images in a prompt"):
 *  - `AttachedImages`: the images waiting in the composer, each a small preview drawn from its own bytes, its name and
 *    size, and a Remove button;
 *  - `SentImages`: what a sent message carried, in its transcript turn: main's thumbnail when it made one, else a
 *    placeholder naming the type and size. A replayed message (resume, reattach) always shows a placeholder.
 * Every name is plain text; an image is drawn only from a `data:` URL of one of the four allowed types.
 */
import {
  base64Bytes,
  formatImageBytes,
  IMAGE_TYPE_LABELS,
  isAgentImageType,
  isImageThumbnail,
  type AgentImage,
  type AgentImageRef,
} from '@shared/agent/images';
import { IconButton } from '../ui';
import { CloseIcon, ImageIcon } from '../ui/icons';

const refLabel = (r: AgentImageRef): string =>
  [r.name, r.mimeType ? IMAGE_TYPE_LABELS[r.mimeType] : null, r.bytes ? formatImageBytes(r.bytes) : null].filter(Boolean).join(', ') || 'Image';

export function AttachedImages({ images, onRemove }: { images: readonly AgentImage[]; onRemove: (index: number) => void }): JSX.Element | null {
  if (images.length === 0) return null;
  return (
    <ul aria-label="Attached images" className="flex flex-wrap gap-1.5 border-b border-edge px-2 pb-1.5 pt-2" data-agent-attached-images>
      {images.map((img, i) => {
        const label = refLabel({ ...(img.name ? { name: img.name } : {}), mimeType: img.mimeType, bytes: base64Bytes(img.data) ?? 0 });
        return (
          <li
            key={`${i}:${img.name ?? ''}:${img.data.length}`}
            className="flex min-w-0 max-w-[16rem] items-center gap-1.5 rounded border border-edge bg-panel-2 py-0.5 pl-0.5 pr-1 text-[length:calc(var(--mono-size)*0.85)]"
            data-agent-attached-image
          >
            {isAgentImageType(img.mimeType) ? (
              <img src={`data:${img.mimeType};base64,${img.data}`} alt="" className="h-8 w-8 shrink-0 rounded-sm object-cover" draggable={false} />
            ) : (
              <ImageIcon className="text-dim" />
            )}
            <span className="min-w-0 truncate text-fg" title={label}>
              {img.name ?? IMAGE_TYPE_LABELS[img.mimeType]}
            </span>
            <IconButton size="sm" label={`Remove image ${label}`} onClick={() => onRemove(i)}>
              <CloseIcon size={10} />
            </IconButton>
          </li>
        );
      })}
    </ul>
  );
}

export function SentImages({ images }: { images: readonly AgentImageRef[] | undefined }): JSX.Element | null {
  if (!images || images.length === 0) return null;
  return (
    <ul aria-label={images.length === 1 ? 'Image sent' : `${images.length} images sent`} className="flex flex-wrap justify-end gap-1.5" data-agent-sent-images>
      {images.map((r, i) => {
        const label = refLabel(r);
        const thumbnail = r.thumbnail !== undefined && isImageThumbnail(r.thumbnail);
        return (
          <li key={i} className="min-w-0" title={label} data-agent-sent-image={thumbnail ? 'thumbnail' : 'placeholder'}>
            {thumbnail ? (
              <img src={r.thumbnail} alt={`Image: ${label}`} className="max-h-24 max-w-[10rem] rounded border border-edge object-contain" draggable={false} />
            ) : (
              <span className="inline-flex min-w-0 max-w-[16rem] items-center gap-1 rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-[length:calc(var(--mono-size)*0.85)] text-dim">
                <ImageIcon />
                <span className="min-w-0 truncate">{label}</span>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
