// Speaker-aware camera + peer-count-aware screen send policy.
//
// engawa is a pure P2P mesh: each client sends its camera/screen separately to
// every proximity peer, so a crowded room makes uplink/CPU grow with the peer
// count. To keep the mesh within its limits without touching the
// no-media-through-the-server design we throttle our *own* send streams in big
// groups:
//   - camera: while we are not the current (or recent) speaker we drop the
//     bitrate AND the framerate/resolution — a quiet thumbnail rarely needs a
//     sharp, smooth picture, and lowering fps/resolution cuts encode CPU too.
//   - screen: a single 3 Mbps share to N peers is the biggest uplink hog
//     (3 Mbps × N), so in big groups we drop the ceiling (peer-count only — a
//     screen share has no "speaker" notion).
// The policy math is pure here so it can be unit-tested without WebRTC;
// webrtc.ts applies it via RTCRtpSender.setParameters (seamless, no renegotiation).

// At or below this many proximity peers the throttle never kicks in: small
// groups always get the high quality. At this count or above, camera speakers
// keep the high rate (quiet users drop) and screen shares drop unconditionally.
export const CAM_THROTTLE_MIN_PEERS = 3;

// Camera send-bitrate ceilings (bps). These mirror the encoder's *maximum*; the
// real rate still adapts down to the available bandwidth. Tuned for the 540p
// capture (#235): enough for a sharp speaker without flooding a 5-person mesh
// (4×1.0Mbps ≈ 4Mbps worst case vs ~6Mbps before); the quiet ceiling stays
// modest since that layer is also downscaled to half resolution.
export const CAM_BITRATE_SPEAKING = 1_000_000;
export const CAM_BITRATE_QUIET = 250_000;

// Camera framerate: 15fps everywhere — the capture (media.ts), the virtual
// background (vbg.ts), every SFU layer and the mesh sender. A talking head reads
// smoothly at 15, and capturing at the rate we actually send halves the camera
// pipeline (capture, background segmentation, encoder input) compared with
// capturing 30 and dropping every other frame.
export const CAM_FPS = 15;

// Camera resolution-downscale ceilings. The quiet (throttled) state halves each
// spatial dimension.
export const CAM_SCALE_SPEAKING = 1;
export const CAM_SCALE_QUIET = 2;

// Screen-share is the mesh scaling wall: it must reach every one of the N-1
// peers, so the sharer encodes it N-1 times and that encode cost is what
// saturates the CPU past ~10 peers (measured: FHD VP9 ~55ms/frame; fps alone
// can't fix it — the per-frame cost must drop). We tier the screen encoding by
// peer count, all via seamless setParameters (no renegotiation):
//   - <3 peers (small): full 3 Mbps / 15fps / FHD.
//   - 3-7 peers (mid): drop the bitrate ceiling (3 Mbps × N is the biggest
//     uplink hog) but keep FHD/15fps so text stays crisp.
//   - >=8 peers (large): also drop framerate and downscale to 720p-class — this
//     cuts the per-frame encode cost (~pixels × fps) enough to keep a big
//     cluster afloat, at the cost of some text sharpness.
export const SCREEN_LARGE_MIN_PEERS = 8;

// Screen send-bitrate ceilings (bps). High is the unconstrained share quality;
// throttled keeps the per-peer × N uplink bounded once the group grows.
export const SCREEN_BITRATE_HIGH = 3_000_000;
export const SCREEN_BITRATE_THROTTLED = 1_500_000;

// Screen framerate ceilings. Screen content is mostly static, so 15fps is
// barely noticeable; large clusters drop further to claw back encode CPU.
export const SCREEN_FPS_DEFAULT = 15;
export const SCREEN_FPS_LARGE = 10;

