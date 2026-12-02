import { describe, expect, test } from 'bun:test';
import {
  ANNOTATE_MAX_POINTS,
  clampPosition,
  computeProximityGroups,
  type GroupMember,
  generateSpawn,
  isAllowedReaction,
  isPasswordRequired,
  isSpawnClear,
  isValidStreamMetaKind,
  MAX_AVATAR_IMAGE_LEN,
  MAX_VELOCITY,
  normalizeAnnotation,
  normalizeBool,
  normalizeBusyReason,
  normalizeClientId,
  normalizeIceServers,
  normalizeName,
  normalizeOccludedIds,
  normalizePlayerStatus,
  normalizeSfuPromoteAt,
  normalizeSfuTracks,
  normalizeStreamId,
  normalizeVelocity,
  normalizeWorkspace,
  PLAYER_STATUSES,
  PROXIMITY_CONNECT_RADIUS,
  PROXIMITY_DISCONNECT_RADIUS,
  REACTION_EMOJIS,
  SFU_MAX_TRACKS,
  SFU_PROMOTE_AT,
  SFU_PROMOTE_AT_MAX,
  SFU_PROMOTE_AT_MIN,
  SFU_TRACK_NAME_MAX_LENGTH,
  STREAM_ID_MAX_LENGTH,
  sanitizeAvatarImage,
  sfuLatchSeeds,
  verifyAccessPassword,
} from '../logic';

describe('isPasswordRequired', () => {
  test('false when unset or empty (open space)', () => {
    expect(isPasswordRequired(undefined)).toBe(false);
    expect(isPasswordRequired('')).toBe(false);
  });

  test('true when a non-empty password is configured', () => {
    expect(isPasswordRequired('secret')).toBe(true);
  });
});

describe('verifyAccessPassword', () => {
  test('allows any input when no password is configured (open space)', () => {
    expect(verifyAccessPassword(undefined, undefined)).toBe(true);
    expect(verifyAccessPassword('whatever', undefined)).toBe(true);
    expect(verifyAccessPassword('whatever', '')).toBe(true);
  });

  test('allows access when the supplied password matches', () => {
    expect(verifyAccessPassword('secret', 'secret')).toBe(true);
  });

  test('rejects a wrong or missing password when one is configured', () => {
    expect(verifyAccessPassword('nope', 'secret')).toBe(false);
    expect(verifyAccessPassword(undefined, 'secret')).toBe(false);
  });
});

describe('normalizeBusyReason', () => {
  test('keeps the whitelisted preset reasons', () => {
    expect(normalizeBusyReason('wait5')).toBe('wait5');
    expect(normalizeBusyReason('wait10')).toBe('wait10');
    expect(normalizeBusyReason('later')).toBe('later');
  });

  test('drops anything else (including non-strings)', () => {
    expect(normalizeBusyReason(undefined)).toBeUndefined();
    expect(normalizeBusyReason('lunch')).toBeUndefined();
    expect(normalizeBusyReason('WAIT5')).toBeUndefined();
    expect(normalizeBusyReason({})).toBeUndefined();
    expect(normalizeBusyReason(1)).toBeUndefined();
  });
});

describe('normalizeWorkspace', () => {
  test('falls back to "default" when empty or undefined', () => {
    expect(normalizeWorkspace(undefined)).toBe('default');
    expect(normalizeWorkspace('')).toBe('default');
  });

  test('passes through a normal workspace name', () => {
    expect(normalizeWorkspace('team-a')).toBe('team-a');
  });

  test('caps the workspace name at 64 chars', () => {
    const long = 'x'.repeat(100);
    expect(normalizeWorkspace(long)).toHaveLength(64);
  });

  test('falls back to "default" for a non-string wire value (no throw)', () => {
    expect(normalizeWorkspace({} as unknown)).toBe('default');
    expect(normalizeWorkspace(123 as unknown)).toBe('default');
    expect(normalizeWorkspace(null as unknown)).toBe('default');
  });
});

describe('normalizeName', () => {
  test('falls back to "anon" when empty or undefined', () => {
    expect(normalizeName(undefined)).toBe('anon');
    expect(normalizeName('')).toBe('anon');
  });

  test('passes through a normal name', () => {
    expect(normalizeName('Alice')).toBe('Alice');
  });

  test('caps the name at 24 chars', () => {
    const long = 'n'.repeat(50);
    expect(normalizeName(long)).toHaveLength(24);
  });

  test('falls back to "anon" for a non-string wire value (no throw)', () => {
    expect(normalizeName(123 as unknown)).toBe('anon');
    expect(normalizeName({} as unknown)).toBe('anon');
    expect(normalizeName(null as unknown)).toBe('anon');
  });
});

