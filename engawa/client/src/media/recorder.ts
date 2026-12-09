// Client-side recording of all audio streams (local mic + remote mics)
// plus an optional video source (cam/screen).
//
// Prefers MP4 (supported on Safari, Chrome 128+), falls back to WebM.
//
// Where the data goes: given a RecFileSink (Chrome / Edge) each one-second
// chunk is written straight to the file the user picked, so memory stays flat
// however long the recording runs. Without one the chunks are kept in memory
// and downloaded as a single file at stop.

import { t } from '@/core/i18n';
import type { RecFileSink } from '@/media/rec-file';

type RecorderListener = () => void;

function pickMimeType(): string {
  for (const mime of [
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'audio/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'audio/webm;codecs=opus',
    'audio/webm',
  ]) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

function fileExtension(mime: string): string {
  if (mime.startsWith('video/mp4') || mime.startsWith('audio/mp4')) return 'mp4';
  return 'webm';
}

export class RecorderManager {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private sink: RecFileSink | null = null;
  private mixCtx: AudioContext | null = null;
  private mixDest: MediaStreamAudioDestinationNode | null = null;
  private sources: Map<string, MediaStreamAudioSourceNode> = new Map();
  private combinedStream: MediaStream | null = null;
  private mimeType = '';
  // Wall-clock start of the current recording (0 when idle), for the on-screen
  // elapsed-time indicator (issue #315).
  private startedAtMs = 0;

  private listeners = new Set<RecorderListener>();
  on(fn: RecorderListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const fn of this.listeners) fn();
  }

  get recording() {
    return this.recorder?.state === 'recording';
  }

  // When the current recording started (Date.now() ms), or 0 when not recording.
  get startedAt() {
    return this.recording ? this.startedAtMs : 0;
  }

  get format() {
    return fileExtension(this.mimeType);
  }

  // The container this browser will record, and a timestamped file name for
  // it. Known before start() so a save dialog can be shown first.
  static mimeType() {
    return pickMimeType();
  }
  static fileName(mime: string, suffix = '') {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return `recording-${ts}${suffix}.${fileExtension(mime)}`;
  }

  // Start recording. Pass all audio streams to mix, and an optional video
  // stream (cam or canvas capture) to include as the video track. With `sink`
  // the recording is streamed to that file instead of being held in memory.
  start(audioStreams: MediaStream[], videoStream?: MediaStream, sink?: RecFileSink) {
    if (this.recorder) return;

    this.mimeType = pickMimeType();
    if (!this.mimeType) {
      alert(t('recorder.unsupported'));
      return;
    }

    // Mix all audio into a single destination. A context created outside a
    // direct user gesture can start 'suspended', which yields a silent
    // destination track; resume it so the mixed audio actually flows.
    this.mixCtx = new AudioContext();
    if (this.mixCtx.state === 'suspended') void this.mixCtx.resume();
    this.mixDest = this.mixCtx.createMediaStreamDestination();

    for (const stream of audioStreams) {
      this.addAudioStream(stream);
    }

    // Build combined stream: mixed audio + optional video
    const tracks: MediaStreamTrack[] = [...this.mixDest.stream.getAudioTracks()];
    if (videoStream) {
      for (const t of videoStream.getVideoTracks()) tracks.push(t);
    }

    this.combinedStream = new MediaStream(tracks);
    this.chunks = [];
    this.sink = sink ?? null;
    if (sink) {
      // Disk full, file removed, ...: what was written is kept; stop here
      // rather than keep "recording" into nothing.
      sink.onError = (err) => {
        console.warn('[recorder] writing the recording failed', err);
        this.stop();
        alert(t('recorder.writeFailed'));
      };
    }

    // The default video bitrate is conservative (~2.5 Mbps) and looks soft for
    // a full-viewport scene that includes a screenshare; bump it so text stays
    // legible. Audio gets a comfortable music-grade rate.
    this.recorder = new MediaRecorder(this.combinedStream, {
      mimeType: this.mimeType,
      videoBitsPerSecond: 6_000_000,
      audioBitsPerSecond: 128_000,
    });
    this.recorder.ondataavailable = (e) => {
      if (e.data.size === 0) return;
      if (this.sink) this.sink.write(e.data);
      else this.chunks.push(e.data);
    };
    // onstop covers BOTH an explicit stop() and a spontaneous stop (encoder
    // error, out of storage, all tracks ending): save the partial recording and
    // reclaim state so a new recording can start (previously a spontaneous stop
    // left recorder non-null and mixCtx open, so start() no-op'd forever and the
    // AudioContext leaked).
    this.recorder.onstop = () => {
      if (this.sink) void this.sink.close();
      else this.save();
      this.teardown();
    };
    // A fatal recorder error fires 'error' then (per spec) 'stop'. Log it and
    // tear down here too, in case a browser doesn't follow with 'stop'.
    this.recorder.onerror = (e) => {
      console.warn('[recorder] error', (e as Event & { error?: unknown }).error ?? e);
      this.teardown();
    };
    this.recorder.start(1000); // collect data every second
    this.startedAtMs = Date.now();
    this.emit();
  }

  // Add a new audio stream to the mix while recording (e.g. when a new
  // remote user connects mid-recording).
  addAudioStream(stream: MediaStream) {
    if (!this.mixCtx || !this.mixDest) return;
    if (this.sources.has(stream.id)) return;
    // A source node requires at least one audio track; a video-only stream
    // would otherwise throw.
    if (stream.getAudioTracks().length === 0) return;
    const src = this.mixCtx.createMediaStreamSource(stream);
    src.connect(this.mixDest);
    this.sources.set(stream.id, src);
  }

  // Remove an audio stream from the mix (e.g. remote user disconnected).
  removeAudioStream(streamId: string) {
    const src = this.sources.get(streamId);
    if (src) {
      src.disconnect();
      this.sources.delete(streamId);
    }
  }

  stop() {
    const rec = this.recorder;
    if (!rec) return;
    if (rec.state === 'recording') {
      // Fires a final ondataavailable, then onstop → save() + teardown().
      rec.stop();
    } else {
      // Already stopped on its own (and onstop may have been missed): reclaim
      // state directly so recording can be restarted.
      this.teardown();
    }
  }

  // Idempotent teardown of the audio mix + recorder state. Safe to call more than
  // once (e.g. onerror then onstop): a second call finds the sources/context
  // already cleared.
  private teardown() {
    for (const src of this.sources.values()) src.disconnect();
    this.sources.clear();
    if (this.mixCtx) {
      void this.mixCtx.close();
      this.mixCtx = null;
      this.mixDest = null;
    }
    this.combinedStream = null;
    this.recorder = null;
    this.sink = null;
    this.startedAtMs = 0;
    this.emit();
  }

  // Emergency save while the page is being closed (issue #315). Recording is
  // in-browser, so a tab closed without pressing stop used to lose everything.
  // Called from the beforeunload handler: the chunks collected so far (one per
  // second) are already in memory, so a file can be built and the download
  // started SYNCHRONOUSLY there, which Chromium honours (a download started
  // from pagehide/unload is not). Nothing is stopped or cleared: if the user
  // cancels the "leave site?" prompt the recording simply continues and stop
  // later saves the full file; the partial one is a harmless extra. Returns
  // whether a file was written.
  //
  // When streaming to a file there is nothing to download: the data is already
  // on disk, but only committed to the chosen file once the stream is closed,
  // so close it now and reopen it in case the user stays.
  saveSnapshot(): boolean {
    if (!this.recording) return false;
    if (this.sink) {
      this.sink.checkpoint();
      return true;
    }
    if (this.chunks.length === 0) return false;
    this.download(this.chunks, '-autosave');
    return true;
  }

  private save() {
    if (this.chunks.length === 0) return;
    this.download(this.chunks);
    this.chunks = [];
  }

  // Build one file from `chunks` and trigger a browser download of it.
  // Concatenating MediaRecorder timeslice chunks yields a valid file, so both
  // the final save and a mid-recording snapshot go through here.
  private download(chunks: Blob[], suffix = '') {
    const blob = new Blob(chunks, { type: this.mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = RecorderManager.fileName(this.mimeType, suffix);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }
}