// Longest-edge resolution caps. Encode cost ~scales with pixel count, so
// capping the longer encoded edge bounds per-frame cost. FHD tames 4K/ultrawide
// while keeping text legible; 720p-class is the large-cluster fallback.
export const SCREEN_LONG_EDGE_DEFAULT = 1920;
export const SCREEN_LONG_EDGE_LARGE = 1280;

// getDisplayMedia video constraints: capture no larger / faster than any send
// path ever encodes (the small-group tier above is the ceiling for both mesh and
// SFU). Capturing a Retina/5K display natively at up to 60fps and downscaling
// every frame in the encoder cost CPU for pixels and frames nobody receives;
// the browser scales at capture time far more cheaply. Both edges are capped at
// the long-edge limit so the aspect ratio (portrait, ultrawide) is preserved.
export const SCREEN_CAPTURE_CONSTRAINTS: MediaTrackConstraints = {
  width: { max: SCREEN_LONG_EDGE_DEFAULT },
  height: { max: SCREEN_LONG_EDGE_DEFAULT },
  frameRate: { ideal: SCREEN_FPS_DEFAULT, max: SCREEN_FPS_DEFAULT },
};

// The full per-sender encoding ceiling for a screen-share track. Mirrors
// CamEncoding, except the resolution is expressed as a longest-edge cap
// (maxLongEdge) that webrtc.ts turns into scaleResolutionDownBy using the live
// capture size (computeScreenScale).
export type ScreenEncoding = {
  maxBitrate: number;
  maxFramerate: number;
  maxLongEdge: number;
};

// Pure: the screen-share encoding ceiling for the given peer count. See the
// tier comment above SCREEN_LARGE_MIN_PEERS.
export function computeScreenEncoding(peerCount: number): ScreenEncoding {
  const large = peerCount >= SCREEN_LARGE_MIN_PEERS;
  return {
    maxBitrate: peerCount < CAM_THROTTLE_MIN_PEERS ? SCREEN_BITRATE_HIGH : SCREEN_BITRATE_THROTTLED,
    maxFramerate: large ? SCREEN_FPS_LARGE : SCREEN_FPS_DEFAULT,
    maxLongEdge: large ? SCREEN_LONG_EDGE_LARGE : SCREEN_LONG_EDGE_DEFAULT,
  };
}

// Pure: the scaleResolutionDownBy needed to bring the longer source edge down to
// `maxLongEdge`. Returns 1 (no scaling) when the source is already within the
// cap or its size is unknown (0), and never upscales.
export function computeScreenScale(
  srcWidth: number,
  srcHeight: number,
  maxLongEdge: number,
): number {
  const longEdge = Math.max(srcWidth, srcHeight);
  if (longEdge <= 0 || maxLongEdge <= 0) return 1;
  return Math.max(1, longEdge / maxLongEdge);
}

// After speech stops, keep the high bitrate for this long so short pauses don't
// make the picture "pulse" between sharp and soft (flapping prevention).
export const SPEAKER_HOLD_MS = 3_000;

// The full per-sender encoding ceiling for a camera track.
export type CamEncoding = {
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
};

// Pure: the camera encoding ceiling for the given peer count and whether the
// local user counts as a (recent) speaker.
//
// Bitrate follows the speaker state (small groups or recent speakers get the
// high rate), which is seamless to change via setParameters. The *resolution* downscale, however, is NOT seamless — a
// scaleResolutionDownBy change reinitializes the encoder and the receiver
// blacks out until the next keyframe (issue #311). So resolution depends ONLY
// on the (rarely-changing) peer count, never on the speaker state: toggling
// speech no longer flips resolution, so the picture stops blacking out on every
// utterance. Small groups keep full resolution; big groups stay at half
// resolution regardless of who is speaking.
export function computeCamEncoding(peerCount: number, isSpeaking: boolean): CamEncoding {
  const small = peerCount < CAM_THROTTLE_MIN_PEERS;
  const high = small || isSpeaking;
  return {
    maxBitrate: high ? CAM_BITRATE_SPEAKING : CAM_BITRATE_QUIET,
    maxFramerate: CAM_FPS,
    scaleResolutionDownBy: small ? CAM_SCALE_SPEAKING : CAM_SCALE_QUIET,
  };
}

