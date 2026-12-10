// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import HistoryAttachment from './HistoryAttachment.vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('loads near the viewport, allows retry, and shares the loaded image with zoom until it is offscreen', async () => {
  let visibilityChanged!: (visible: boolean) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      visibilityChanged = visible => callback([{ isIntersecting: visible }]);
    }
    observe() {}
    disconnect() {}
  });
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared-image');
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const readAttachment = vi.fn()
    .mockRejectedValueOnce(new Error('Read failed'))
    .mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }));
  const host = document.createElement('div');
  document.body.append(host);
  app = createApp(HistoryAttachment, {
    connected: true, name: 'Image', readAttachment,
    query: { sessionId: 'session', entryId: 'entry', attachmentId: 'image' },
  });
  app.mount(host);
  expect(readAttachment).not.toHaveBeenCalled();

  visibilityChanged(true);
  await vi.waitFor(() => expect(host.querySelector('button')?.textContent).toContain('Retry Image'));
  host.querySelector('button')!.click();
  await vi.waitFor(() => expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:shared-image'));
  host.querySelector('button')!.click();
  await nextTick();
  expect(host.querySelector('dialog img')?.getAttribute('src')).toBe('blob:shared-image');
  expect(readAttachment).toHaveBeenCalledTimes(2);
  expect(createUrl).toHaveBeenCalledTimes(1);

  visibilityChanged(false);
  expect(revokeUrl).not.toHaveBeenCalled();
  host.querySelector('dialog')!.dispatchEvent(new Event('close'));
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:shared-image');
});