describe('isValidStreamMetaKind', () => {
  test('accepts the stream kinds and the removed sentinel', () => {
    for (const k of ['mic', 'cam', 'screen', 'removed']) {
      expect(isValidStreamMetaKind(k)).toBe(true);
    }
  });

  test('rejects unknown or non-string kinds', () => {
    expect(isValidStreamMetaKind('bogus')).toBe(false);
    expect(isValidStreamMetaKind(1)).toBe(false);
    expect(isValidStreamMetaKind(undefined)).toBe(false);
    expect(isValidStreamMetaKind(null)).toBe(false);
  });
});

describe('normalizeClientId', () => {
  test('accepts a UUID-shaped id', () => {
    const id = crypto.randomUUID();
    expect(normalizeClientId(id)).toBe(id);
  });

  test('rejects missing, non-string, empty, oversized or unsafe ids', () => {
    expect(normalizeClientId(undefined)).toBeNull();
    expect(normalizeClientId(42)).toBeNull();
    expect(normalizeClientId('')).toBeNull();
    expect(normalizeClientId('a'.repeat(65))).toBeNull();
    expect(normalizeClientId('id with space')).toBeNull();
    expect(normalizeClientId('../x')).toBeNull();
  });
});

describe('normalizeStreamId', () => {
  test('passes through a normal stream id', () => {
    expect(normalizeStreamId('abc-123')).toBe('abc-123');
  });

  test('rejects empty, oversized, or non-string ids', () => {
    expect(normalizeStreamId('')).toBeNull();
    expect(normalizeStreamId('x'.repeat(STREAM_ID_MAX_LENGTH + 1))).toBeNull();
    expect(normalizeStreamId(42)).toBeNull();
    expect(normalizeStreamId(null)).toBeNull();
  });

  test('accepts an id exactly at the length cap', () => {
    const id = 'x'.repeat(STREAM_ID_MAX_LENGTH);
    expect(normalizeStreamId(id)).toBe(id);
  });
});

// Bounds of the office map (52×43 tiles × 50px); the server gets them from the
// loaded map (map.ts mapWorld).
const MAP_WIDTH = 2600;
const MAP_HEIGHT = 2150;
const clamp = (x: number, y: number) => clampPosition(x, y, MAP_WIDTH, MAP_HEIGHT);

describe('clampPosition', () => {
  test('passes through in-range coordinates', () => {
    expect(clamp(500, 600)).toEqual({ x: 500, y: 600 });
  });

  test('clamps negative coordinates to 0', () => {
    expect(clamp(-100, -50)).toEqual({ x: 0, y: 0 });
  });

  test('clamps coordinates above the map bounds', () => {
    expect(clamp(99999, 99999)).toEqual({ x: MAP_WIDTH, y: MAP_HEIGHT });
  });

  test('respects the boundary values exactly', () => {
    expect(clamp(0, 0)).toEqual({ x: 0, y: 0 });
    expect(clamp(MAP_WIDTH, MAP_HEIGHT)).toEqual({ x: MAP_WIDTH, y: MAP_HEIGHT });
  });

  test('collapses non-finite input to 0 (matching Number(v) || 0)', () => {
    expect(clamp(NaN, NaN)).toEqual({ x: 0, y: 0 });
  });

  test('honors custom width/height bounds', () => {
    expect(clampPosition(1000, 1000, 100, 200)).toEqual({ x: 100, y: 200 });
  });
});

// The office map's spawn area: its center aisle.
const AISLE = { x: 1200, y: 800, w: 400, h: 600 };

describe('generateSpawn', () => {
  test('is deterministic when given a fixed random source', () => {
    const spawn = generateSpawn(AISLE, () => 0.5);
    expect(spawn).toEqual({ x: 1400, y: 1100 });
  });

  test('produces the minimum corner when rand returns 0', () => {
    expect(generateSpawn(AISLE, () => 0)).toEqual({ x: 1200, y: 800 });
  });

  test('stays within the open office area for any rand in [0,1)', () => {
    for (const r of [0, 0.25, 0.5, 0.75, 0.999]) {
      const { x, y } = generateSpawn(AISLE, () => r);
      expect(x).toBeGreaterThanOrEqual(1200);
      expect(x).toBeLessThan(1600);
      expect(y).toBeGreaterThanOrEqual(800);
      expect(y).toBeLessThan(1400);
    }
  });

  test('with no one here, is unaffected (first candidate) — back-compat', () => {
    expect(generateSpawn(AISLE, () => 0.5, [])).toEqual({ x: 1400, y: 1100 });
  });

  test('spawns clear of an existing member when a clear spot exists', () => {
    // First candidate lands on the occupant (0,0 → 1200,800); the next sample
    // (0.999) is in the far corner, clear of the bubble, so it's chosen.
    const seq = [0, 0, 0.999, 0.999];
    let i = 0;
    const rand = () => seq[i++ % seq.length];
    const spawn = generateSpawn(AISLE, rand, [{ x: 1200, y: 800 }]);
    const dist = Math.hypot(spawn.x - 1200, spawn.y - 800);
    expect(dist).toBeGreaterThanOrEqual(150);
  });
});