// Pure: applies the speaker hold-time. The user counts as "speaking" while the
// mic is loud now OR was loud within `holdMs` of `nowMs`. A null `lastLoudAtMs`
// means they have not been loud yet (e.g. mic off, or just joined) → not
// speaking, which is the safe default (treated as a quiet peer).
export function isHeldSpeaking(
  loudNow: boolean,
  lastLoudAtMs: number | null,
  nowMs: number,
  holdMs: number = SPEAKER_HOLD_MS,
): boolean {
  if (loudNow) return true;
  if (lastLoudAtMs === null) return false;
  return nowMs - lastLoudAtMs < holdMs;
}

// ─── SFU mode: simulcast layers (issues #77/#78/#314) ───────────────────────
//
// Over the SFU each client sends ONE upstream regardless of how many receivers
// there are, so the mesh's peer-count throttle does not apply. Instead we
// publish the camera as a simulcast ladder, so the SFU can give each receiver
// the layer that fits its downlink and tile size (issue #78): a weak receiver
// pulls the low layer without dragging everyone else down to it.
//
// The ladder is deliberately lean (#314): a talking head at 135p on a filmstrip
// thumbnail was judged plenty in real meetings, and what the cameras don't use
// stays with the screen share (which keeps its single crisp layer below) and
// with the decoders of everyone in a big room.

// One simulcast encoding of the camera ladder. `rid` is the layer id carried in
// the SDP; `scaleResolutionDownBy` divides the captured resolution; `maxBitrate`
// and `maxFramerate` cap that layer.
export type SimulcastLayer = {
  rid: string;
  scaleResolutionDownBy: number;
  maxBitrate: number;
  maxFramerate: number;
};

// Camera simulcast ladder for SFU mode: f = full capture (540p), h = half
// (270p), q = quarter (135p). The full layer is only pulled for a big tile (a
// maximized window, a 2-3 person gallery), so it is capped well under the mesh
// "speaking" ceiling: 500kbps still reads as a sharp 540p face, at half the
// uplink (#314). Every layer runs at CAM_FPS (15fps): a talking
// head looks smooth enough there, and on the full layer the saved frames buy a
// sharper picture per frame plus lighter encode/decode (issue #269). The quarter
// layer only feeds tiles under 320px and unwatched video, so 50kbps keeps its
// 135p picture intact while halving the downlink of a crowded meeting room's
// filmstrip. Per sender the whole ladder is ~0.7Mbps up.
export const SFU_CAM_FULL_BITRATE = 500_000;
export const SFU_CAM_HALF_BITRATE = 150_000;
export const SFU_CAM_QUARTER_BITRATE = 50_000;
export const SFU_CAM_LAYERS: SimulcastLayer[] = [
  {
    rid: 'f',
    scaleResolutionDownBy: 1,
    maxBitrate: SFU_CAM_FULL_BITRATE,
    maxFramerate: CAM_FPS,
  },
  {
    rid: 'h',
    scaleResolutionDownBy: 2,
    maxBitrate: SFU_CAM_HALF_BITRATE,
    maxFramerate: CAM_FPS,
  },
  {
    rid: 'q',
    scaleResolutionDownBy: 4,
    maxBitrate: SFU_CAM_QUARTER_BITRATE,
    maxFramerate: CAM_FPS,
  },
];

