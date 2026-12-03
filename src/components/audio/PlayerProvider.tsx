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

/**
 * Owns the one audio element the queue plays through. Mounted above the
 * routes so playback continues across pages.
 */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const getStreamUrl = useAction(api.r2.getVersionStreamUrl);
  const getStreamUrlRef = useRef(getStreamUrl);
  getStreamUrlRef.current = getStreamUrl;

  const [audio] = useState(() => new Audio());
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
  const queueRef = useRef({ queue, index });
  queueRef.current = { queue, index };
  // The item the 'ended' handler already started, so the load effect leaves it playing.
  const handedOffRef = useRef<QueueItem | null>(null);
  // Shared synchronous token invalidated on every item switch, unmount, or close().
  const loadTokenRef = useRef(0);
  const pendingMetadataListenerRef = useRef<(() => void) | null>(null);
  // One fresh-URL retry per item, for stream URLs that expired mid-listen.
  const retriedRef = useRef(false);

  const invalidatePendingLoad = useCallback(() => {
    loadTokenRef.current += 1;
    if (pendingMetadataListenerRef.current) {
      audio.removeEventListener('loadedmetadata', pendingMetadataListenerRef.current);
      pendingMetadataListenerRef.current = null;
    }
  }, [audio]);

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

  /**
   * The current item played out. Start the next one inside this event when
   * its URL is already cached: a backgrounded mobile browser suspends the page
   * or refuses play() once audio stops, so waiting for a render and a URL
   * request would end the queue there.
   */
  const onEnded = useCallback(() => {
    const { queue, index } = queueRef.current;
    const i = nextIndex(index, queue.length);
    const nextItem = i === null ? null : queue[i];
    const url = nextItem && peekCachedUrl(versionStreamKey(nextItem.versionId));
    if (nextItem && url) {
      invalidatePendingLoad();
      retriedRef.current = false;
      currentRef.current = nextItem;
      handedOffRef.current = nextItem;
      audio.src = url;
      audio.play().catch(() => {});
    }
    advance();
  }, [audio, advance, invalidatePendingLoad]);

  // Load and start the current item whenever one is (re)started.
  useEffect(() => {
    const item = currentRef.current;
    if (!item) return;
    // Fetch the next item's URL now, while this page is surely awake.
    const { queue, index } = queueRef.current;
    const after = queue[index + 1];
    if (after) loadUrl(after.versionId).catch(() => {});

    const handedOff = handedOffRef.current === item;
    handedOffRef.current = null;
    if (handedOff) {
      setCurrentTime(audio.currentTime);
      return invalidatePendingLoad;
    }

    invalidatePendingLoad();
    const token = loadTokenRef.current;
    retriedRef.current = false;
    audio.pause();
    // Drop the previous item's media, so a failed load cannot leave the bar
    // replaying the last track under this one's name.
    audio.removeAttribute('src');
    audio.load();
    // load() discards the pause event queued above, so say it ourselves.
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);

    loadUrl(item.versionId).then(
      (url) => {
        if (loadTokenRef.current !== token) return;
        audio.src = url;
        // Media failures arrive as 'error' events; a blocked autoplay just stays paused.
        audio.play().catch(() => {});
      },
      () => {
        if (loadTokenRef.current === token) skip(item);
      }
    );

    return () => {
      invalidatePendingLoad();
    };
  }, [playId, audio, invalidatePendingLoad, loadUrl, skip]);

  useEffect(() => {
    const pauseAudio = () => audio.pause();

    const onPlay = () => {
      claimAudioFocus(pauseAudio);
      setIsPlaying(true);
      setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    };
    const onPause = () => setIsPlaying(false);
    const onPlaying = () => {
      retriedRef.current = false;
    };
    const onTimeUpdate = () => setCurrentTime(audio.currentTime);
    const onDuration = () => setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);

    const onError = () => {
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
          if (pendingMetadataListenerRef.current) {
            audio.removeEventListener('loadedmetadata', pendingMetadataListenerRef.current);
          }
          const onLoadedMetadata = () => {
            pendingMetadataListenerRef.current = null;
            if (loadTokenRef.current === token) {
              audio.currentTime = resumeAt;
            }
          };
          pendingMetadataListenerRef.current = onLoadedMetadata;
          audio.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
          audio.src = url;
          audio.play().catch(() => {});
        },
        () => {
          if (loadTokenRef.current === token) skip(item);
        }
      );
    };

    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('durationchange', onDuration);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    return () => {
      invalidatePendingLoad();
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('durationchange', onDuration);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.pause();
      releaseAudioFocus(pauseAudio);
    };
  }, [audio, onEnded, invalidatePendingLoad, loadUrl, skip]);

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
  const hasMedia = useCallback(() => audio.hasAttribute('src') && !audio.error, [audio]);

  const toggle = useCallback(() => {
    if (!currentRef.current) return;
    if (!hasMedia()) {
      // Nothing to resume: load the current item again.
      setQueueState((s) => ({ ...s, playId: s.playId + 1, ended: false }));
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }, [audio, hasMedia]);

  const previous = useCallback(() => {
    const target = previousTarget(index, audio.currentTime);
    if (target === 'restart') {
      audio.currentTime = 0;
      setCurrentTime(0);
      if (hasMedia()) setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    } else {
      setQueueState((s) => ({ ...s, index: target, playId: s.playId + 1, ended: false }));
    }
  }, [audio, hasMedia, index]);

  const seek = useCallback(
    (seconds: number) => {
      audio.currentTime = seconds;
      setCurrentTime(seconds);
      // Scrubbing back into a finished last track makes it resumable again.
      if (hasMedia()) setQueueState((s) => (s.ended ? { ...s, ended: false } : s));
    },
    [audio, hasMedia]
  );

  const setVolume = useCallback(
    (v: number) => {
      audio.volume = v;
      setVolumeState(v);
    },
    [audio]
  );

  const close = useCallback(() => {
    // Synchronously invalidate any in-flight URL loads or retry metadata listeners
    // before resetting the audio element and queue.
    invalidatePendingLoad();
    currentRef.current = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    // load() discards the queued pause event.
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setQueueState((s) => ({ queue: [], index: 0, playId: s.playId + 1, source: null, ended: false }));
  }, [audio, invalidatePendingLoad]);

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
