import { ATTACHMENT_RAW_MAX_BYTES, SUPPORTED_IMAGE_MIME, base64DecodedSize } from '../attachments';

export interface AttachmentReadQuery {
  sessionId: string;
  entryId: string;
  attachmentId: string;
}

export type ReadAttachment = (query: AttachmentReadQuery, signal: AbortSignal) => Promise<Blob>;

export class AttachmentReads {
  private tail: Promise<void> = Promise.resolve();
  private nextId = 0;
  private generation = 0;
  private pending?: {
    requestId: string;
    query: AttachmentReadQuery;
    finish: (error: Error | null, blob?: Blob) => void;
  };

  constructor(private readonly send: (payload: unknown) => void) {}

  read(query: AttachmentReadQuery, signal: AbortSignal): Promise<Blob> {
    const generation = this.generation;
    // The server accepts only one in-flight read per connection.
    const task = this.tail.then(() => {
      signal.throwIfAborted();
      if (generation !== this.generation) throw new Error('Attachment connection changed.');
      return new Promise<Blob>((resolve, reject) => {
        const requestId = `attachment-${++this.nextId}`;
        const finish = (error: Error | null, blob?: Blob) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (error) reject(error);
          else if (blob) resolve(blob);
          else reject(new Error('Attachment response contained no image.'));
        };
        const timer = setTimeout(() => finish(new Error('Attachment request timed out.')), 15_000);
        this.pending = { requestId, query, finish };
        try {
          this.send({ type: 'get_session_attachment', requestId, ...query });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  receive(message: Record<string, unknown>): void {
    const pending = this.pending;
    if (!pending || pending.requestId !== message.requestId || pending.query.sessionId !== message.sessionId) return;
    if (message.type === 'session_attachment_error') {
      pending.finish(new Error(typeof message.message === 'string' ? message.message : 'Attachment request failed.'));
      return;
    }
    const { entryId, attachmentId, mediaType, data } = message;
    if (entryId !== pending.query.entryId || attachmentId !== pending.query.attachmentId
      || typeof mediaType !== 'string' || !SUPPORTED_IMAGE_MIME.has(mediaType)
      || typeof data !== 'string' || !data || base64DecodedSize(data) > ATTACHMENT_RAW_MAX_BYTES) {
      pending.finish(new Error('Invalid attachment response.'));
      return;
    }
    try {
      const decoded = atob(data);
      const bytes = new Uint8Array(decoded.length);
      for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
      pending.finish(null, new Blob([bytes], { type: mediaType }));
    } catch (error) {
      pending.finish(new Error('Invalid attachment data.', { cause: error }));
    }
  }

  interrupt(): void {
    this.generation++;
    this.pending?.finish(new Error('Attachment connection closed.'));
  }
}