// SFU screen share stays a single high-quality layer: screen content is text-
// heavy so resolution matters more than per-receiver adaptation, and the SFU
// encodes only the sender's one upstream (no mesh ×N cost). Issue #78 leaves
// screen out of the layer split on purpose. Set between the mesh throttled and
// small-group ceilings (#324): a mostly static FHD share sits far below either,
// so this only trims the peaks while scrolling / switching slides, which recover
// to full sharpness once the picture settles.
export const SFU_SCREEN_MAX_BITRATE = 2_000_000;
// The SFU share also takes the mesh small-group resolution/framerate caps
// (#324): without them a 4K/5K display was encoded at native size, costing the
// sharer and every receiver encode/decode CPU for text that FHD keeps legible.
export const SFU_SCREEN_MAX_FRAMERATE = SCREEN_FPS_DEFAULT;
export const SFU_SCREEN_MAX_LONG_EDGE = SCREEN_LONG_EDGE_DEFAULT;

// The full-quality rid; the SFU's default pull layer before a tile size is known.
export const SFU_CAM_DEFAULT_RID = 'f';
// The half-resolution rid, requested for mid-size tiles (e.g. a big gallery).
export const SFU_CAM_HALF_RID = 'h';
// The quarter-resolution rid, for thumbnails and video nobody is watching. All
// three rids must exist in SFU_CAM_LAYERS (asserted in the tests).
export const SFU_CAM_QUARTER_RID = 'q';

// Pure: the layer a new camera pull starts on, before the ~1s layer tick has
// measured its tile. In a meeting room (up to ~20 people) the tiles are small,
// so starting on full would pull every camera at 500kbps/540p at once on entry
// and then black each tile out again while it steps down; starting on quarter
// keeps entry light and only the few big tiles step up. Elsewhere (1-on-1s,
// booths, hallway chats) tiles are big, so full avoids a blurry first second.
export function initialSfuCamRid(inMeetingRoom: boolean): string {
  return inMeetingRoom ? SFU_CAM_QUARTER_RID : SFU_CAM_DEFAULT_RID;
}

// Below this rendered tile width (CSS px) a receiver requests the half layer
// instead of full, so small tiles don't waste downlink (issue #78). 640 keeps
// the full 960-wide layer for a maximized window or a 2-3 person gallery on a
// wide screen; every denser gallery (≤ ~600px cells on a 1920 screen) takes
// the 480-wide half layer, which upscales cleanly to a cell that size (#314).
export const SIMULCAST_FULL_MIN_WIDTH = 640;
// Below this width a tile is small enough (the 148px meeting filmstrip, a
// 5+-column gallery cell) that the 240-wide quarter layer still fills it
// without visible softness (#269, #314).
export const SIMULCAST_HALF_MIN_WIDTH = 320;

// Pure: the simulcast layer (rid) a receiver should request for a tile of the
// given rendered width. Larger tiles / the screenshare-sized stage take the full
// layer, mid-size tiles the half layer, thumbnails the quarter layer.
export function computePreferredRid(tileWidthPx: number): string {
  if (tileWidthPx >= SIMULCAST_FULL_MIN_WIDTH) return SFU_CAM_DEFAULT_RID;
  if (tileWidthPx >= SIMULCAST_HALF_MIN_WIDTH) return SFU_CAM_HALF_RID;
  return SFU_CAM_QUARTER_RID;
}

// Hysteresis margin (CSS px) around the simulcast width thresholds. A tile must
// grow past threshold+margin to step UP to a sharper layer, and shrink below
// threshold-margin to step DOWN — so a tile hovering on a boundary (a gallery
// resize, a reflow) doesn't flap the layer back and forth. Each simulcast switch
// costs a keyframe wait that briefly blacks the tile out (issue #311), so a
// switch must be worth it.
export const SIMULCAST_HYSTERESIS_PX = 40;