describe('isSpawnClear (returning to your usual spot)', () => {
  test('is clear when nobody is here', () => {
    expect(isSpawnClear({ x: 1300, y: 1000 }, [])).toBe(true);
  });

  test('is clear when everyone is beyond the clearance', () => {
    expect(isSpawnClear({ x: 1300, y: 1000 }, [{ x: 2000, y: 2000 }])).toBe(true);
  });

  test('is NOT clear when someone sits inside the bubble', () => {
    expect(isSpawnClear({ x: 1300, y: 1000 }, [{ x: 1320, y: 1010 }])).toBe(false);
  });
});

describe('normalizeIceServers', () => {
  test('wraps a single Cloudflare object in a one-element array', () => {
    // Cloudflare's credentials endpoint returns one object, not an array.
    const cf = {
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
      username: 'user',
      credential: 'pass',
    };
    expect(normalizeIceServers(cf)).toEqual([cf]);
  });

  test('passes an array through unchanged', () => {
    const arr = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    expect(normalizeIceServers(arr)).toBe(arr);
  });

  test('yields an empty array for null/undefined/primitive input', () => {
    expect(normalizeIceServers(null)).toEqual([]);
    expect(normalizeIceServers(undefined)).toEqual([]);
    expect(normalizeIceServers('stun:foo')).toEqual([]);
  });
});

