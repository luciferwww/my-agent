// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import ArtifactActions from './ArtifactActions.vue';

it('previews and downloads the same committed image without requesting a temporary URL', async () => {
  const query = { sessionId: 'observer', entryId: 'local-copy', attachmentId: 'snapshot' };
  const url = `/_my_agent/artifact/image.jpg?${new URLSearchParams(query)}`;
  const app = createApp(ArtifactActions, { query, mediaType: 'image/jpeg' });
  const host = document.createElement('div');
  document.body.append(host);
  app.mount(host);
  const button = (text: string) => {
    const match = [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === text);
    if (!match) throw new Error(`Missing button: ${text}`);
    return match;
  };
  try {
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe(`${url}&download=1`);
    expect(host.querySelector('img')).toBeNull();
    button('Preview image').click();
    await vi.waitFor(() => expect(host.querySelector('img')?.getAttribute('src')).toBe(url));
    host.querySelector('img')?.dispatchEvent(new Event('error'));
    await vi.waitFor(() => button('Retry preview'));
    button('Retry preview').click();
    await vi.waitFor(() => expect(host.querySelector('img')?.getAttribute('src')).toBe(url));
    button('Close').click();
    await vi.waitFor(() => expect(host.querySelector('img')).toBeNull());
  } finally {
    app.unmount();
    host.remove();
  }
});
