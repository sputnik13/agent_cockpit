// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: { showMessageBox: (...a: unknown[]) => showMessageBox(...(a as [])) },
}));

const { confirmSdkDownloadDialog, sdkDownloadText } = await import('./dialog');

const info = { version: '0.3.335', unpackedBytes: 5_274_825, termsUrl: 'https://code.claude.com/docs/en/legal-and-compliance' };

describe("main's SDK download dialog", () => {
  it("names Anthropic's Claude Agent SDK, the version, the size and Anthropic's terms", () => {
    const t = sdkDownloadText(info);
    expect(t.message).toBe("Download Anthropic's Claude Agent SDK?");
    expect(t.detail).toContain('version 0.3.335');
    expect(t.detail).toContain('about 5 MB');
    expect(t.detail).toContain("Anthropic's terms: https://code.claude.com/docs/en/legal-and-compliance");
    expect(t.detail).toContain('npm registry');
    expect(t.buttons).toEqual(['Cancel', 'Download']);
    // The UI's wording rules: no "home" for a project's connection.
    expect(`${t.message} ${t.detail}`).not.toMatch(/\bhome\b/i);
  });

  it('Cancel is the default and the dismiss answer; only Download agrees', async () => {
    showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(confirmSdkDownloadDialog(info)).resolves.toBe(false);
    const options = (showMessageBox.mock.calls[0] as unknown as [Electron.MessageBoxOptions])[0];
    expect(options).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Download'] });
    showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    await expect(confirmSdkDownloadDialog(info)).resolves.toBe(true);
  });
});
