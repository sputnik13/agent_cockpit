/**
 * The directory a typed `/cd` names, as main resolves it before anything else (docs/design/agent-pane-controls.md
 * "Change directory"): the text is checked again (`checkCdPath`), a relative path is taken from the session's own
 * directory, and `~` is this computer's home for a session here. A remote session's `~` is refused rather than
 * guessed (this machine does not know the host's home). Consent and the real path come after, on the session's host.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { checkCdPath } from '@shared/agent/changeDirectory';

export function cdTarget(cwd: string, text: unknown, remote: boolean, home: () => string = homedir): string {
  const checked = checkCdPath(text);
  if ('refused' in checked) throw new Error(checked.refused);
  const lib = remote ? path.posix : path;
  let p = checked.path;
  if (p === '~' || p.startsWith('~/')) {
    if (remote) throw new Error('~ is not known for a remote host: give the directory in full, or relative to this session\'s directory');
    p = lib.join(home(), p.slice(1));
  } else if (p.startsWith('~')) {
    throw new Error('~user is not expanded: give the directory in full');
  }
  if (lib.isAbsolute(p)) return lib.normalize(p);
  if (!lib.isAbsolute(cwd)) throw new Error("this session's directory is not known: give the directory in full");
  return lib.resolve(cwd, p);
}

/** A resolved real path as the host's `cd` takes it (`checkCdPath`): returned when it passes, else a refusal thrown. */
export function realCdPath(real: string): string {
  const checked = checkCdPath(real);
  if ('refused' in checked) throw new Error(`the directory's real path cannot be used: ${checked.refused}`);
  // Taken as is or not at all: a real path the check would trim names another directory.
  if (checked.path !== real) throw new Error("the directory's real path starts or ends with a space: it cannot be used");
  return real;
}
