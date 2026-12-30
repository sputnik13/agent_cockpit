/**
 * The icon of the harness an agent tab runs: the harness's own mark (the colour files of
 * `@lobehub/icons-static-svg`, shown unmodified), or the generic agent icon while it is not known.
 * The mark is decorative; the tab names the harness in words.
 */
import claudeCodeMark from '@lobehub/icons-static-svg/icons/claudecode-color.svg';
import codexMark from '@lobehub/icons-static-svg/icons/codex-color.svg';
import antigravityMark from '@lobehub/icons-static-svg/icons/antigravity-color.svg';
import type { HarnessId } from '@shared/agent/types';
import { cn } from '../ui';
import { AgentsIcon } from '../ui/icons';

/** Each harness's own mark; null where it has none (the generic agent icon is shown). */
const HARNESS_MARKS: Record<HarnessId, string | null> = {
  claude: claudeCodeMark,
  codex: codexMark,
  pi: null,
  agy: antigravityMark,
  grok: null,
};

export function HarnessIcon({
  harness,
  size = 14,
  className,
}: {
  harness: HarnessId | null | undefined;
  size?: number;
  className?: string;
}): JSX.Element {
  const src = harness ? HARNESS_MARKS[harness] : null;
  if (!src) return <AgentsIcon size={size} {...(className ? { className } : {})} />;
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      draggable={false}
      aria-hidden
      className={cn('shrink-0', className)}
    />
  );
}
