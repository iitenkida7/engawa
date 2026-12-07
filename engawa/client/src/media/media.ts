import type { NoiseSuppressor } from '@/media/noise';
import {
  BG_PRESETS,
  type BgSpec,
  imagePainter,
  imagePresets,
  isImagePresetChoice,
  isProcessingChoice,
  loadImage,
  VBG_BLUR,
  VBG_CUSTOM,
  VBG_OFF,
  VirtualBackground,
} from '@/media/vbg';
import { CAM_FPS, SCREEN_CAPTURE_CONSTRAINTS } from '@/rtc/cam-bitrate';

type MediaListener = () => void;

// localStorage key + parser for the noise-suppression preference. Default on:
// only an explicit '0' disables it, so first-time users get denoising without
// opting in.
export const NOISE_STORAGE_KEY = 'engawa-noise';
export function parseNoiseSetting(stored: string | null): boolean {
  return stored !== '0';
}

// localStorage keys for the picked input devices (#321). A deviceId is stable
// per browser profile, so remembering it keeps "my USB headset / external cam"
// selected across logins. A device that has since vanished is dropped on the
// first acquisition (getUserMediaFor) and forgotten here too.
export const MIC_DEVICE_STORAGE_KEY = 'engawa-mic-device';
export const CAM_DEVICE_STORAGE_KEY = 'engawa-cam-device';

function readStoredDevice(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; /* private-mode storage errors: fall back to the default device */
  }
}

// Whether a getUserMedia rejection means the pinned device is gone (unplugged
// headset / camera): `deviceId: { exact }` then fails with OverconstrainedError,
// or NotFoundError on some browsers. Such a failure is retried on the browser
// default instead of leaving the toggle permanently broken (issue #200).
export function isMissingDeviceError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'OverconstrainedError' || name === 'NotFoundError';
}

export class MediaManager {
  micStream: MediaStream | null = null;
  camStream: MediaStream | null = null;
  screenStream: MediaStream | null = null;
  // Currently selected input devices (null = browser default), restored from the
  // last session. Always change them through setSelectedDevice so the choice is
  // persisted.
  selectedMicId: string | null = readStoredDevice(MIC_DEVICE_STORAGE_KEY);
  selectedCamId: string | null = readStoredDevice(CAM_DEVICE_STORAGE_KEY);
  // Virtual background: the active choice ('off'/'blur'/preset id/'custom') and
  // the user-uploaded image (dataURL + decoded element) for the 'custom' choice.
  bgChoice: string = VBG_OFF;
  customBgDataUrl: string | null = null;
  private customImg: HTMLImageElement | null = null;
  // Decoded bundled image-preset backgrounds (#233), cached by choice id.
  private presetImgs = new Map<string, HTMLImageElement>();
  // While a background is active, camStream is the processed (canvas) stream and
  // these hold the underlying capture + processor for teardown.
  private vbg: VirtualBackground | null = null;
  private rawCam: MediaStream | null = null;
  // Mic noise suppression. When on, micStream is the RNNoise-processed stream and
  // these hold the underlying capture + processor for teardown (mirrors vbg/rawCam).
  // Default on; toggled via setNoiseSuppression, applied on the next enableMic.
  noiseSuppression = true;
  private noiseSuppressor: NoiseSuppressor | null = null;
  private rawMic: MediaStream | null = null;
  // In-flight acquisitions, per kind. The permission prompt / hardware warm-up
  // doesn't block page clicks, so without these a double-click on a toggle would
  // run two concurrent getUserMedia/getDisplayMedia calls — the second overwrites
  // the first, whose live track then leaks (camera LED stays on, stale track keeps
  // publishing). A pending call is shared instead of started twice.
  private micPending: Promise<MediaStream> | null = null;
  private camPending: Promise<MediaStream> | null = null;
  private screenPending: Promise<MediaStream> | null = null;
  private listeners = new Set<MediaListener>();
  // Notified when the screen share ends on its own (OS/browser "stop sharing"),
  // with the just-stopped stream. Lets the owner run the same teardown as the
  // toolbar stop button instead of only the generic `emit()` listeners.
  private screenEndedHandler: ((old: MediaStream) => void) | null = null;
  // Notified when a live mic/cam capture ends on its own (device unplugged,
  // Bluetooth headset dropped, OS revoked access — issue #200), with the kind
  // and the just-stopped stream, so the owner can run the button's OFF teardown.
  private deviceEndedHandler:
    | ((kind: 'mic' | 'cam', old: MediaStream, wasLive: boolean) => void)
    | null = null;

