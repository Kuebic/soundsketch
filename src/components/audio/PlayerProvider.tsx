import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAction } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../../convex/_generated/api';
import { PlayerContext, type Player } from '@/hooks/usePlayer';
import { loadCachedUrl, peekCachedUrl, versionStreamKey } from '@/hooks/useSignedUrl';
import { claimAudioFocus, releaseAudioFocus } from '@/lib/audioFocus';
import { buildQueue, nextIndex, previousTarget, type QueueItem } from '@/lib/queue';
import type { VersionId } from '@/types';

interface QueueState {
  queue: QueueItem[];
  index: number;
  /** Bumped whenever a queue item should (re)start loading. */
  playId: number;
  /** The list the queue was taken from, when the caller named it. */
  source: string | null;
  /** The last item finished or was skipped; cleared when playback starts again. */
  ended: boolean;
}

/** Seconds before the current item ends that the next one starts under its tail. */
const OVERLAP_SECONDS = 0.5;

/** Stop an element and drop its media. */
function clearElement(el: HTMLAudioElement) {
  el.pause();
  if (el.hasAttribute('src')) {
    el.removeAttribute('src');
    el.load();
  }
}

/**
 * Owns the audio the queue plays through. Mounted above the routes so
 * playback continues across pages.
 *
 * Two elements take turns: the active one plays the current item while the
 * standby one preloads the next, and starts it just before the current one
 * ends. Android mutes a backgrounded browser that goes silent between tracks,
 * so the handoff must never leave a gap.
 */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const getStreamUrl = useAction(api.r2.getVersionStreamUrl);
  const getStreamUrlRef = useRef(getStreamUrl);
  getStreamUrlRef.current = getStreamUrl;

  const [players] = useState(() => [new Audio(), new Audio()] as const);
  const activeRef = useRef(0);
  const active = useCallback(() => players[activeRef.current], [players]);
  const standby = useCallback(() => players[1 - activeRef.current], [players]);
  // The item the standby element holds, once its media is set.
  const standbyItemRef = useRef<QueueItem | null>(null);
  // The standby element is still playing the previous item's tail.
  const retiringRef = useRef(false);
  const preloadTokenRef = useRef(0);

  const [{ queue, index, playId, source, ended }, setQueueState] = useState<QueueState>({
    queue: [],
    index: 0,
    playId: 0,
    source: null,
    ended: false,
  });
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(1);

  const current: QueueItem | null = queue[index] ?? null;
  const currentRef = useRef<QueueItem | null>(current);
  currentRef.current = current;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  // The item whose media the active element holds. Lags currentRef between a
  // new selection and its load effect, when the old media's events must not advance the queue.
  const mediaItemRef = useRef<QueueItem | null>(null);
  // The item a handoff already started, so the load effect leaves it playing.
  const handedOffRef = useRef<QueueItem | null>(null);
  // Shared synchronous token invalidated on every item switch, unmount, or close().
  const loadTokenRef = useRef(0);
  const pendingMetadataListenerRef = useRef<{ el: HTMLAudioElement; fn: () => void } | null>(null);
  // One fresh-URL retry per item, for stream URLs that expired mid-listen.
  const retriedRef = useRef(false);

  const invalidatePendingLoad = useCallback(() => {
    loadTokenRef.current += 1;
    const pending = pendingMetadataListenerRef.current;
    if (pending) {
      pending.el.removeEventListener('loadedmetadata', pending.fn);
      pendingMetadataListenerRef.current = null;
    }
  }, []);

  const loadUrl = useCallback(
    (versionId: VersionId, fresh = false) =>
      loadCachedUrl(versionStreamKey(versionId), () => getStreamUrlRef.current({ versionId }), fresh),
    []
  );

  const next = useCallback(() => {
    setQueueState((s) => {
      const i = nextIndex(s.index, s.queue.length);
      return i === null ? s : { ...s, index: i, playId: s.playId + 1 };
    });
  }, []);

  /** The current item is over (played out or unplayable): move on, or mark the queue ended. */
  const advance = useCallback(() => {
    setQueueState((s) => {
      const i = nextIndex(s.index, s.queue.length);
      return i === null ? { ...s, ended: true } : { ...s, index: i, playId: s.playId + 1 };
    });
  }, []);

  const skip = useCallback(
    (item: QueueItem) => {
      toast.error(`Couldn't play "${item.title}"`);
      advance();
    },
    [advance]
  );

  /** The queue item after the one playing. Reads refs, so it is right before a render catches up. */
  const itemAfterCurrent = useCallback((): QueueItem | null => {
    const q = queueRef.current;
    const i = currentRef.current ? q.indexOf(currentRef.current) : -1;
    if (i === -1) return null;
    const n = nextIndex(i, q.length);
    return n === null ? null : q[n];
  }, []);

  /** Drop whatever the standby element holds: a preload or a previous item's tail. */
  const resetStandby = useCallback(() => {
    preloadTokenRef.current += 1;
    standbyItemRef.current = null;
    retiringRef.current = false;
    clearElement(standby());
  }, [standby]);

  /** Load the next item into the standby element, so it can start without a network wait. */
  const preloadNext = useCallback(() => {
    if (retiringRef.current) return; // the tail's 'ended' calls this again
    const item = itemAfterCurrent();
    if (item && standbyItemRef.current === item) return;
    resetStandby();
    if (!item) return;
    const token = preloadTokenRef.current;
    loadUrl(item.versionId).then(
      (url) => {
        if (preloadTokenRef.current !== token) return;
        const el = standby();
        el.preload = 'auto';
        el.src = url;
        standbyItemRef.current = item;
      },
      () => {}
    );
  }, [itemAfterCurrent, loadUrl, resetStandby, standby]);

  /** Stop the previous item's tail (it ended, failed or was paused) and preload the next item in its place. */
  const releaseTail = useCallback(() => {
    resetStandby();
    preloadNext();
  }, [preloadNext, resetStandby]);

  /**
   * Start the preloaded next item on the standby element and make it active.
   * The old element plays out whatever is left of its item. False when the
   * next item is not preloaded.
   */
  const handOff = useCallback((): boolean => {
    const item = itemAfterCurrent();
    const incoming = standby();
    if (!item || standbyItemRef.current !== item || incoming.error) return false;
    const outgoing = active();
    invalidatePendingLoad();
    retriedRef.current = false;
    activeRef.current = 1 - activeRef.current;
    standbyItemRef.current = null;
    retiringRef.current = !outgoing.paused && !outgoing.ended;
    if (!retiringRef.current) clearElement(outgoing);
    currentRef.current = item;
    mediaItemRef.current = item;
    handedOffRef.current = item;
    incoming.play().catch(() => {});
    setCurrentTime(incoming.currentTime);
    setDuration(Number.isFinite(incoming.duration) ? incoming.duration : 0);
    advance();
    return true;
  }, [active, advance, invalidatePendingLoad, itemAfterCurrent, standby]);

  // Load and start the current item whenever one is (re)started.
  useEffect(() => {
    const item = currentRef.current;
    if (!item) return;

    const handedOff = handedOffRef.current === item;
    handedOffRef.current = null;
    if (handedOff) {
      preloadNext();
      return invalidatePendingLoad;
    }

    invalidatePendingLoad();
    resetStandby();
    const audio = active();
    const token = loadTokenRef.current;
    retriedRef.current = false;
    // Drop the previous item's media, so a failed load cannot leave the bar
    // replaying the last track under this one's name.
    clearElement(audio);
    mediaItemRef.current = null;
    // load() discards the pause event queued by clearElement, so say it ourselves.
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);

    loadUrl(item.versionId).then(
      (url) => {
        if (loadTokenRef.current !== token) return;
        audio.src = url;
        mediaItemRef.current = item;
        // Media failures arrive as 'error' events; a blocked autoplay just stays paused.
        audio.play().catch(() => {});
        preloadNext();
      },
      () => {
        if (loadTokenRef.current === token) skip(item);
      }
    );

    return () => {
      invalidatePendingLoad();
    };
  }, [playId, active, invalidatePendingLoad, loadUrl, preloadNext, resetStandby, skip]);

  useEffect(() => {
    const pauseAll = () => {
      active().pause();
      if (retiringRef.current) releaseTail();
    };

    const onPlay = (e: Event) => {
      if (e.currentTarget !== active()) return;
      claimAudioFocus(pauseAll);
      setIsPlaying(true);
      setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    };
    const onPause = (e: Event) => {
      if (e.currentTarget === active()) setIsPlaying(false);
    };
    const onPlaying = (e: Event) => {
      if (e.currentTarget === active()) retriedRef.current = false;
    };
    const onTimeUpdate = (e: Event) => {
      const audio = active();
      if (e.currentTarget !== audio) return;
      setCurrentTime(audio.currentTime);
      // Start the next item before this one goes quiet.
      const left = audio.duration - audio.currentTime;
      if (mediaItemRef.current !== currentRef.current) return;
      if (!audio.paused && Number.isFinite(left) && left <= OVERLAP_SECONDS) handOff();
    };
    const onDuration = (e: Event) => {
      const audio = active();
      if (e.currentTarget === audio) setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);
    };

    const onEnded = (e: Event) => {
      const audio = active();
      if (e.currentTarget !== audio) {
        // The previous item's tail finished under the new one: free its element for the next preload.
        if (retiringRef.current && e.currentTarget === standby()) releaseTail();
        return;
      }
      // Media from a selection the listener already replaced: its load effect takes over.
      if (mediaItemRef.current !== currentRef.current) return;
      if (handOff()) return;
      // Not preloaded: start the next item on this element inside the event when
      // its URL is cached, since a backgrounded page may not get another chance.
      const item = itemAfterCurrent();
      const url = item && peekCachedUrl(versionStreamKey(item.versionId));
      if (item && url) {
        invalidatePendingLoad();
        retriedRef.current = false;
        currentRef.current = item;
        mediaItemRef.current = item;
        handedOffRef.current = item;
        audio.src = url;
        audio.play().catch(() => {});
      }
      advance();
    };

    const onError = (e: Event) => {
      const audio = active();
      if (e.currentTarget !== audio) {
        // A failed preload just isn't handed off; a failed tail must not block the next preload.
        if (retiringRef.current && e.currentTarget === standby()) releaseTail();
        return;
      }
      const item = currentRef.current;
      if (!item) return;
      // A broken file won't fix itself; an expired URL will with a fresh one.
      if (retriedRef.current || audio.error?.code === MediaError.MEDIA_ERR_DECODE) {
        skip(item);
        return;
      }
      retriedRef.current = true;
      const token = loadTokenRef.current;
      const resumeAt = audio.currentTime;
      loadUrl(item.versionId, true).then(
        (url) => {
          if (loadTokenRef.current !== token) return;
          const pending = pendingMetadataListenerRef.current;
          if (pending) pending.el.removeEventListener('loadedmetadata', pending.fn);
          const onLoadedMetadata = () => {
            pendingMetadataListenerRef.current = null;
            if (loadTokenRef.current === token) {
              audio.currentTime = resumeAt;
            }
          };
          pendingMetadataListenerRef.current = { el: audio, fn: onLoadedMetadata };
          audio.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
          audio.src = url;
          audio.play().catch(() => {});
        },
        () => {
          if (loadTokenRef.current === token) skip(item);
        }
      );
    };

    const listeners = {
      play: onPlay,
      pause: onPause,
      playing: onPlaying,
      timeupdate: onTimeUpdate,
      durationchange: onDuration,
      ended: onEnded,
      error: onError,
    };
    for (const el of players) {
      for (const [type, fn] of Object.entries(listeners)) el.addEventListener(type, fn);
    }

    return () => {
      invalidatePendingLoad();
      for (const el of players) {
        for (const [type, fn] of Object.entries(listeners)) el.removeEventListener(type, fn);
        el.pause();
      }
      releaseAudioFocus(pauseAll);
    };
  }, [players, active, standby, advance, handOff, invalidatePendingLoad, itemAfterCurrent, loadUrl, releaseTail, skip]);

  const playFrom = useCallback<Player['playFrom']>((tracks, trackId, source) => {
    const items = buildQueue(tracks, trackId);
    if (!items) return;
    setQueueState((s) => ({
      queue: items,
      index: 0,
      playId: s.playId + 1,
      source: source ?? null,
      ended: false,
    }));
  }, []);

  /** False when the current item has nothing playable: its URL request or the media itself failed. */
  const hasMedia = useCallback(() => {
    const audio = active();
    return audio.hasAttribute('src') && !audio.error;
  }, [active]);

  const toggle = useCallback(() => {
    if (!currentRef.current) return;
    if (!hasMedia()) {
      // Nothing to resume: load the current item again.
      setQueueState((s) => ({ ...s, playId: s.playId + 1, ended: false }));
      return;
    }
    const audio = active();
    if (audio.paused) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
      if (retiringRef.current) releaseTail();
    }
  }, [active, hasMedia, releaseTail]);

  const previous = useCallback(() => {
    const audio = active();
    const target = previousTarget(index, audio.currentTime);
    if (target === 'restart') {
      audio.currentTime = 0;
      setCurrentTime(0);
      if (hasMedia()) setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    } else {
      setQueueState((s) => ({ ...s, index: target, playId: s.playId + 1, ended: false }));
    }
  }, [active, hasMedia, index]);

  const seek = useCallback(
    (seconds: number) => {
      active().currentTime = seconds;
      setCurrentTime(seconds);
      // Scrubbing back into a finished last track makes it resumable again.
      if (hasMedia()) setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    },
    [active, hasMedia]
  );

  const setVolume = useCallback(
    (v: number) => {
      for (const el of players) el.volume = v;
      setVolumeState(v);
    },
    [players]
  );

  const close = useCallback(() => {
    // Synchronously invalidate any in-flight URL loads or retry metadata listeners
    // before resetting the audio elements and queue.
    invalidatePendingLoad();
    resetStandby();
    currentRef.current = null;
    mediaItemRef.current = null;
    clearElement(active());
    // load() discards the queued pause event.
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setQueueState((s) => ({ queue: [], index: 0, playId: s.playId + 1, source: null, ended: false }));
  }, [active, invalidatePendingLoad, resetStandby]);

  // Lock-screen and notification controls.
  useEffect(() => {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = current
      ? new MediaMetadata({ title: current.title, artist: current.creatorName, album: 'SoundSketch' })
      : null;
  }, [current]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => { if (active().paused) toggle(); }],
      ['pause', () => { if (!active().paused) toggle(); }],
      ['nexttrack', next],
      ['previoustrack', previous],
      ['seekto', (d) => { if (d.seekTime !== undefined) seek(d.seekTime); }],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Unsupported action in this browser.
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Unsupported action in this browser.
        }
      }
    };
  }, [active, toggle, next, previous, seek]);

  const player = useMemo<Player>(
    () => ({
      queue,
      current,
      source,
      ended,
      isPlaying,
      currentTime,
      duration,
      volume,
      playFrom,
      toggle,
      next,
      previous,
      seek,
      setVolume,
      close,
    }),
    [queue, current, source, ended, isPlaying, currentTime, duration, volume, playFrom, toggle, next, previous, seek, setVolume, close]
  );

  return <PlayerContext.Provider value={player}>{children}</PlayerContext.Provider>;
}