// Pure: width-based rid with hysteresis, given the rid currently requested.
// Staying on the current layer widens its band: we only step up once the width
// clears threshold+margin, and only step down once it falls below
// threshold-margin. A `currentRid` that is not one of the ladder rids just gets
// the up-direction band (the conservative choice for an unknown starting layer).
export function computePreferredRidHysteretic(tileWidthPx: number, currentRid: string): string {
  const m = SIMULCAST_HYSTERESIS_PX;
  // On full now → stay full until well below 400; otherwise need well above 400.
  const fullThresh =
    currentRid === SFU_CAM_DEFAULT_RID
      ? SIMULCAST_FULL_MIN_WIDTH - m
      : SIMULCAST_FULL_MIN_WIDTH + m;
  // On quarter now → need well above 200 to step up to half; otherwise stay half
  // until well below 200.
  const halfThresh =
    currentRid === SFU_CAM_QUARTER_RID
      ? SIMULCAST_HALF_MIN_WIDTH + m
      : SIMULCAST_HALF_MIN_WIDTH - m;
  if (tileWidthPx >= fullThresh) return SFU_CAM_DEFAULT_RID;
  if (tileWidthPx >= halfThresh) return SFU_CAM_HALF_RID;
  return SFU_CAM_QUARTER_RID;
}

// Pure: the layer an SFU receiver requests for one remote camera. Video nobody
// is watching — a backgrounded tab, or a tile that isn't on screen (width 0) —
// takes the quarter layer; otherwise the rendered tile width decides (#78),
// capped by our downlink tier: tier 1 at half, tier 2+ at quarter. Video is
// never dropped for bandwidth — the quarter layer is the floor. Issue #269.
export function computeSfuCamRid(
  tileWidthPx: number,
  opts: { pageHidden: boolean; downTier: number; currentRid?: string },
): string {
  if (opts.pageHidden) return SFU_CAM_QUARTER_RID;
  // Hysteresis keeps a tile on its current layer until the width clears the far
  // edge of the threshold band, so a boundary-hugging tile doesn't flap layers
  // (each switch blacks the tile out until the next keyframe — issue #311). With
  // no current layer yet (first selection) use the plain threshold.
  const rid =
    opts.currentRid === undefined
      ? computePreferredRid(tileWidthPx)
      : computePreferredRidHysteretic(tileWidthPx, opts.currentRid);
  if (opts.downTier >= 2) return SFU_CAM_QUARTER_RID;
  if (opts.downTier === 1 && rid === SFU_CAM_DEFAULT_RID) return SFU_CAM_HALF_RID;
  return rid;
}

// Cloudflare Realtime simulcast pull policy for a remote camera (issue #269).
// With priorityOrdering the SFU steps down to a lower layer on its own when the
// receiver's downlink can't carry the preferred one (otherwise it keeps sending
// it regardless), and ridNotAvailable falls back to the next layer if the
// preferred one stops arriving. 'asciibetical' ranks rids alphabetically
// ('a' best), which SFU_CAM_LAYERS follows ('f' < 'h' < 'q').
export function sfuCamSimulcast(preferredRid: string) {
  return {
    preferredRid,
    priorityOrdering: 'asciibetical',
    ridNotAvailable: 'asciibetical',
  } as const;
}

// How long a camera must go unseen before we stop pulling it. A tile the layout
// trimmed out of view (display:none) is dropped after a few seconds; a hidden
// tab waits longer, so a quick glance at another window does not cost a re-pull
// on the way back. Resuming is immediate.
export const CAM_PAUSE_TILE_MS = 3000;
export const CAM_PAUSE_PAGE_MS = 15_000;

// Pure: whether a remote camera nobody can see should stop being pulled.
// "Shrink, never stop" is about pictures on screen; one that is not on screen
// only takes downlink and a decoder away from the voices. `keepAll` is set while
// something other than the page shows or records the tiles (a recording, the
// face window).
export function shouldPauseCamPull(o: {
  tileHiddenMs: number | null;
  pageHiddenMs: number | null;
  keepAll: boolean;
}): boolean {
  if (o.keepAll) return false;
  if (o.tileHiddenMs !== null && o.tileHiddenMs >= CAM_PAUSE_TILE_MS) return true;
  return o.pageHiddenMs !== null && o.pageHiddenMs >= CAM_PAUSE_PAGE_MS;
}