describe('computeProximityGroups', () => {
  const m = (userId: string, x: number, y: number, zoneId: string | null = null): GroupMember => ({
    userId,
    x,
    y,
    zoneId,
  });

  const groupOf = (groups: ReturnType<typeof computeProximityGroups>, userId: string) =>
    groups.find((g) => g.memberIds.includes(userId));

  test('open floor: two players within the radius form one group', () => {
    const groups = computeProximityGroups([m('a', 0, 0), m('b', 50, 0)], { sfuEnabled: true });
    expect(groups).toHaveLength(1);
    expect(groups[0].memberIds).toEqual(['a', 'b']);
    expect(groups[0].method).toBe('sfu'); // default threshold is 2
    expect(groups[0].isMeeting).toBe(false);
  });

  test('open floor: players beyond the radius are separate single-member groups', () => {
    const groups = computeProximityGroups([m('a', 0, 0), m('b', PROXIMITY_CONNECT_RADIUS + 1, 0)], {
      sfuEnabled: true,
    });
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.method === 'mesh')).toBe(true);
  });

  test('moving: a walker passing a still player does NOT form a new group', () => {
    const still = m('a', 0, 0);
    const walker: GroupMember = { ...m('b', 50, 0), moving: true };
    const groups = computeProximityGroups([still, walker], { sfuEnabled: true });
    expect(groups).toHaveLength(2);
  });

  test('moving: two moving players do not connect either', () => {
    const a: GroupMember = { ...m('a', 0, 0), moving: true };
    const b: GroupMember = { ...m('b', 50, 0), moving: true };
    expect(computeProximityGroups([a, b], { sfuEnabled: true })).toHaveLength(2);
  });

  test('moving: connects once both have stopped', () => {
    const a: GroupMember = { ...m('a', 0, 0), moving: false };
    const b: GroupMember = { ...m('b', 50, 0), moving: false };
    expect(computeProximityGroups([a, b], { sfuEnabled: true })).toHaveLength(1);
  });

  test('moving: an existing group stays connected while a member walks within the disconnect radius', () => {
    const a = m('a', 0, 0);
    const b: GroupMember = { ...m('b', 100, 0), moving: true };
    const groups = computeProximityGroups([a, b], {
      sfuEnabled: true,
      prevGroupMemberSets: [['a', 'b']],
      disconnectRadius: PROXIMITY_DISCONNECT_RADIUS,
    });
    expect(groups).toHaveLength(1);
  });

  test('moving: a meeting room still connects regardless of movement', () => {
    const a: GroupMember = { ...m('a', 0, 0, 'room1'), moving: true };
    const b: GroupMember = { ...m('b', 900, 0, 'room1'), moving: true };
    expect(computeProximityGroups([a, b], { sfuEnabled: true })).toHaveLength(1);
  });

  test('seated: a passer-by two tiles away does NOT connect (private desk seat)', () => {
    // 100px ≈ two tiles orthogonally: inside the normal 120px radius, but outside
    // the seat's adjacency bubble — so a seated person stays private.
    const seat: GroupMember = { userId: 'a', x: 0, y: 0, zoneId: null, seated: true };
    const passer: GroupMember = { userId: 'b', x: 100, y: 0, zoneId: null };
    const groups = computeProximityGroups([seat, passer], { sfuEnabled: true });
    expect(groups).toHaveLength(2);
  });

  test('seated: an adjacent neighbour DOES connect', () => {
    // One tile away (50px) is within the seat bubble — someone stepped up beside you.
    const seat: GroupMember = { userId: 'a', x: 0, y: 0, zoneId: null, seated: true };
    const neighbour: GroupMember = { userId: 'b', x: 50, y: 0, zoneId: null };
    const groups = computeProximityGroups([seat, neighbour], { sfuEnabled: true });
    expect(groups).toHaveLength(1);
    expect(groups[0].memberIds).toEqual(['a', 'b']);
  });

  test('seated: hysteresis never keeps a straight two-tile neighbour connected', () => {
    // Even already-grouped, a person exactly two tiles orthogonally away (100px)
    // must drop — the seat bubble stays the adjacent ring, matching the diagonal.
    const seat: GroupMember = { userId: 'a', x: 0, y: 0, zoneId: null, seated: true };
    const twoAway: GroupMember = { userId: 'b', x: 100, y: 0, zoneId: null };
    const groups = computeProximityGroups([seat, twoAway], {
      sfuEnabled: true,
      prevGroupMemberSets: [['a', 'b']], // they were connected last tick
    });
    expect(groups).toHaveLength(2);
  });

  test('connectivity is transitive (A-B and B-C close, A-C far → one group)', () => {
    const groups = computeProximityGroups([m('a', 0, 0), m('b', 100, 0), m('c', 200, 0)], {
      sfuEnabled: true,
      connectRadius: 120,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0].memberIds).toEqual(['a', 'b', 'c']);
  });

  test('open floor: promotes to SFU at exactly the configured threshold', () => {
    const cluster = (n: number): GroupMember[] =>
      Array.from({ length: n }, (_, i) => m(String(i), i * 30, 0));
    for (const promoteAt of [2, 3, 4, 5]) {
      const opts = { sfuEnabled: true, promoteAt };
      expect(computeProximityGroups(cluster(promoteAt - 1), opts)[0].method).toBe('mesh');
      expect(computeProximityGroups(cluster(promoteAt), opts)[0].method).toBe('sfu');
    }
  });

  // Pins the actual default (not just the symbol): only a solo member stays on
  // mesh, every group with a peer in it is SFU. Changing this is a deliberate
  // transport decision, not an incidental refactor.
  test('open floor: solo is mesh, SFU from 2 members by default', () => {
    const cluster = (n: number): GroupMember[] =>
      Array.from({ length: n }, (_, i) => m(String(i), i * 30, 0));
    expect(SFU_PROMOTE_AT).toBe(2);
    expect(computeProximityGroups(cluster(1), { sfuEnabled: true })[0].method).toBe('mesh');
    expect(computeProximityGroups(cluster(2), { sfuEnabled: true })[0].method).toBe('sfu');
    expect(computeProximityGroups(cluster(3), { sfuEnabled: true })[0].method).toBe('sfu');
  });

  test('meeting room: same-zone members are always SFU regardless of count/distance', () => {
    const groups = computeProximityGroups(
      [m('a', 0, 0, 'meeting-1'), m('b', 9999, 9999, 'meeting-1')],
      { sfuEnabled: true },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].method).toBe('sfu');
    expect(groups[0].isMeeting).toBe(true);
  });

  test('different meeting rooms are separate groups', () => {
    const groups = computeProximityGroups([m('a', 0, 0, 'meeting-1'), m('b', 10, 0, 'meeting-2')], {
      sfuEnabled: true,
    });
    expect(groups).toHaveLength(2);
  });

  test('a room member and an adjacent open-floor member never share a group', () => {
    const groups = computeProximityGroups([m('a', 0, 0, 'meeting-1'), m('b', 1, 0, null)], {
      sfuEnabled: true,
    });
    expect(groups).toHaveLength(2);
    expect(groupOf(groups, 'a')?.method).toBe('sfu'); // room → SFU
    expect(groupOf(groups, 'b')?.method).toBe('mesh'); // open floor, alone → mesh
  });

  test('latch: a shrinking SFU cluster stays SFU (no demotion)', () => {
    // a, b, c, d were an open-floor SFU group; now only a and b are left. Two
    // members is below the promoteAt pinned here, so SFU can only come from the
    // latch (the default threshold of 2 would promote them outright).
    const members = ['a', 'b'].map((id, i) => m(id, i * 30, 0));
    const groups = computeProximityGroups(members, {
      sfuEnabled: true,
      promoteAt: 4,
      prevSfuMemberSets: [['a', 'b', 'c', 'd']],
    });
    expect(groups[0].memberIds).toEqual(['a', 'b']);
    expect(groups[0].method).toBe('sfu');
  });

  test('no latch without history: a fresh sub-threshold cluster is mesh', () => {
    const members = ['a', 'b', 'c'].map((id, i) => m(id, i * 30, 0));
    const groups = computeProximityGroups(members, {
      sfuEnabled: true,
      promoteAt: 4,
      prevSfuMemberSets: [],
    });
    expect(groups[0].method).toBe('mesh');
  });

  test('disperse and reform: a cluster with no shared members starts fresh as mesh', () => {
    const members = ['x', 'y'].map((id, i) => m(id, i * 30, 0));
    const groups = computeProximityGroups(members, {
      sfuEnabled: true,
      promoteAt: 4,
      prevSfuMemberSets: [['a', 'b', 'c', 'd', 'e']],
    });
    expect(groups[0].method).toBe('mesh');
  });

  test('full disperse: former SFU members now alone are mesh, never solo-latched', () => {
    // a..e were an SFU cluster; now each stands far from the rest (own group).
    // A solo member must NOT inherit SFU — the cluster has effectively dissolved.
    const members = ['a', 'b', 'c', 'd', 'e'].map((id, i) => m(id, i * 1000, 0));
    const groups = computeProximityGroups(members, {
      sfuEnabled: true,
      prevSfuMemberSets: [['a', 'b', 'c', 'd', 'e']],
    });
    expect(groups).toHaveLength(5);
    expect(groups.every((g) => g.method === 'mesh')).toBe(true);
  });

  test('sfuEnabled=false: everything is mesh (rooms and big clusters too)', () => {
    const members = [
      ...['a', 'b', 'c', 'd', 'e'].map((id, i) => m(id, i * 30, 0)),
      m('r', 0, 0, 'meeting-1'),
    ];
    const groups = computeProximityGroups(members, { sfuEnabled: false });
    expect(groups.every((g) => g.method === 'mesh')).toBe(true);
  });

  test('groupId is deterministic (sorted members) regardless of input order', () => {
    const g1 = computeProximityGroups([m('b', 0, 0), m('a', 30, 0)], { sfuEnabled: true });
    const g2 = computeProximityGroups([m('a', 30, 0), m('b', 0, 0)], { sfuEnabled: true });
    expect(g1[0].groupId).toBe('a,b');
    expect(g2[0].groupId).toBe('a,b');
  });

  test('empty input yields no groups', () => {
    expect(computeProximityGroups([], { sfuEnabled: true })).toEqual([]);
  });

  describe('open-floor hysteresis (connect vs disconnect radius)', () => {
    // a, b sit between the two radii: too far to form a NEW edge, but close
    // enough that an existing edge survives.
    const between = [m('a', 0, 0), m('b', 135, 0)]; // 135: in (120, 150]

    test('a pair between the radii does NOT connect without prior grouping', () => {
      const groups = computeProximityGroups(between, {
        sfuEnabled: true,
        connectRadius: 120,
        disconnectRadius: 150,
      });
      expect(groups).toHaveLength(2); // no edge formed by hysteresis alone
    });

    test('a pair between the radii STAYS connected if they were grouped last tick', () => {
      const groups = computeProximityGroups(between, {
        sfuEnabled: true,
        connectRadius: 120,
        disconnectRadius: 150,
        prevGroupMemberSets: [['a', 'b']],
      });
      expect(groups).toHaveLength(1);
      expect(groups[0].memberIds).toEqual(['a', 'b']);
    });

    test('an edge breaks once the pair exceeds the disconnect radius', () => {
      const groups = computeProximityGroups([m('a', 0, 0), m('b', 200, 0)], {
        sfuEnabled: true,
        connectRadius: 120,
        disconnectRadius: 150,
        prevGroupMemberSets: [['a', 'b']],
      });
      expect(groups).toHaveLength(2);
    });
  });
});

