/**
 * Clean audio engine — YouTube Music playback ONLY.
 *
 * No procedural rain/thunder synthesis (removed by design). The page's own
 * media element is tapped and routed through a 10-band BiquadFilterNode EQ,
 * then out to a selectable DAC/output device via AudioContext.setSinkId().
 */

export interface AudioEngine {
  attach(el: HTMLMediaElement): boolean;
  detach(): void;
  setBand(index: number, gainDb: number): void;
  setSink(deviceId: string): Promise<boolean>;
  listDevices(): Promise<MediaDeviceInfo[]>;
  /** Must be called from a user gesture; until then the EQ cannot pass sound. */
  resume(): Promise<boolean>;
  running(): boolean;
  attachedElement(): HTMLMediaElement | null;
  /** Fills `out` with frequency bins for the visualizer; false when silent. */
  levels(out: Uint8Array): boolean;
  analyserBins: number;
  bandCount: number;
}

const BAND_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BAND_TYPES: BiquadFilterType[] = [
  'lowshelf',
  'peaking',
  'peaking',
  'peaking',
  'peaking',
  'peaking',
  'peaking',
  'peaking',
  'peaking',
  'highshelf',
];

/** Reads the context state without TypeScript narrowing the union away. */
function stateOf(c: AudioContext): string {
  return c.state;
}

/** 128-point FFT -> 64 usable bins, one per visualizer bar. */
const FFT_SIZE = 128;

export function createAudioEngine(): AudioEngine {
  let ctx: AudioContext | null = null;
  let filters: BiquadFilterNode[] = [];
  let analyser: AnalyserNode | null = null;
  let source: MediaElementAudioSourceNode | null = null;
  let attached: HTMLMediaElement | null = null;

  function ensureCtx(): AudioContext {
    if (!ctx) {
      ctx = new AudioContext();
      filters = BAND_FREQS.map((freq, i) => {
        const b = ctx!.createBiquadFilter();
        b.type = BAND_TYPES[i];
        b.frequency.value = freq;
        if (BAND_TYPES[i] === 'peaking') b.Q.value = 1.1;
        b.gain.value = 0;
        return b;
      });
      analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      analyser.smoothingTimeConstant = 0.66;
      analyser.minDecibels = -88;
      analyser.maxDecibels = -10;
      // Series chain: source -> band0 -> ... -> band9 -> analyser -> destination
      for (let i = 0; i < filters.length - 1; i++) filters[i].connect(filters[i + 1]);
      filters[filters.length - 1].connect(analyser);
      analyser.connect(ctx.destination);
    }
    return ctx;
  }

  return {
    bandCount: BAND_FREQS.length,

    attach(el: HTMLMediaElement): boolean {
      try {
        const c = ensureCtx();
        // createMediaElementSource is one-shot: routing audio into a suspended
        // context would leave the user with silence, so wait until the context
        // is actually running (a real click/keypress is what starts it).
        if (stateOf(c) !== 'running') {
          void c.resume();
          return false;
        }
        source = c.createMediaElementSource(el);
        source.connect(filters[0]);
        attached = el;
        return true;
      } catch {
        // Element already has a source, or the browser refused the tap.
        return false;
      }
    },

    detach(): void {
      try {
        source?.disconnect();
      } catch {
        /* noop */
      }
      source = null;
      attached = null;
    },

    setBand(index: number, gainDb: number): void {
      const f = filters[index];
      if (f && ctx) f.gain.setTargetAtTime(gainDb, ctx.currentTime, 0.03);
    },

    async setSink(deviceId: string): Promise<boolean> {
      const c = ensureCtx();
      try {
        await (c as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
        return true;
      } catch {
        return false;
      }
    },

    async resume(): Promise<boolean> {
      if (!ctx) return false;
      if (stateOf(ctx) === 'running') return true;
      try {
        await ctx.resume();
      } catch {
        /* resume is refused until the page has had a user gesture */
      }
      return stateOf(ctx) === 'running';
    },

    running(): boolean {
      return !!ctx && stateOf(ctx) === 'running';
    },

    attachedElement(): HTMLMediaElement | null {
      return attached;
    },

    levels(out: Uint8Array): boolean {
      if (!analyser) ensureCtx();
      if (!analyser || !ctx) return false;
      analyser.getByteFrequencyData(out as Uint8Array<ArrayBuffer>);
      // A running context with a tapped media element is the only case where the
      // bins mean anything; otherwise the visualizer idles on its own wave.
      return stateOf(ctx) === 'running' && attached !== null;
    },

    analyserBins: FFT_SIZE / 2,

    async listDevices(): Promise<MediaDeviceInfo[]> {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audiooutput');
    },
  };
}