import { describe, expect, it } from 'vitest';
import { cdTarget, realCdPath } from './changeDirectory';

const home = () => '/Users/me';

describe('cdTarget', () => {
  it("takes a relative directory from the session's own directory, and normalizes an absolute one", () => {
    expect(cdTarget('/w/app', '../lib', false, home)).toBe('/w/lib');
    expect(cdTarget('/w/app', 'src/./x', false, home)).toBe('/w/app/src/x');
    expect(cdTarget('/w/app', '/srv//other/', false, home)).toBe('/srv/other/');
    expect(cdTarget('/w/app', '/srv/a/../b', true, home)).toBe('/srv/b');
    expect(cdTarget('/srv/app', 'sub', true, home)).toBe('/srv/app/sub');
  });

  it("expands ~ to this computer's home only for a session here; a remote host's home is not guessed", () => {
    expect(cdTarget('/w/app', '~', false, home)).toBe('/Users/me');
    expect(cdTarget('/w/app', '~/code', false, home)).toBe('/Users/me/code');
    expect(() => cdTarget('/srv/app', '~/code', true, home)).toThrow(/remote host/);
    expect(() => cdTarget('/srv/app', '~', true, home)).toThrow(/remote host/);
    expect(() => cdTarget('/w/app', '~root', false, home)).toThrow(/~user/);
  });

  it('checks the text again, and refuses a relative directory when the session directory is not known', () => {
    expect(() => cdTarget('/w/app', '', false, home)).toThrow(/Give a directory/);
    expect(() => cdTarget('/w/app', 'a\nb', false, home)).toThrow(/one line/);
    expect(() => cdTarget('/w/app', 7, false, home)).toThrow(/Give a directory/);
    expect(() => cdTarget('', 'sub', false, home)).toThrow(/not known/);
    expect(cdTarget('', '/abs', false, home)).toBe('/abs');
  });
});

describe('realCdPath', () => {
  it("takes a real path the host's cd takes, as is, and refuses one it would refuse or trim", () => {
    expect(realCdPath('/w/My Folder')).toBe('/w/My Folder');
    expect(() => realCdPath('/w/odd\u00a0dir')).toThrow(/real path cannot be used/);
    expect(() => realCdPath('/w/tab\tdir')).toThrow(/real path cannot be used/);
    expect(() => realCdPath('/w/trailing ')).toThrow(/starts or ends with a space/);
  });
});