describe('sfuLatchSeeds', () => {
  test('returns member lists of open-floor SFU groups only (excludes rooms and mesh)', () => {
    const groups = [
      {
        groupId: 'a,b',
        memberIds: ['a', 'b', 'c', 'd', 'e'],
        method: 'sfu' as const,
        isMeeting: false,
      },
      { groupId: 'r1,r2', memberIds: ['r1', 'r2'], method: 'sfu' as const, isMeeting: true },
      { groupId: 'x,y', memberIds: ['x', 'y'], method: 'mesh' as const, isMeeting: false },
    ];
    expect(sfuLatchSeeds(groups)).toEqual([['a', 'b', 'c', 'd', 'e']]);
  });

  test('round-trips: a promoted cluster seeds its own latch the next tick', () => {
    const full = ['a', 'b', 'c', 'd', 'e'].map(
      (id, i): GroupMember => ({ userId: id, x: i * 30, y: 0, zoneId: null }),
    );
    const seeds = sfuLatchSeeds(computeProximityGroups(full, { sfuEnabled: true }));
    // Drop two members; the remaining 3-person cluster must stay SFU via latch.
    const shrunk = ['a', 'b', 'c'].map(
      (id, i): GroupMember => ({ userId: id, x: i * 30, y: 0, zoneId: null }),
    );
    const second = computeProximityGroups(shrunk, { sfuEnabled: true, prevSfuMemberSets: seeds });
    expect(second[0].method).toBe('sfu');
  });
});

