import { expect, it, vi } from 'vitest';
import { AttachmentReads } from './attachment-reads';

it('serializes reads, correlates the response, and never sends a cancelled queued read', async () => {
  const send = vi.fn();
  const reads = new AttachmentReads(send);
  const query = { sessionId: 'observer', entryId: 'entry', attachmentId: 'image' };
  const first = reads.read(query, new AbortController().signal);
  const cancel = new AbortController();
  const skipped = reads.read({ ...query, attachmentId: 'offscreen' }, cancel.signal);
  const cancelled = expect(skipped).rejects.toHaveProperty('name', 'AbortError');
  cancel.abort();
  await Promise.resolve();
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith({ type: 'get_session_attachment', requestId: 'attachment-1', ...query });
  const response = {
    type: 'session_attachment', requestId: 'attachment-1', ...query, mediaType: 'image/png', data: 'aGk=',
  };
  reads.receive({ ...response, sessionId: 'different-observer' });
  reads.receive(response);
  expect(await (await first).text()).toBe('hi');
  await cancelled;
  expect(send).toHaveBeenCalledOnce();
});