  // Pick an input device (null = browser default) and remember it for next login.
  setSelectedDevice(kind: 'mic' | 'cam', deviceId: string | null) {
    if (kind === 'mic') this.selectedMicId = deviceId;
    else this.selectedCamId = deviceId;
    const key = kind === 'mic' ? MIC_DEVICE_STORAGE_KEY : CAM_DEVICE_STORAGE_KEY;
    try {
      if (deviceId) localStorage.setItem(key, deviceId);
      else localStorage.removeItem(key);
    } catch {
      /* ignore private-mode storage errors */
    }
  }

  on(fn: MediaListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    // Re-apply the push-to-talk gate: every path that (re)creates micStream
    // ends here, so a fresh capture never leaks audio while the gate is closed.
    this.applyMicGate();
    for (const fn of this.listeners) fn();
  }

  // Push-to-talk gate. false keeps the mic capture alive but silent (tracks
  // disabled — no getUserMedia round trip when the key is pressed); true is the
  // normal always-transmitting state.
  private micTransmit = true;
  setMicTransmit(on: boolean) {
    this.micTransmit = on;
    this.applyMicGate();
  }
  get micTransmitting() {
    return this.micTransmit;
  }
  private applyMicGate() {
    if (!this.micStream) return;
    const on = this.micTransmit && !this.micMuted;
    for (const track of this.micStream.getAudioTracks()) track.enabled = on;
  }

  // Mic OFF during a call keeps the capture open and only silences it (tracks
  // disabled; the owner also unpublishes it, so nothing is sent). Re-opening a
  // capture with echo cancellation makes the browser/OS rebuild its audio I/O
  // (and flips a Bluetooth headset from A2DP to HFP), which briefly cuts the
  // remote voices we're playing. Holding the capture makes ON instant and
  // glitch-free; disableMic() releases the device (the owner does so as soon
  // as nobody is left in the call).
  private micMuted = false;
  muteMic() {
    if (!this.micStream || this.micMuted) return;
    this.micMuted = true;
    this.emit();
  }
  // Unmute a held capture; null when there is none (call enableMic() instead).
  unmuteMic(): MediaStream | null {
    if (!this.micStream) return null;
    if (this.micMuted) {
      this.micMuted = false;
      this.emit();
    }
    return this.micStream;
  }

  // Register the handler for an externally-ended screen share (see above).
  onScreenEnded(handler: (old: MediaStream) => void) {
    this.screenEndedHandler = handler;
  }

  // Register the handler for a mic/cam that ended on its own (see above).
  onDeviceEnded(handler: (kind: 'mic' | 'cam', old: MediaStream, wasLive: boolean) => void) {
    this.deviceEndedHandler = handler;
  }

  // Acquire from the selected device, falling back to the browser default when
  // that device has vanished (issue #200). The selection is cleared on fallback
  // so the device menu and later acquisitions follow the default too.
  private async getUserMediaFor(
    kind: 'mic' | 'cam',
    build: (deviceId: string | null) => MediaStreamConstraints,
  ): Promise<MediaStream> {
    const selected = kind === 'mic' ? this.selectedMicId : this.selectedCamId;
    try {
      return await navigator.mediaDevices.getUserMedia(build(selected));
    } catch (e) {
      if (!selected || !isMissingDeviceError(e)) throw e;
      console.warn(`[media] selected ${kind} device unavailable, using the default`, e);
      this.setSelectedDevice(kind, null);
      return navigator.mediaDevices.getUserMedia(build(null));
    }
  }

  // Watch a raw capture for the device going away. Processed streams (noise
  // suppression / virtual background) don't end when the device does, so the
  // raw capture is what we watch. stop() never fires 'ended', so our own
  // disable / device-switch paths can't trigger this; the identity check just
  // ignores a late event from a capture that is no longer current.
  private watchDeviceEnd(kind: 'mic' | 'cam', raw: MediaStream) {
    for (const track of raw.getTracks()) {
      track.addEventListener('ended', () => {
        const current =
          kind === 'mic' ? (this.rawMic ?? this.micStream) : (this.rawCam ?? this.camStream);
        if (current !== raw) return;
        // A muted held mic was already off as far as the user and peers know.
        const wasLive = kind === 'cam' || this.micOn;
        const old = kind === 'mic' ? this.disableMic() : this.disableCam();
        if (old) this.deviceEndedHandler?.(kind, old, wasLive);
      });
    }
  }

