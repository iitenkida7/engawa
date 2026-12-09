// Streams a recording straight to a file on disk (File System Access API,
// Chrome / Edge desktop), so a long recording no longer piles up in tab memory.
//
// The browser writes to a hidden swap file and only moves it onto the chosen
// file when the stream is CLOSED; an unclosed stream is discarded. Hence
// checkpoint(): close now (committing everything so far) and reopen to keep
// appending. It is used when the tab is about to close.

type WriteParams = Blob | { type: 'seek'; position: number };

export interface RecWritable {
  write(data: WriteParams): Promise<void>;
  close(): Promise<void>;
}

export interface RecFileHandle {
  createWritable(opts?: { keepExistingData?: boolean }): Promise<RecWritable>;
}

type SaveFilePicker = (opts: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<RecFileHandle>;

export class RecFileSink {
  // Every operation is appended to this chain, so chunks land in order even
  // though each write is async.
  private chain: Promise<void> = Promise.resolve();
  private bytes = 0;
  private failed = false;
  // Called once, on the first failed write (disk full, file removed, ...).
  onError: ((err: unknown) => void) | null = null;

  constructor(
    private handle: RecFileHandle,
    private writable: RecWritable,
  ) {}

  private enqueue(op: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.failed) return;
      try {
        await op();
      } catch (err) {
        this.failed = true;
        // Keep what is already on disk rather than losing the swap file.
        await this.writable.close().catch(() => {});
        this.onError?.(err);
      }
    });
    return this.chain;
  }

  write(chunk: Blob) {
    void this.enqueue(async () => {
      await this.writable.write(chunk);
      this.bytes += chunk.size;
    });
  }

  // Commit everything written so far to the real file, then keep recording.
  checkpoint() {
    void this.enqueue(async () => {
      await this.writable.close();
      this.writable = await this.handle.createWritable({ keepExistingData: true });
      await this.writable.write({ type: 'seek', position: this.bytes });
    });
  }

  close(): Promise<void> {
    return this.enqueue(() => this.writable.close());
  }
}

// Ask where to save the recording. Must be called from a user gesture.
//   RecFileSink  the file to stream into
//   null         no file streaming here (unsupported browser, or the picker
//                could not open): record in memory and download at stop
//   'cancelled'  the user dismissed the dialog: don't start recording
export async function pickRecordingFile(
  suggestedName: string,
  mimeType: string,
): Promise<RecFileSink | null | 'cancelled'> {
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (!picker) return null;
  const ext = suggestedName.slice(suggestedName.lastIndexOf('.'));
  try {
    const handle = await picker({
      suggestedName,
      types: [{ description: 'Video', accept: { [mimeType.split(';')[0]]: [ext] } }],
    });
    return new RecFileSink(handle, await handle.createWritable());
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') return 'cancelled';
    console.warn('[recorder] cannot save to a file, recording in memory', err);
    return null;
  }
}
