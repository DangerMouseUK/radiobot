import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import {
  type AudioPlayer,
  AudioPlayerStatus,
  type AudioResource,
  createAudioPlayer,
  createAudioResource,
  type DiscordGatewayAdapterCreator,
  entersState,
  joinVoiceChannel,
  NetworkingStatusCode,
  NoSubscriberBehavior,
  type PlayerSubscription,
  StreamType,
  type VoiceConnection,
  VoiceConnectionDisconnectReason,
  type VoiceConnectionState,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { delay } from '../shared/async.ts';
import { RadioError } from '../shared/errors.ts';
import { type LiveCatchUp, type LiveQueue, type LiveQueueStats, liveQueueFrom } from './live-queue.ts';
import { PacketTiming, type PacketTimingSummary } from './packet-timing.ts';
import {
  openReceiverReport,
  type ReceiverReportReading,
  ReceiverReportTap,
  type ReportSocket,
  summarise,
} from './receiver-report.ts';

export interface VoiceLinkEvents {
  /** The connection is gone for good (destroyed, kicked, or reconnects exhausted). */
  lost: [reason: 'kicked' | 'destroyed' | 'reconnect_failed'];
  /** The audio player went idle while we expected audio (stream ended or errored). */
  audioEnded: [error: Error | null];
  /** Voice connection transiently lost and recovered. */
  reconnected: [];
  /** The voice WebSocket, UDP socket or DAVE session reported an error; recovery is automatic. */
  connectionError: [error: Error];
  /** The voice connection stopped being ready (a resume, a reconnect or a move). */
  interrupted: [info: VoiceInterruption];
  /** The voice connection is ready again after an interruption. */
  restored: [info: VoiceRestore];
  /**
   * The link is acting on a connection that isn't coming back by itself: not ready for
   * `VOICE_STUCK_MS` (`RESUME_STUCK_MS` for a resume), its resume refused by Discord's voice server, or
   * its voice session no longer valid (close code 4006).
   */
  recovering: [info: VoiceRecovery];
  /** The live queue dropped audio to stay near live (the connect burst, or a backlog after a break). */
  caughtUp: [event: LiveCatchUp];
  /**
   * The connection or the player changed state. Only for observers that mirror the link (the
   * voice worker pushes a fresh snapshot to the main thread); nothing listens in main-thread mode.
   */
  changed: [];
}

export interface VoiceInterruption {
  /** The connection's new status (`connecting`, `signalling`, `disconnected` …). */
  status: string;
  /** The library is resuming the same voice session (same UDP socket, keys and DAVE state). */
  resuming: boolean;
  /** The voice WebSocket's close code, when the interruption began with one. */
  closeCode: number | null;
}

export interface VoiceRestore {
  /** How long the connection was not ready, ms. */
  afterMs: number;
  /**
   * Audio the player read on and dropped while the connection was not ready, ms (0 when nothing was
   * playing). Playback stays live: the gap is heard, and the music has moved on by this much.
   */
  skippedMs: number;
  /** Audio the live queue dropped at the same moment, to get back to its cushion, ms. */
  caughtUpMs: number;
}

export interface VoiceRecovery {
  /**
   * `rejoin`: asks Discord for a voice server on the same connection (only when the library isn't
   * already waiting for one). `fresh`: the link gives the connection up and the session joins from
   * scratch (a new voice session, so a new voice server); straight away when the connection is
   * stuck in `signalling`, its resume was refused or its voice session is no longer valid, or after a
   * rejoin that didn't bring it back.
   */
  step: 'rejoin' | 'fresh';
  /**
   * `stuck`: not ready `VOICE_STUCK_MS` into the interruption (`RESUME_STUCK_MS` into one that began
   * as a resume, while the library is still waiting on Discord). `refused`: during the interruption,
   * Discord's voice server answered the voice WebSocket's handshake with an HTTP server error
   * (5xx, such as 521 or 522), so the library gave the resume up and is waiting on Discord again.
   * `invalid`: Discord's voice server closed the voice WebSocket with 4006 (the voice session is no
   * longer valid), so the library is waiting on Discord for an answer to the same voice join again.
   */
  cause: 'stuck' | 'refused' | 'invalid';
  /** The connection's status when the link acted (`signalling`, `connecting` …). */
  status: string;
  /** How long the connection had not been ready, ms. */
  afterMs: number;
}

/**
 * How long the voice connection may stay not ready after an interruption before the link steps in.
 * A reconnect after a disconnect is given 2 s plus 15 s for Ready (`#onDisconnected`), a first join
 * 20 s (`connect`), and a connection to a new voice server goes through the same identify, UDP and
 * DAVE set-up as a first join. 30 s lets all of those finish and still bounds the silence: without
 * it, a connection whose voice join Discord never answers (the library re-sends the gateway's voice
 * join once and then waits in `signalling` with no timeout of its own) stays silent until something
 * else happens, which can be hours. An interruption that began as a resume has a shorter limit,
 * `RESUME_STUCK_MS`.
 */
export const VOICE_STUCK_MS = 30_000;

/**
 * How long an interruption that began as a voice WebSocket resume may last while the library is
 * still waiting on Discord (its resume unanswered, or in `signalling` after giving it up) before the
 * link joins again from scratch. A resume that works is one TCP, TLS and WebSocket handshake to the
 * voice server the bot was already using, then one Resume and its answer: back in well under a
 * second (a quarter of a second at most, typically under a tenth). The library sets no time limit on
 * it (its WebSocket has no handshake timeout), so a voice server that has gone quiet holds the resume
 * open until the TCP connection gives up, or until the proxy in front of it gives up and answers with
 * an HTTP 522, about 20 s in; either way, the library then waits in `signalling` for a voice server
 * that, in that state, Discord doesn't send. 10 s is forty times the slowest resume that works,
 * outlasts three lost handshake packets (TCP retries a lost SYN after 1, 3 and 7 s) and the 5 s the
 * library's own guide allows a disconnected connection to start reconnecting, and is still half the
 * time to that 522. A resume cut short costs one fresh join, a few seconds; the link acts at most
 * once per interruption, and the session's reconnect backoff spaces out the fresh joins.
 */
export const RESUME_STUCK_MS = 10_000;

/** How long a rejoin is given to make the connection ready, ms. */
const REJOIN_WAIT_MS = 15_000;

/**
 * Discord's voice WebSocket close code for a voice session that is no longer valid. The library
 * doesn't resume after it (it resumes only after codes below 4000 and 4015): it closes its
 * networking, moves to `signalling` and sends the gateway the same voice join again, for the same
 * channel. The bot's voice state hasn't changed, so Discord doesn't answer it with a voice server.
 */
export const SESSION_NO_LONGER_VALID = 4006;

/** The `ws` library's error for a WebSocket handshake answered with an HTTP status other than 101. */
const HANDSHAKE_REFUSED = /^Unexpected server response: (\d{3})$/;

/**
 * The HTTP status of a voice WebSocket handshake that the server refused with a server error (5xx,
 * such as 521 or 522 from the proxy in front of a voice server), or null for any other error.
 */
export function refusedHandshakeStatus(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const match = HANDSHAKE_REFUSED.exec(error.message);
  const status = match ? Number(match[1]) : 0;
  return status >= 500 && status <= 599 ? status : null;
}

/** How a stream is to be played. */
export interface PlayOptions {
  /** How much audio arrives in one go, ms: an HLS segment's length; absent or 0 for a continuous stream. */
  chunkMs?: number;
}

export interface VoiceLinkStats {
  /** Round trip of the voice WebSocket heartbeat, ms. */
  wsPingMs: number | null;
  /** Discord voice server endpoint host (e.g. "c-abc01-….discord.media"). */
  endpoint: string | null;
  /** Opus packets sent to Discord on this connection. */
  packetsPlayed: number | null;
  /** Packets sent late while playing since the bot joined, and the longest gap between two. */
  packetTiming: PacketTimingSummary;
  /**
   * Silence the player has sent in place of audio for the current resource, ms: frames it had to
   * fill because no Opus packet was ready (null when not playing).
   */
  silenceMs: number | null;
  encryptionMode: string | null;
  status: string;
  /** The live queue of the stream playing: how far behind live, the cushion, catch-ups, drift (null when idle). */
  live: LiveQueueStats | null;
}

/** The minimal voice surface a session needs; faked in tests. */
export interface VoiceLink extends EventEmitter<VoiceLinkEvents> {
  readonly channelId: string;
  readonly ready: boolean;
  /** Plays Ogg Opus from `stream` through a live queue (src/voice/live-queue.ts). */
  play(stream: Readable, options?: PlayOptions): void;
  stopAudio(): void;
  /** Milliseconds of audio the player has sent for the current resource. */
  playbackMs(): number;
  playerStatus(): string;
  /** Debug information about the encryption/DAVE state where exposed. */
  encryption(): string;
  stats(): VoiceLinkStats;
  /**
   * Starts keeping the latest RTCP Receiver Report from Discord's voice server (one slot,
   * src/voice/receiver-report.ts). Idempotent. Only while `/radio stats` is open.
   */
  armReports(): void;
  /** Stops listening and forgets the report. Idempotent. */
  disarmReports(): void;
  /** Decrypts and reads the latest report, now. */
  receiverReport(): Promise<ReceiverReportReading>;
  /** Stops using this link without destroying the shared guild voice connection. */
  detach(): void;
  destroy(): void;
}

export type VoiceLinkFactory = (channel: VoiceBasedChannel) => Promise<VoiceLink>;

/** Where to join: plain values plus the gateway adapter, so the join can run on another thread. */
export interface VoiceJoinTarget {
  guildId: string;
  channelId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
}

/**
 * Frames without audio before the player gives up on a resource (20 ms each, so 25 s). It must
 * outlast the session watchdog (15 s stall threshold, checked every 5 s), so an output gap is
 * reported as STREAM_STALLED by the watchdog rather than ending the resource as STREAM_EOF.
 */
export const MAX_MISSED_FRAMES = 1250;

const noop = () => {};

/**
 * Connections that already have a fallback 'error' listener. An EventEmitter 'error' with no
 * listener throws, and @discordjs/voice re-emits WebSocket, UDP and DAVE errors on the
 * connection, so one guild's voice error would otherwise crash the whole process. The fallback
 * stays attached after a link detaches, because the connection is shared per guild.
 */
const guardedConnections = new WeakSet<VoiceConnection>();

export function guardConnection(connection: Pick<VoiceConnection, 'on'>): void {
  const key = connection as VoiceConnection;
  if (guardedConnections.has(key)) return;
  guardedConnections.add(key);
  connection.on('error', () => {
    /* handled by the link's own listener while attached; disconnect handling recovers */
  });
}

/** The timer of the link currently using each connection; a newer link on the same connection takes over. */
const packetTimings = new WeakMap<VoiceConnection, PacketTiming>();
const timedConnections = new WeakSet<VoiceConnection>();

/**
 * The player calls `dispatchAudio` every 20 ms while playing, and it returns true when a packet
 * went out, so wrapping it times every packet for one clock read each. Like the error guard, the
 * wrapper is added once and stays for the life of the shared connection.
 */
export function timePackets(connection: Pick<VoiceConnection, 'dispatchAudio'>): void {
  const key = connection as VoiceConnection;
  // If a library update renames the method, playback must not break; the count just stays at 0.
  if (timedConnections.has(key) || typeof connection.dispatchAudio !== 'function') return;
  timedConnections.add(key);
  const dispatch = connection.dispatchAudio.bind(connection);
  connection.dispatchAudio = () => {
    const sent = dispatch();
    if (sent) packetTimings.get(key)?.sent();
    return sent;
  };
}

/** Test seam: makes `timing` the timer for `connection`, as a new link does. */
export function setPacketTiming(connection: object, timing: PacketTiming): void {
  packetTimings.set(connection as VoiceConnection, timing);
}

/**
 * @discordjs/voice-backed link. Self-deafened (no inbound audio, PRD FR-003), unmuted,
 * DAVE end-to-end encryption enabled. Input is already Ogg Opus: the live queue demuxes it into
 * packets and the player sends them as they are — there is no second encode (PRD FR-007, NFR-06).
 *
 * While the voice connection is not ready (a voice WebSocket resume, a reconnect, a move) the
 * library sends nothing, and the player plays on regardless (`NoSubscriberBehavior.Play`): it reads
 * the station's audio and drops it, so playback stays at the live edge and the listener hears a
 * gap, never a growing delay.
 */
export class DiscordVoiceLink extends EventEmitter<VoiceLinkEvents> implements VoiceLink {
  readonly connection: VoiceConnection;
  readonly player: AudioPlayer;
  readonly #initialChannelId: string;
  #subscription: PlayerSubscription | undefined;
  #onConnectionState: ((oldState: VoiceConnectionState, newState: VoiceConnectionState) => void) | null =
    null;
  #onConnectionError: ((error: Error) => void) | null = null;
  #resource: AudioResource | null = null;
  /** The live queue of the stream playing (its source's packets, waiting for the player). */
  #queue: LiveQueue | null = null;
  #expectingAudio = false;
  #reconnecting = false;
  #destroyed = false;
  /**
   * Fires `VOICE_STUCK_MS` into an interruption (`RESUME_STUCK_MS` into one that began as a resume),
   * and every `VOICE_STUCK_MS` after, while not ready.
   */
  #stuckTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #timing = new PacketTiming();
  /**
   * The interruption in progress. `skippedMs` adds up the time the player actually spent playing
   * (reading and dropping), from its own state changes, so a Stop, a new station or playback that
   * starts part-way through is counted as it happened.
   */
  #outage: {
    since: number;
    skippedMs: number;
    /** When the player entered its current status during the outage. */
    mark: number;
    /** The interruption began as a voice WebSocket resume: the stuck timer's first look is sooner. */
    resume: boolean;
    /**
     * Why the connection can't come back by itself, found during the outage, while the link hasn't
     * acted on it yet: Discord's voice server refused a handshake (5xx), or closed the voice
     * WebSocket with 4006. Null when nothing says so (the stuck timer is then the only check).
     */
    pending: 'refused' | 'invalid' | null;
  } | null = null;
  /** The close code of the voice WebSocket that closed last, read when the interruption begins. */
  #closeCode: number | null = null;
  /** The voice WebSocket in use; a close from one the library has already replaced is ignored. */
  #socket: object | null = null;
  readonly #watchedSockets = new WeakSet<object>();
  /**
   * Discord's receiver reports, while `/radio stats` is open: the voice socket's listener and its
   * one slot, and the channel it was armed in. Null (no listener at all) the rest of the time.
   */
  #reports: { tap: ReceiverReportTap; channelId: string } | null = null;

  private constructor(connection: VoiceConnection, channelId: string) {
    super();
    this.connection = connection;
    this.#initialChannelId = channelId;
    this.player = createAudioPlayer({
      // Off: with it on, every player state change builds two JSON strings that nothing reads.
      debug: false,
      behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: MAX_MISSED_FRAMES },
    });
    this.#subscription = connection.subscribe(this.player);
    timePackets(connection);
    packetTimings.set(connection, this.#timing);

    this.player.on('stateChange', (oldState, newState) => {
      if (newState.status !== AudioPlayerStatus.Playing) this.#timing.pause();
      if (this.#outage && oldState.status !== newState.status) this.#account(oldState.status);
      this.emit('changed');
      if (
        newState.status === AudioPlayerStatus.Idle &&
        oldState.status !== AudioPlayerStatus.Idle &&
        this.#expectingAudio
      ) {
        this.#expectingAudio = false;
        this.emit('audioEnded', null);
      }
    });
    this.player.on('error', (err) => {
      if (this.#expectingAudio) {
        this.#expectingAudio = false;
        this.emit('audioEnded', err);
      }
    });

    this.#watchSocket(connection.state);
    this.#onConnectionState = (old, state) => {
      this.#watchSocket(state);
      const ready = state.status === VoiceConnectionStatus.Ready;
      if (!ready) this.#timing.pause();
      // A resume, a reconnect or a move: the report reader stops; the next Refresh starts it again.
      if (this.#reports && (!ready || this.channelId !== this.#reports.channelId)) this.disarmReports();
      if (
        old.status === VoiceConnectionStatus.Ready &&
        !ready &&
        state.status !== VoiceConnectionStatus.Destroyed
      ) {
        this.#interrupted(state);
      } else if (ready && this.#outage) this.#restored();
      this.emit('changed');
      if (state.status === VoiceConnectionStatus.Disconnected) {
        void this.#reconnect(() => this.#onDisconnected(state));
      } else if (state.status === VoiceConnectionStatus.Destroyed) this.#markLost('destroyed');
      else if (this.#outage?.pending) this.#actOnPending();
    };
    connection.on('stateChange', this.#onConnectionState);
    this.#onConnectionError = (error) => {
      this.emit('connectionError', error);
      this.#noteRefusal(error);
    };
    guardConnection(connection);
    connection.on('error', this.#onConnectionError);
  }

  /** Current channel; follows moves made by moderators (the connection's join config updates). */
  get channelId(): string {
    return this.connection.joinConfig.channelId ?? this.#initialChannelId;
  }

  detach(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#expectingAudio = false;
    this.#clearStuckTimer();
    try {
      this.player.stop(true);
    } catch {
      /* ignore */
    }
    this.#endQueue();
    this.disarmReports();
    this.#subscription?.unsubscribe();
    this.#releaseTiming();
    if (this.#onConnectionState) this.connection.off('stateChange', this.#onConnectionState);
    if (this.#onConnectionError) this.connection.off('error', this.#onConnectionError);
    this.removeAllListeners();
  }

  static async connect(target: VoiceJoinTarget, timeoutMs = 20_000): Promise<DiscordVoiceLink> {
    const connection = joinVoiceChannel({
      channelId: target.channelId,
      guildId: target.guildId,
      adapterCreator: target.adapterCreator,
      selfDeaf: true,
      selfMute: false,
      daveEncryption: true,
    });
    guardConnection(connection);
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, timeoutMs);
    } catch (err) {
      connection.destroy();
      throw new RadioError('VOICE_CONNECT_TIMEOUT', 'Could not connect to the voice channel in time.', {
        cause: err,
      });
    }
    return new DiscordVoiceLink(connection, target.channelId);
  }

  /**
   * Single-flight: a failed rejoin sets Disconnected again, and every such transition during an
   * outage would otherwise start another loop of its own. The stuck-connection recovery runs
   * through here too, so it never overlaps the reconnect loop.
   */
  async #reconnect(recover: () => Promise<void>): Promise<void> {
    if (this.#reconnecting || this.#destroyed) return;
    this.#reconnecting = true;
    try {
      await recover();
    } finally {
      this.#reconnecting = false;
    }
  }

  /**
   * Checks on the connection `ms` after it stopped being ready (`VOICE_STUCK_MS`, or
   * `RESUME_STUCK_MS` for a resume), then every `VOICE_STUCK_MS` while it still isn't. One timer per
   * interruption, nothing per packet.
   */
  #armStuckTimer(ms = VOICE_STUCK_MS): void {
    this.#clearStuckTimer();
    const timer = setTimeout(() => {
      this.#stuckTimer = null;
      this.#checkStuck();
    }, ms);
    timer.unref?.();
    this.#stuckTimer = timer;
  }

  /** The stuck timer fired: acts on a connection still not ready, or looks again later. */
  #checkStuck(): void {
    const outage = this.#outage;
    if (this.#destroyed || this.ready || !outage) return;
    const afterMs = this.#outageMs();
    // A resume the library has moved on from, to a connection that is getting somewhere (Discord sent a
    // voice server, and it is being set up afresh), is given the ordinary time, counted from the start.
    if (outage.resume && afterMs < VOICE_STUCK_MS && !this.#waitingOnDiscord()) {
      this.#armStuckTimer(VOICE_STUCK_MS - afterMs);
      return;
    }
    this.#armStuckTimer();
    // A recovery already under way (the reconnect loop after a disconnect) is bounded: look again later.
    if (this.#reconnecting) return;
    void this.#reconnect(() => this.#onStuck());
  }

  /**
   * Whether the library is waiting for an answer from Discord that it may never get: still on its
   * resume (the voice server hasn't answered the resume's new WebSocket), or in `signalling` (its
   * gateway voice join hasn't brought a voice server).
   */
  #waitingOnDiscord(): boolean {
    const state = this.connection.state;
    if (state.status === VoiceConnectionStatus.Signalling) return true;
    const net = 'networking' in state ? state.networking?.state : undefined;
    return net?.code === NetworkingStatusCode.Resuming;
  }

  #clearStuckTimer(): void {
    if (this.#stuckTimer) clearTimeout(this.#stuckTimer);
    this.#stuckTimer = null;
  }

  /**
   * The connection has been not ready for `VOICE_STUCK_MS` (`RESUME_STUCK_MS` for a resume) and
   * nothing else is recovering it: it is waiting on Discord for something that isn't coming.
   *
   * In `signalling` (the usual case: a resume whose own socket closed or was refused), the library
   * has already sent the gateway's voice join and is waiting for a voice server. A `rejoin()` would
   * only send the same join again, and Discord didn't answer the first, so the link gives the
   * connection up at once and the session's handling of a lost link joins again from scratch (a new
   * voice session, so a new voice server), with its own backoff and notice if Discord's voice
   * service is down. The same goes for a resume still waiting on its voice server: a rejoin would
   * drop it to wait on the gateway in the same way, so the link joins again from scratch at once.
   *
   * In any other status (typically `connecting`: the library has a voice server, but its networking
   * never became ready, as after a move whose reconnect stalls) the library hasn't asked Discord for
   * anything, so a rejoin on the same connection is a real step and doesn't leave the channel. If
   * that isn't ready within `REJOIN_WAIT_MS`, the link gives the connection up as above.
   */
  async #onStuck(): Promise<void> {
    if (!this.#waitingOnDiscord()) {
      this.emit('recovering', {
        step: 'rejoin',
        cause: 'stuck',
        status: this.connection.state.status,
        afterMs: this.#outageMs(),
      });
      this.connection.rejoin();
      try {
        await entersState(this.connection, VoiceConnectionStatus.Ready, REJOIN_WAIT_MS);
        this.emit('reconnected');
        return;
      } catch {
        /* still not ready */
      }
      if (this.#destroyed || this.connection.state.status === VoiceConnectionStatus.Destroyed) return;
    }
    this.#joinAfresh('stuck');
  }

  /**
   * Gives the connection up as `reconnect_failed`, so the session's handling of a lost link joins
   * again from scratch (a new voice session, so a new voice server), with its own backoff and notice.
   */
  #joinAfresh(cause: VoiceRecovery['cause']): void {
    this.emit('recovering', {
      step: 'fresh',
      cause,
      status: this.connection.state.status,
      afterMs: this.#outageMs(),
    });
    this.#markLost('reconnect_failed');
    this.destroy();
  }

  /** How long the connection has not been ready, ms (0 outside an interruption). */
  #outageMs(): number {
    return Math.max(0, Date.now() - (this.#outage?.since ?? Date.now()));
  }

  /**
   * An error from the connection during an interruption. Only a handshake that Discord's voice
   * server refused with a server error (5xx) counts: an error outside an interruption, or any other
   * error, is left to the library and the stuck timer.
   */
  #noteRefusal(error: Error): void {
    if (this.#destroyed || !this.#outage || this.ready) return;
    if (refusedHandshakeStatus(error) === null) return;
    this.#outage.pending ??= 'refused';
    this.#actOnPending();
  }

  /**
   * The resume's handshake was refused, or Discord's voice server closed the voice WebSocket with
   * 4006 (the voice session is no longer valid). Either way the library closes its networking,
   * re-sends the gateway's voice join and waits in `signalling` for a voice server, with no timeout
   * of its own: the case the stuck timer finds later. Both say the connection isn't coming back, so
   * the link joins again from scratch now, once the connection is in `signalling` (a refusal's error
   * comes just before the close that puts it there). Once per interruption, and never while a
   * reconnect is under way; the session's backoff spaces out the fresh joins. The stuck timer stays
   * armed as the backstop for a connection that hangs without either.
   */
  #actOnPending(): void {
    const outage = this.#outage;
    const cause = outage?.pending;
    if (!cause || this.#destroyed || this.ready || this.#reconnecting) return;
    if (this.connection.state.status !== VoiceConnectionStatus.Signalling) return;
    outage.pending = null;
    // Deferred: this runs inside the library's own handling of the close, which goes on to send the
    // gateway's voice join from the state it has just set; a connection destroyed under it would throw.
    queueMicrotask(() => {
      if (this.#outage !== outage || this.#destroyed || this.ready || this.#reconnecting) return;
      if (this.connection.state.status !== VoiceConnectionStatus.Signalling) return;
      void this.#reconnect(async () => this.#joinAfresh(cause));
    });
  }

  async #onDisconnected(state: {
    reason?: VoiceConnectionDisconnectReason;
    closeCode?: number;
  }): Promise<void> {
    if (this.#destroyed) return;
    if (state.reason === VoiceConnectionDisconnectReason.WebSocketClose && state.closeCode === 4014) {
      // 4014: removed from the channel — either moved (reconnects by itself) or kicked.
      try {
        await entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000);
        this.emit('reconnected');
      } catch {
        this.#markLost('kicked');
        this.destroy();
      }
      return;
    }
    for (let attempt = 0; attempt < 5 && !this.#destroyed; attempt++) {
      await delay((attempt + 1) * 2_000);
      if (this.#destroyed || this.connection.state.status === VoiceConnectionStatus.Destroyed) return;
      if (this.connection.state.status !== VoiceConnectionStatus.Disconnected) {
        try {
          await entersState(this.connection, VoiceConnectionStatus.Ready, REJOIN_WAIT_MS);
          this.emit('reconnected');
          return;
        } catch {
          /* try again */
        }
        // Detached or destroyed while waiting: the connection belongs to someone else now.
        if (this.#destroyed) return;
      }
      this.connection.rejoin();
      try {
        await entersState(this.connection, VoiceConnectionStatus.Ready, REJOIN_WAIT_MS);
        this.emit('reconnected');
        return;
      } catch {
        /* next attempt */
      }
    }
    this.#markLost('reconnect_failed');
    this.destroy();
  }

  /**
   * Notes the close code of each voice WebSocket the connection uses. The listener goes first, so
   * the code is known before the library reacts to the close (and moves the connection on). A 4006
   * from the socket of a resume already under way is noted on the outage straight away; one that
   * starts an interruption is read when it begins.
   */
  #watchSocket(state: VoiceConnectionState): void {
    const net = 'networking' in state ? state.networking?.state : undefined;
    const ws = net && 'ws' in net ? (net.ws as unknown) : undefined;
    if (!(ws instanceof EventEmitter)) return;
    this.#socket = ws;
    if (this.#watchedSockets.has(ws)) return;
    this.#watchedSockets.add(ws);
    ws.prependOnceListener('close', (event: { code?: unknown } | undefined) => {
      // The library closes a socket it has replaced (code 1000) after the fact: that isn't news.
      if (this.#socket !== ws) return;
      this.#closeCode = typeof event?.code === 'number' ? event.code : null;
      if (this.#closeCode === SESSION_NO_LONGER_VALID && this.#outage) this.#outage.pending ??= 'invalid';
    });
  }

  /**
   * The connection stopped being ready. While it isn't, the library sends nothing; the player
   * plays on, reading the station's audio and dropping it, so playback stays live. Nothing is held.
   */
  #interrupted(state: VoiceConnectionState): void {
    const net = 'networking' in state ? state.networking?.state : undefined;
    const resuming = net?.code === NetworkingStatusCode.Resuming;
    const closeCode = this.#closeCode;
    this.#closeCode = null;
    const now = Date.now();
    const pending = closeCode === SESSION_NO_LONGER_VALID ? 'invalid' : null;
    this.#outage = { since: now, skippedMs: 0, mark: now, resume: resuming, pending };
    this.#armStuckTimer(resuming ? RESUME_STUCK_MS : VOICE_STUCK_MS);
    this.emit('interrupted', { status: state.status, resuming, closeCode });
  }

  /**
   * Ready again. The listener has just heard a gap, so the live queue drops any audio that piled up
   * past its cushion now, where the cut is hidden, rather than as a cut of its own later.
   */
  #restored(): void {
    this.#clearStuckTimer();
    this.#account(this.player.state.status);
    const outage = this.#outage!;
    this.#outage = null;
    this.#closeCode = null;
    const afterMs = Math.max(0, Date.now() - outage.since);
    const caughtUpMs = this.#queue?.catchUp('resume') ?? 0;
    this.emit('restored', { afterMs, skippedMs: outage.skippedMs, caughtUpMs });
  }

  /**
   * During an outage, adds the time since the last mark to the audio skipped if the player was
   * playing (reading and dropping) through it.
   */
  #account(status: AudioPlayerStatus): void {
    const outage = this.#outage!;
    const now = Date.now();
    const spent = Math.max(0, now - outage.mark);
    outage.mark = now;
    if (status === AudioPlayerStatus.Playing) outage.skippedMs += spent;
  }

  /** Lets go of the live queue, which closes the stream it reads (after the player has moved on). */
  #endQueue(): void {
    const queue = this.#queue;
    this.#queue = null;
    if (queue && !queue.destroyed) queue.destroy();
  }

  #markLost(reason: 'kicked' | 'destroyed' | 'reconnect_failed'): void {
    if (this.listenerCount('lost') === 0) return;
    this.#expectingAudio = false;
    this.emit('lost', reason);
    this.removeAllListeners('lost');
  }

  get ready(): boolean {
    return this.connection.state.status === VoiceConnectionStatus.Ready;
  }

  /**
   * Plays the Ogg Opus in `stream` through a new live queue, which reads it eagerly and hands the
   * player one packet per 20 ms frame (`StreamType.Opus`: no further processing in the library).
   */
  play(stream: Readable, options?: PlayOptions): void {
    const previous = this.#queue;
    const queue = liveQueueFrom(stream, {
      chunkMs: options?.chunkMs,
      onCatchUp: (event) => {
        if (this.#queue === queue) this.emit('caughtUp', event);
      },
    });
    // The player reports the queue's errors while it plays it; this only keeps a late one from throwing.
    queue.on('error', noop);
    const resource = createAudioResource(queue, { inputType: StreamType.Opus, inlineVolume: false });
    this.#queue = queue;
    this.#resource = resource;
    this.#expectingAudio = true;
    this.player.play(resource);
    // Only now that the player has moved on to the new resource: the old one ending is no news.
    if (previous && !previous.destroyed) previous.destroy();
  }

  stopAudio(): void {
    this.#expectingAudio = false;
    this.player.stop(true);
    this.#resource = null;
    this.#endQueue();
  }

  playbackMs(): number {
    return this.#resource?.playbackDuration ?? 0;
  }

  playerStatus(): string {
    return this.player.state.status;
  }

  stats(): VoiceLinkStats {
    const ping = this.connection.ping;
    const state = this.connection.state;
    let endpoint: string | null = null;
    let packetsPlayed: number | null = null;
    let encryptionMode: string | null = null;
    if (state.status === VoiceConnectionStatus.Ready) {
      const net = state.networking.state;
      if ('connectionOptions' in net && net.connectionOptions)
        endpoint = net.connectionOptions.endpoint ?? null;
      if ('connectionData' in net && net.connectionData) {
        const data = net.connectionData as { packetsPlayed?: number; encryptionMode?: string };
        packetsPlayed = typeof data.packetsPlayed === 'number' ? data.packetsPlayed : null;
        encryptionMode = data.encryptionMode ?? null;
      }
    }
    return {
      wsPingMs: ping.ws ?? null,
      endpoint,
      packetsPlayed,
      packetTiming: this.#timing.summary(),
      silenceMs: this.#silenceMs(),
      encryptionMode,
      status: state.status,
      live: this.#queue?.stats() ?? null,
    };
  }

  /**
   * The player counts every frame it sends, the resource only those it had audio for, so the
   * difference is the silence it filled in. Read here, when asked: nothing is added per packet.
   */
  #silenceMs(): number | null {
    const state = this.player.state;
    if (state.status !== AudioPlayerStatus.Playing) return null;
    return Math.max(0, state.playbackDuration - state.resource.playbackDuration);
  }

  /** The voice UDP socket while the connection is ready, else null. */
  #readySocket(): ReportSocket | null {
    const state = this.connection.state;
    if (state.status !== VoiceConnectionStatus.Ready) return null;
    const net = state.networking.state;
    if (net.code !== NetworkingStatusCode.Ready) return null;
    const udp = 'udp' in net ? (net.udp as unknown) : undefined;
    return udp instanceof EventEmitter ? (udp as ReportSocket) : null;
  }

  armReports(): void {
    if (this.#destroyed) return;
    const socket = this.#readySocket();
    if (!socket) return;
    const current = this.#reports;
    if (current?.tap.socket === socket && current.channelId === this.channelId) return;
    this.disarmReports();
    this.#reports = { tap: new ReceiverReportTap(socket), channelId: this.channelId };
  }

  disarmReports(): void {
    this.#reports?.tap.close();
    this.#reports = null;
  }

  async receiverReport(): Promise<ReceiverReportReading> {
    const armed = this.#reports;
    if (!armed) return { state: 'off' };
    // Moved on since it was armed (resumed, reconnected, moved): that socket's reports no longer apply.
    if (this.#readySocket() !== armed.tap.socket || this.channelId !== armed.channelId) {
      this.disarmReports();
      return { state: 'off' };
    }
    const latest = armed.tap.latest();
    if (!latest) return { state: 'waiting' };
    const state = this.connection.state;
    const net = state.status === VoiceConnectionStatus.Ready ? state.networking.state : null;
    const data = (net && 'connectionData' in net ? net.connectionData : null) as {
      encryptionMode?: string;
      secretKey?: Uint8Array;
      ssrc?: number;
      sequence?: number;
      packetsPlayed?: number;
    } | null;
    if (!data?.encryptionMode || !data.secretKey) {
      return { state: 'unreadable', reason: 'the connection has no encryption key yet' };
    }
    const block = await openReceiverReport(latest.packet, data.encryptionMode, data.secretKey, data.ssrc);
    if (!block) {
      return { state: 'unreadable', reason: `it could not be decrypted (${data.encryptionMode})` };
    }
    const sequence =
      typeof data.sequence === 'number' && typeof data.packetsPlayed === 'number'
        ? { next: data.sequence, sent: data.packetsPlayed }
        : null;
    return { state: 'ok', report: summarise(block, latest.ageMs, sequence) };
  }

  #releaseTiming(): void {
    if (packetTimings.get(this.connection) === this.#timing) packetTimings.delete(this.connection);
  }

  encryption(): string {
    const code = this.connection.voicePrivacyCode;
    return code
      ? `DAVE end-to-end encrypted (privacy code ${code})`
      : 'Encrypted in transit; DAVE end-to-end encryption not used for this call';
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#expectingAudio = false;
    this.#clearStuckTimer();
    try {
      this.player.stop(true);
    } catch {
      /* ignore */
    }
    this.#endQueue();
    this.disarmReports();
    this.#releaseTiming();
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    if (this.#onConnectionError) this.connection.off('error', this.#onConnectionError);
    this.#markLost('destroyed');
    this.removeAllListeners();
  }
}

/** Main-thread mode: the voice connection and player run on the thread that runs everything else. */
export const discordVoiceLinkFactory: VoiceLinkFactory = (channel) =>
  DiscordVoiceLink.connect({
    guildId: channel.guild.id,
    channelId: channel.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
  });