  get micOn() {
    return !!this.micStream && !this.micMuted;
  }
  // The mic stream to publish: null while off or muted-but-held.
  get liveMicStream(): MediaStream | null {
    return this.micMuted ? null : this.micStream;
  }
  get camOn() {
    return !!this.camStream;
  }
  get screenOn() {
    return !!this.screenStream;
  }

  // Enumerate available audio/video input devices. Labels are only populated
  // after the user has granted permission for that kind of device at least
  // once, so callers should refresh the list after enabling mic/cam.
  async listMics(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }
  async listCams(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput');
  }

  async enableMic() {
    if (this.micStream) return this.micStream;
    if (this.micPending) return this.micPending;
    this.micPending = (async () => {
      const raw = await this.getUserMediaFor('mic', (deviceId) => ({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          // Hint to the audio capture stack to keep its buffer short.
          // Chrome respects this; Firefox/Safari currently ignore it but it
          // does no harm.
          latency: { ideal: 0.01 },
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        } as MediaTrackConstraints,
      }));
      this.watchDeviceEnd('mic', raw);

      // Suppression off, or no Web Audio (e.g. under test) → send the raw mic.
      if (!this.noiseSuppression || typeof AudioContext === 'undefined') {
        this.micStream = raw;
        this.emit();
        return raw;
      }

      // On → run the mic through RNNoise; on any failure (WASM/worklet
      // unavailable) fall back to the raw mic so audio still works. Imported
      // dynamically so the WASM only downloads when suppression is actually used
      // — and so the test bundle never has to resolve the ?url asset imports.
      try {
        const { NoiseSuppressor } = await import('@/media/noise');
        const ns = new NoiseSuppressor(raw);
        const processed = await ns.start();
        this.noiseSuppressor = ns;
        this.rawMic = raw;
        this.micStream = processed;
        this.emit();
        return processed;
      } catch (e) {
        console.warn('noise suppression unavailable, using raw mic', e);
        this.noiseSuppressor = null;
        this.rawMic = null;
        this.micStream = raw;
        this.emit();
        return raw;
      }
    })().finally(() => {
      this.micPending = null;
    });
    return this.micPending;
  }
  disableMic() {
    const old = this.micStream;
    this.micMuted = false;
    if (this.noiseSuppressor) {
      this.noiseSuppressor.stop();
      this.noiseSuppressor = null;
    }
    if (this.rawMic) {
      for (const t of this.rawMic.getTracks()) t.stop();
      this.rawMic = null;
    }
    if (old) {
      for (const t of old.getTracks()) t.stop();
      this.micStream = null;
      this.emit();
    }
    return old;
  }

  // Set whether the mic runs through noise suppression. Applied on the next
  // enableMic(); when toggled while the mic is live the toolbar re-acquires it
  // to insert/remove the processor in place.
  setNoiseSuppression(on: boolean) {
    this.noiseSuppression = on;
  }

  async enableCam() {
    if (this.camStream) return this.camStream;
    if (this.camPending) return this.camPending;
    this.camPending = (async () => {
      const raw = await this.getUserMediaFor('cam', (deviceId) => ({
        video: {
          // Capture at 540p: a clear step up from the old 320x240 (crisp enough
          // when a tile is enlarged) without the CPU/bandwidth cost of full 720p,
          // which overwhelmed 5-person mesh calls (#235). Send bitrate is further
          // bounded by the cam-bitrate throttle / SFU simulcast ladder.
          width: { ideal: 960 },
          height: { ideal: 540 },
          // Capture at the rate we send (CAM_FPS): frames above it would only
          // be captured, segmented and handed to the encoder to be dropped.
          frameRate: { ideal: CAM_FPS, max: CAM_FPS },
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        },
      }));
      this.watchDeviceEnd('cam', raw);
      for (const t of raw.getVideoTracks()) {
        // Tell encoders to optimize for motion (low-latency over crisp text).
        t.contentHint = 'motion';
      }

      // Background off → use the raw stream directly (zero added cost).
      if (!isProcessingChoice(this.bgChoice)) {
        this.camStream = raw;
        this.emit();
        return raw;
      }

      // Background on → process through VirtualBackground; on any failure
      // (model/WASM unavailable, no WebGL) fall back to the raw camera so the
      // camera still works.
      await this.ensureBgImage();
      try {
        const vbg = new VirtualBackground(raw, this.buildBgSpec());
        const processed = await vbg.start();
        this.vbg = vbg;
        this.rawCam = raw;
        this.camStream = processed;
      } catch (e) {
        console.warn('virtual background unavailable, using raw camera', e);
        this.vbg = null;
        this.rawCam = null;
        this.camStream = raw;
      }
      this.emit();
      return this.camStream;
    })().finally(() => {
      this.camPending = null;
    });
    return this.camPending;
  }
  disableCam() {
    const old = this.camStream;
    if (this.vbg) {
      this.vbg.stop();
      this.vbg = null;
    }
    if (this.rawCam) {
      for (const t of this.rawCam.getTracks()) t.stop();
      this.rawCam = null;
    }
    if (old) {
      for (const t of old.getTracks()) t.stop();
      this.camStream = null;
      this.emit();
    }
    return old;
  }

  // ---- Virtual background ----
  // True while a processor is actively running (i.e. a live background can be
  // updated without re-acquiring the camera).
  get bgActive() {
    return !!this.vbg;
  }

  setBgChoice(choice: string) {
    this.bgChoice = choice;
  }

  // Store the uploaded image (dataURL) and decode it for painting. Pass null to
  // clear. Awaitable so callers can guarantee it's ready before applying.
  async setCustomBgImage(dataUrl: string | null) {
    this.customBgDataUrl = dataUrl;
    this.customImg = null;
    if (dataUrl) this.customImg = await loadImage(dataUrl);
  }

  private async ensureCustomImg() {
    if (this.customBgDataUrl && !this.customImg) {
      try {
        this.customImg = await loadImage(this.customBgDataUrl);
      } catch {
        this.customImg = null;
      }
    }
  }

  // Load whatever image the current choice needs (uploaded custom or a bundled
  // image preset) so buildBgSpec can paint it. Safe to call repeatedly. Public so
  // the toolbar can await it before an in-place updateBackground (#233).
  async ensureBgImage() {
    if (this.bgChoice === VBG_CUSTOM) {
      await this.ensureCustomImg();
      return;
    }
    if (isImagePresetChoice(this.bgChoice) && !this.presetImgs.has(this.bgChoice)) {
      const p = imagePresets().find((x) => x.id === this.bgChoice);
      if (p) {
        try {
          this.presetImgs.set(this.bgChoice, await loadImage(p.url));
        } catch {
          /* leave unset → buildBgSpec falls back to blur */
        }
      }
    }
  }

  private buildBgSpec(): BgSpec {
    if (this.bgChoice === VBG_BLUR) return { kind: 'blur' };
    const preset = BG_PRESETS.find((p) => p.id === this.bgChoice);
    if (preset) return { kind: 'image', paint: preset.paint };
    if (this.bgChoice === VBG_CUSTOM && this.customImg) {
      return { kind: 'image', paint: imagePainter(this.customImg) };
    }
    const presetImg = this.presetImgs.get(this.bgChoice);
    if (presetImg) return { kind: 'image', paint: imagePainter(presetImg) };
    return { kind: 'blur' }; // safe fallback (e.g. image chosen but not yet loaded)
  }

  // Update the running background in place (no track swap). Caller is
  // responsible for re-acquiring the camera when crossing the on/off boundary.
  updateBackground() {
    if (this.vbg) this.vbg.setSpec(this.buildBgSpec());
  }

  async enableScreen() {
    if (this.screenStream) return this.screenStream;
    if (this.screenPending) return this.screenPending;
    this.screenPending = (async () => {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: SCREEN_CAPTURE_CONSTRAINTS,
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      if (track) {
        // Tell encoders to optimize for crisp text/UI rather than low bitrate.
        track.contentHint = 'detail';
        // OS/browser "stop sharing": stop the stream, then notify so the owner
        // can run the full teardown (remove from peers, clear the stage, drop the
        // sharing flag) — the same path as the toolbar stop button. track.stop()
        // does not re-fire 'ended', so this can't loop.
        track.addEventListener('ended', () => {
          const old = this.disableScreen();
          if (old) this.screenEndedHandler?.(old);
        });
      }
      this.screenStream = stream;
      this.emit();
      return stream;
    })().finally(() => {
      this.screenPending = null;
    });
    return this.screenPending;
  }
  disableScreen() {
    const old = this.screenStream;
    if (old) {
      for (const t of old.getTracks()) t.stop();
      this.screenStream = null;
      this.emit();
    }
    return old;
  }
}