describe('normalizeSfuPromoteAt', () => {
  test('unset or empty falls back to the default threshold', () => {
    expect(normalizeSfuPromoteAt(undefined)).toBe(SFU_PROMOTE_AT);
    expect(normalizeSfuPromoteAt('')).toBe(SFU_PROMOTE_AT);
    expect(normalizeSfuPromoteAt('   ')).toBe(SFU_PROMOTE_AT);
  });

  test('unparseable values fall back to the default threshold', () => {
    expect(normalizeSfuPromoteAt('four')).toBe(SFU_PROMOTE_AT);
    expect(normalizeSfuPromoteAt('NaN')).toBe(SFU_PROMOTE_AT);
  });

  test('a valid value passes through', () => {
    expect(normalizeSfuPromoteAt('4')).toBe(4);
    expect(normalizeSfuPromoteAt(' 6 ')).toBe(6);
  });

  test('clamps to the supported range', () => {
    // Below the floor a solo group would promote, which only opens an idle SFU
    // session; above the ceiling mesh would never be the right transport anyway.
    expect(normalizeSfuPromoteAt('0')).toBe(SFU_PROMOTE_AT_MIN);
    expect(normalizeSfuPromoteAt('1')).toBe(SFU_PROMOTE_AT_MIN);
    expect(normalizeSfuPromoteAt('-5')).toBe(SFU_PROMOTE_AT_MIN);
    expect(normalizeSfuPromoteAt('999')).toBe(SFU_PROMOTE_AT_MAX);
    expect(normalizeSfuPromoteAt('Infinity')).toBe(SFU_PROMOTE_AT);
  });

  test('rounds a fractional value to a whole member count', () => {
    expect(normalizeSfuPromoteAt('4.4')).toBe(4);
    expect(normalizeSfuPromoteAt('4.6')).toBe(5);
  });
});

describe('isAllowedReaction', () => {
  test('accepts every whitelisted emoji', () => {
    for (const emoji of REACTION_EMOJIS) {
      expect(isAllowedReaction(emoji)).toBe(true);
    }
  });

  test('rejects emojis outside the whitelist', () => {
    expect(isAllowedReaction('🔥')).toBe(false);
    expect(isAllowedReaction('😀')).toBe(false);
  });

  test('rejects non-string and empty input', () => {
    expect(isAllowedReaction('')).toBe(false);
    expect(isAllowedReaction(undefined)).toBe(false);
    expect(isAllowedReaction(42)).toBe(false);
    // No arbitrary text — guards against an emoji with extra characters.
    expect(isAllowedReaction('👍 hello')).toBe(false);
  });
});

describe('normalizePlayerStatus', () => {
  test('passes through every known status', () => {
    for (const status of PLAYER_STATUSES) {
      expect(normalizePlayerStatus(status)).toBe(status);
    }
  });

  test('falls back to online for unknown or non-string input', () => {
    expect(normalizePlayerStatus('offline')).toBe('online');
    // Retired status from older clients.
    expect(normalizePlayerStatus('busy')).toBe('online');
    expect(normalizePlayerStatus('')).toBe('online');
    expect(normalizePlayerStatus(undefined)).toBe('online');
    expect(normalizePlayerStatus(null)).toBe('online');
    expect(normalizePlayerStatus(42)).toBe('online');
    expect(normalizePlayerStatus({ status: 'busy' })).toBe('online');
  });
});

describe('normalizeBool', () => {
  test('only literal true is true', () => {
    expect(normalizeBool(true)).toBe(true);
  });

  test('everything else is false', () => {
    expect(normalizeBool(false)).toBe(false);
    expect(normalizeBool(undefined)).toBe(false);
    expect(normalizeBool(null)).toBe(false);
    expect(normalizeBool(1)).toBe(false);
    expect(normalizeBool('true')).toBe(false);
    expect(normalizeBool(0)).toBe(false);
  });
});

