import { afterEach, describe, expect, it } from 'bun:test';
import { pickRecordingFile, RecFileSink, type RecWritable } from '@/media/rec-file';

// A fake file: `committed` is what the real file holds (only updated on close,
// like the browser's swap file), `log` is every call in order.
function makeFile(opts: { failWriteAt?: number } = {}) {
  const log: string[] = [];
  let committed = 0;
  let writes = 0;
  const createWritable = async (o?: { keepExistingData?: boolean }): Promise<RecWritable> => {
    log.push(o?.keepExistingData ? 'reopen' : 'open');
    let size = o?.keepExistingData ? committed : 0;
    return {
      async write(data) {
        if (data instanceof Blob) {
          if (++writes === opts.failWriteAt) throw new Error('disk full');
          // Slow writes: later chunks must still wait their turn.
          await new Promise((r) => setTimeout(r, 1));
          size += data.size;
          log.push(`write ${data.size}`);
        } else {
          log.push(`seek ${data.position}`);
        }
      },
      async close() {
        committed = size;
        log.push('close');
      },
    };
  };
  return { log, handle: { createWritable }, committed: () => committed };
}

const blob = (n: number) => new Blob(['x'.repeat(n)]);

describe('RecFileSink', () => {
  it('writes chunks in order and commits them on close', async () => {
    const file = makeFile();
    const sink = new RecFileSink(file.handle, await file.handle.createWritable());
    sink.write(blob(3));
    sink.write(blob(5));
    await sink.close();
    expect(file.log).toEqual(['open', 'write 3', 'write 5', 'close']);
    expect(file.committed()).toBe(8);
  });

  it('checkpoint commits what is written, then appends after it', async () => {
    const file = makeFile();
    const sink = new RecFileSink(file.handle, await file.handle.createWritable());
    sink.write(blob(3));
    sink.checkpoint();
    sink.write(blob(5));
    await sink.close();
    expect(file.log).toEqual(['open', 'write 3', 'close', 'reopen', 'seek 3', 'write 5', 'close']);
    expect(file.committed()).toBe(8);
  });

  it('on a failed write keeps what is on disk, reports once and drops the rest', async () => {
    const file = makeFile({ failWriteAt: 2 });
    const sink = new RecFileSink(file.handle, await file.handle.createWritable());
    const errors: unknown[] = [];
    sink.onError = (e) => errors.push(e);
    sink.write(blob(3));
    sink.write(blob(5));
    sink.write(blob(7));
    await sink.close();
    expect(errors).toHaveLength(1);
    expect(file.log).toEqual(['open', 'write 3', 'close']);
    expect(file.committed()).toBe(3);
  });
});

describe('pickRecordingFile', () => {
  const w = window as unknown as { showSaveFilePicker?: unknown };
  afterEach(() => {
    delete w.showSaveFilePicker;
  });

  it('returns null where the browser has no save picker', async () => {
    expect(await pickRecordingFile('recording-x.webm', 'video/webm')).toBeNull();
  });

  it('opens the picked file for writing', async () => {
    const file = makeFile();
    let asked: any;
    w.showSaveFilePicker = async (o: unknown) => {
      asked = o;
      return file.handle;
    };
    const sink = await pickRecordingFile('recording-x.mp4', 'video/mp4;codecs=avc1,mp4a.40.2');
    expect(sink).toBeInstanceOf(RecFileSink);
    expect(asked.suggestedName).toBe('recording-x.mp4');
    expect(asked.types[0].accept).toEqual({ 'video/mp4': ['.mp4'] });
  });

  it("reports 'cancelled' when the user dismisses the dialog", async () => {
    w.showSaveFilePicker = async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    expect(await pickRecordingFile('recording-x.webm', 'video/webm')).toBe('cancelled');
  });

  it('falls back to in-memory recording when the picker cannot open', async () => {
    w.showSaveFilePicker = async () => {
      throw Object.assign(new Error('no gesture'), { name: 'SecurityError' });
    };
    expect(await pickRecordingFile('recording-x.webm', 'video/webm')).toBeNull();
  });
});
