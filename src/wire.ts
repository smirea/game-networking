import type { Patch } from "./patch.ts";
import { ID_PATTERN } from "./signal-protocol.ts";
import { MAX_FRAME_BYTES } from "./transport.ts";
import { NetError, type PeerId, type PeerInfo } from "./types.ts";

export type ReliableWire =
  /** `seq` is the change the state this peer holds was left by, when it holds one. */
  | { t: "hello"; name: string; seq?: number }
  | { t: "rename"; name: string }
  | { t: "roster"; peers: PeerInfo[] }
  | { t: "msg"; d: unknown }
  /** The whole state, as it stood after the host's change number `seq`. */
  | { t: "state"; seq: number; state: unknown }
  /** What change `seq` did to the state this peer was last sent, which was change `base`. */
  | { t: "patch"; seq: number; base: number; patch: Patch[] }
  /** A peer that cannot apply a patch asks for the whole state. */
  | { t: "resync" }
  /** A host that learns a peer holds a newer state than its own asks for it, and the peer answers with `state`. */
  | { t: "want" }
  | { t: "replaced" }
  | { t: "removed"; reason: string };

/** `from` is set only host to peer. The host never trusts a peer's claim and uses the link's id. */
export type LossyWire = { d: unknown; from?: PeerId };

const MORE = 0;
const LAST = 1;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The reliable lane is ordered and a message's frames are sent back to back, so one header byte saying whether more
 * frames follow is all reassembly needs.
 */
export function encodeReliable(wire: ReliableWire): Uint8Array[] {
  const bytes = encoder.encode(JSON.stringify(wire));
  const body = MAX_FRAME_BYTES - 1;
  const frames: Uint8Array[] = [];
  for (let offset = 0; ; offset += body) {
    const end = Math.min(offset + body, bytes.length);
    const frame = new Uint8Array(1 + end - offset);
    frame[0] = end === bytes.length ? LAST : MORE;
    frame.set(bytes.subarray(offset, end), 1);
    frames.push(frame);
    if (end === bytes.length) return frames;
  }
}

export function createReassembler() {
  let parts: Uint8Array[] = [];
  let size = 0;
  return {
    push(frame: Uint8Array): ReliableWire | undefined {
      parts.push(frame.subarray(1));
      size += frame.length - 1;
      if (size > MAX_MESSAGE_BYTES) {
        parts = [];
        size = 0;
        throw new NetError("protocol", `Message exceeds ${MAX_MESSAGE_BYTES} bytes`);
      }
      if (frame[0] !== LAST) return undefined;
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      parts = [];
      size = 0;
      return parseReliable(decodeJson(bytes));
    },
  };
}

export function encodeLossy(wire: LossyWire): Uint8Array {
  const frame = encoder.encode(JSON.stringify(wire));
  if (frame.length > MAX_FRAME_BYTES)
    throw new RangeError(`Presence must encode to at most ${MAX_FRAME_BYTES} bytes`);
  return frame;
}

export function decodeLossy(frame: Uint8Array): LossyWire {
  const raw = decodeJson(frame);
  if (!isRecord(raw) || !("d" in raw)) throw new NetError("protocol", "Malformed presence frame");
  if (raw.from === undefined) return { d: raw.d };
  if (isPeerId(raw.from)) return { d: raw.d, from: raw.from };
  throw new NetError("protocol", "Malformed presence sender");
}

function parseReliable(raw: unknown): ReliableWire {
  if (isRecord(raw)) {
    if (raw.t === "hello" && typeof raw.name === "string")
      return isCount(raw.seq)
        ? { t: "hello", name: raw.name, seq: raw.seq }
        : { t: "hello", name: raw.name };
    if (raw.t === "rename" && typeof raw.name === "string")
      return { t: "rename", name: raw.name };
    if (raw.t === "roster" && Array.isArray(raw.peers) && raw.peers.every(isPeerInfo))
      return { t: "roster", peers: raw.peers };
    if (raw.t === "msg" && "d" in raw) return { t: "msg", d: raw.d };
    if (raw.t === "state" && isCount(raw.seq) && "state" in raw)
      return { t: "state", seq: raw.seq, state: raw.state };
    if (
      raw.t === "patch" &&
      isCount(raw.seq) &&
      isCount(raw.base) &&
      Array.isArray(raw.patch) &&
      raw.patch.every(isPatch)
    )
      return { t: "patch", seq: raw.seq, base: raw.base, patch: raw.patch };
    if (raw.t === "resync") return { t: "resync" };
    if (raw.t === "want") return { t: "want" };
    if (raw.t === "replaced") return { t: "replaced" };
    if (raw.t === "removed" && typeof raw.reason === "string")
      return { t: "removed", reason: raw.reason };
  }
  throw new NetError("protocol", "Malformed reliable frame");
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new NetError("protocol", "Frame is not valid JSON", { cause: error });
  }
}

/** The fields a frame may carry, none of them checked yet. Named, so a game's strictest compiler settings pass. */
type Raw = Partial<
  Record<
    | "t"
    | "name"
    | "peers"
    | "d"
    | "from"
    | "seq"
    | "base"
    | "state"
    | "patch"
    | "reason"
    | "p"
    | "id"
    | "connected",
    unknown
  >
>;

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPatch(value: unknown): value is Patch {
  return (
    isRecord(value) &&
    Array.isArray(value.p) &&
    value.p.every((key) => typeof key === "string" || isCount(key))
  );
}

function isPeerId(value: unknown): value is PeerId {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isPeerInfo(value: unknown): value is PeerInfo {
  return (
    isRecord(value) &&
    isPeerId(value.id) &&
    typeof value.name === "string" &&
    typeof value.connected === "boolean"
  );
}