describe('normalizeVelocity', () => {
  test('passes through a finite value within bounds', () => {
    expect(normalizeVelocity(0)).toBe(0);
    expect(normalizeVelocity(210)).toBe(210);
    expect(normalizeVelocity(-630)).toBe(-630);
  });

  test('clamps values beyond ±MAX_VELOCITY', () => {
    expect(normalizeVelocity(MAX_VELOCITY + 1000)).toBe(MAX_VELOCITY);
    expect(normalizeVelocity(-(MAX_VELOCITY + 1000))).toBe(-MAX_VELOCITY);
    expect(normalizeVelocity(1e9)).toBe(MAX_VELOCITY);
  });

  test('collapses non-finite and garbage to 0', () => {
    expect(normalizeVelocity(Number.NaN)).toBe(0);
    expect(normalizeVelocity(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeVelocity(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(normalizeVelocity('fast')).toBe(0);
    expect(normalizeVelocity(undefined)).toBe(0);
    expect(normalizeVelocity(null)).toBe(0);
  });

  test('coerces a numeric string like the original Number() behaviour', () => {
    expect(normalizeVelocity('120')).toBe(120);
  });
});

describe('normalizeSfuTracks', () => {
  test('keeps well-formed entries', () => {
    const tracks = [
      { kind: 'mic', trackName: 'mic-1' },
      { kind: 'cam', trackName: 'cam-1' },
      { kind: 'screen', trackName: 'screen-1' },
    ] as const;
    expect(normalizeSfuTracks(tracks)).toEqual([...tracks]);
  });

  test('drops entries with an unknown kind or bad trackName', () => {
    const tracks = [
      { kind: 'mic', trackName: 'ok' },
      { kind: 'bogus', trackName: 'x' },
      { kind: 'cam', trackName: '' },
      { kind: 'cam', trackName: 42 },
      { kind: 'screen' },
      'not-an-object',
      null,
    ];
    expect(normalizeSfuTracks(tracks)).toEqual([{ kind: 'mic', trackName: 'ok' }]);
  });

  test('drops a trackName over the length cap', () => {
    const long = 'a'.repeat(SFU_TRACK_NAME_MAX_LENGTH + 1);
    const atCap = 'b'.repeat(SFU_TRACK_NAME_MAX_LENGTH);
    expect(
      normalizeSfuTracks([
        { kind: 'mic', trackName: long },
        { kind: 'cam', trackName: atCap },
      ]),
    ).toEqual([{ kind: 'cam', trackName: atCap }]);
  });

  test('bounds the total number of tracks', () => {
    const many = Array.from({ length: SFU_MAX_TRACKS + 5 }, (_, i) => ({
      kind: 'mic' as const,
      trackName: `t-${i}`,
    }));
    expect(normalizeSfuTracks(many)).toHaveLength(SFU_MAX_TRACKS);
  });

  test('returns an empty array for non-array input', () => {
    expect(normalizeSfuTracks(undefined)).toEqual([]);
    expect(normalizeSfuTracks(null)).toEqual([]);
    expect(normalizeSfuTracks('tracks')).toEqual([]);
    expect(normalizeSfuTracks({ kind: 'mic', trackName: 'x' })).toEqual([]);
  });
});

describe('sanitizeAvatarImage', () => {
  test('accepts a small image data URL', () => {
    const url = 'data:image/webp;base64,AAAA';
    expect(sanitizeAvatarImage(url)).toBe(url);
  });

  test('rejects non-strings and non-image / non-data values', () => {
    expect(sanitizeAvatarImage(null)).toBeNull();
    expect(sanitizeAvatarImage(123)).toBeNull();
    expect(sanitizeAvatarImage('https://evil.example/x.png')).toBeNull();
    expect(sanitizeAvatarImage('data:text/html;base64,AAAA')).toBeNull();
  });

  test('rejects an oversized payload', () => {
    const huge = `data:image/png;base64,${'A'.repeat(MAX_AVATAR_IMAGE_LEN)}`;
    expect(sanitizeAvatarImage(huge)).toBeNull();
  });
});

describe('normalizeAnnotation', () => {
  test('keeps a pointer position as a 0-1 fraction', () => {
    expect(normalizeAnnotation({ shareId: 's', kind: 'pointer', x: 0.123456, y: 0.5 })).toEqual({
      shareId: 's',
      kind: 'pointer',
      x: 0.1235,
      y: 0.5,
    });
  });

  test('clamps out-of-range coordinates into the frame', () => {
    const a = normalizeAnnotation({ shareId: 's', kind: 'pointer', x: -3, y: 9 });
    expect(a).toMatchObject({ x: 0, y: 1 });
  });

  test('a pointer "off" needs no coordinates', () => {
    expect(normalizeAnnotation({ shareId: 's', kind: 'pointer', off: true })).toEqual({
      shareId: 's',
      kind: 'pointer',
      off: true,
    });
  });

  test('rejects a pointer without finite coordinates', () => {
    expect(normalizeAnnotation({ shareId: 's', kind: 'pointer' })).toBeNull();
    const p = { shareId: 's', kind: 'pointer' };
    expect(normalizeAnnotation({ ...p, x: Number.NaN, y: 0 })).toBeNull();
    expect(normalizeAnnotation({ ...p, x: '0.5', y: 0 })).toBeNull();
  });

  test('accepts a stroke chunk and normalises its points', () => {
    const a = normalizeAnnotation({
      shareId: 's',
      kind: 'stroke',
      id: 'a1',
      pts: [0, 0.5, 2, 1],
      end: true,
    });
    expect(a).toEqual({ shareId: 's', kind: 'stroke', id: 'a1', pts: [0, 0.5, 1, 1], end: true });
  });

  test('a stroke without end is not an end', () => {
    const a = normalizeAnnotation({ shareId: 's', kind: 'stroke', id: 'a1', pts: [0, 0] });
    expect(a?.end).toBe(false);
  });

  test('rejects malformed strokes (odd length, empty, too long, bad id, junk values)', () => {
    const base = { shareId: 's', kind: 'stroke', id: 'a1' };
    expect(normalizeAnnotation({ ...base, pts: [0.1] })).toBeNull();
    expect(normalizeAnnotation({ ...base, pts: [] })).toBeNull();
    const tooMany = new Array(ANNOTATE_MAX_POINTS * 2 + 2).fill(0);
    expect(normalizeAnnotation({ ...base, pts: tooMany })).toBeNull();
    expect(normalizeAnnotation({ ...base, id: 'has space', pts: [0, 0] })).toBeNull();
    expect(normalizeAnnotation({ ...base, id: 'x'.repeat(17), pts: [0, 0] })).toBeNull();
    expect(normalizeAnnotation({ ...base, pts: [0, 'a'] })).toBeNull();
  });

  test('rejects a missing or oversized shareId, unknown kinds and non-objects', () => {
    expect(normalizeAnnotation({ kind: 'pointer', x: 0, y: 0 })).toBeNull();
    const long = { shareId: 'x'.repeat(65), kind: 'pointer', x: 0, y: 0 };
    expect(normalizeAnnotation(long)).toBeNull();
    expect(normalizeAnnotation({ shareId: 's', kind: 'laser', x: 0, y: 0 })).toBeNull();
    expect(normalizeAnnotation(null)).toBeNull();
    expect(normalizeAnnotation('x')).toBeNull();
  });

  test('forwards nothing beyond the validated fields', () => {
    const a = normalizeAnnotation({ shareId: 's', kind: 'pointer', x: 0, y: 0, evil: '<script>' });
    expect(a).toEqual({ shareId: 's', kind: 'pointer', x: 0, y: 0 });
  });
});

describe('walls between players (blocked pairs)', () => {
  const m = (userId: string, x: number, blocked?: string[]): GroupMember => ({
    userId,
    x,
    y: 0,
    zoneId: null,
    blocked,
  });

  test('a pair one side reports as walled off stays apart however close they are', () => {
    const groups = computeProximityGroups([m('a', 0, ['b']), m('b', 20)], { sfuEnabled: true });
    expect(groups).toHaveLength(2);
  });

  test('a report from the other side blocks the pair too (either end is enough)', () => {
    const groups = computeProximityGroups([m('a', 0), m('b', 20, ['a'])], { sfuEnabled: true });
    expect(groups).toHaveLength(2);
  });

  test('a wall also splits a pair that was already together', () => {
    const groups = computeProximityGroups([m('a', 0, ['b']), m('b', 20)], {
      sfuEnabled: true,
      prevGroupMemberSets: [['a', 'b']],
      disconnectRadius: PROXIMITY_DISCONNECT_RADIUS,
    });
    expect(groups).toHaveLength(2);
  });

  test('only the listed pair is affected', () => {
    const groups = computeProximityGroups([m('a', 0, ['b']), m('b', 20), m('c', 40)], {
      sfuEnabled: true,
    });
    // a-b blocked, but c is next to both: all three still end up one call via c.
    expect(groups).toHaveLength(1);
  });

  test('meeting rooms ignore the report (zones are their own boundary)', () => {
    const a: GroupMember = { userId: 'a', x: 0, y: 0, zoneId: 'room', blocked: ['b'] };
    const b: GroupMember = { userId: 'b', x: 900, y: 0, zoneId: 'room' };
    expect(computeProximityGroups([a, b], { sfuEnabled: true })).toHaveLength(1);
  });
});

describe('normalizeOccludedIds', () => {
  test('keeps short strings, dropping duplicates', () => {
    expect(normalizeOccludedIds(['a', 'b', 'a'])).toEqual(['a', 'b']);
  });

  test('anything that is not a list is nobody', () => {
    expect(normalizeOccludedIds(undefined)).toEqual([]);
    expect(normalizeOccludedIds('a')).toEqual([]);
    expect(normalizeOccludedIds({ 0: 'a' })).toEqual([]);
  });

  test('drops non-strings, empty and over-long ids', () => {
    expect(normalizeOccludedIds([1, null, '', 'x'.repeat(65), 'ok'])).toEqual(['ok']);
  });

  test('caps the list', () => {
    const many = Array.from({ length: 200 }, (_, i) => `id${i}`);
    expect(normalizeOccludedIds(many)).toHaveLength(64);
  });
});
