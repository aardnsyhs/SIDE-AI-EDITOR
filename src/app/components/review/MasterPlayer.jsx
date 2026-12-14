import React, { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Crop,
  Eye,
  EyeOff,
  Repeat,
  Ruler,
  Scissors,
} from 'lucide-react';
import CropGuide916 from './CropGuide916';
import layoutConfig from '../../../../config/layout.json';
import {
  findActiveSubtitleSync,
  normalizeSubtitleCardsForDisplay,
} from '../../utils/subtitleUtils';
import {
  editedTimeToSourceTime,
  sourceTimeToEditedTime,
} from '../../../../shared/editedTimeline';
import { colors } from '../../theme';
import { Slider } from '../ui/slider';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';

// Catatan: currentTarget["blur"]() adalah DOM blur, bukan CSS blur.
export default function MasterPlayer({
  src,
  trimStartSec = 0,
  trimEndSec = 30,
  coreStartSec = null,
  contextMissing = false,
  editedTimeline = null,
  subtitleStyle = null,
  cropOffsetX = 0.5,
  subtitleCards = [],
  onChangeCropOffsetX,
  onTimeUpdate,
  onEditedTimeUpdate,
  seekTargetSec = null,
  onToggleFocusPreview,
  referenceEvents = [],
  onCutAtPlayhead = null,
  onDeleteSegmentAtPlayhead = null,
  emptyStateText = 'Belum ada video dipilih',
}) {
  const videoRef = useRef(null);
  const lastSyncTimeRef = useRef(0);
  // Delayed single-click timer (2026-12-07): a plain click on the video
  // toggles play/pause, a double-click toggles Focus Preview. The click
  // waits 250ms so a double-click does not also fire a play/pause toggle.
  // The second click of a double-click has detail 2 and is ignored here;
  // the dblclick handler below clears the pending timer.
  const clickTimerRef = useRef(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [editedTime, setEditedTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [loopTrim, setLoopTrim] = useState(false);
  // Band guides/labels default OFF (calibration aid, toggled with the
  // Ruler button below). The 9:16 mask itself defaults on so the
  // crop window, watermark and subtitle preview stay visible.
  const [showGuides, setShowGuides] = useState(false);
  const [showCropGuide, setShowCropGuide] = useState(true);
  const [previewMode, setPreviewMode] = useState(() => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        const saved = sessionStorage.getItem('side_preview_mode_v2');
        if (saved === 'footage' || saved === 'composition') return saved;
      }
    } catch {}
    return 'footage';
  });
  const [videoError, setVideoError] = useState(null);
  const [cutMenu, setCutMenu] = useState(null); // {x,y} preview context menu
  // UIUX P1: kontrol sekunder dilipat supaya bar kontrol satu baris
  // dan preview jadi hero yang lebih besar.
  const [showMoreControls, setShowMoreControls] = useState(false);

  const updatePreviewMode = useCallback((mode) => {
    const next = mode === 'footage' ? 'footage' : 'composition';
    setPreviewMode(next);
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('side_preview_mode_v2', next);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  // Defect fix (2026-12-07): the crop-guide band labels ("CENTER SHARP
  // (1000px)" etc.) are centred in the same stage as the empty-state
  // message ("No video source loaded"), so the two texts render on top of
  // each other when no video is loaded. Hide the guide labels whenever
  // there is no playable source, so the empty/error message stands alone.
  // The 9:16 geometry itself is untouched; only the labels are gated.
  const hasVideoSource = Boolean(src) && !videoError;

  // Null/NaN placeholder values from the pipeline must not reach the
  // slider, the crop geometry or the trim comparisons as NaN.
  const safeCropOffsetX =
    typeof cropOffsetX === 'number' && Number.isFinite(cropOffsetX)
      ? Math.max(0, Math.min(1, cropOffsetX))
      : 0.5;
  const safeTrimStartSec =
    typeof trimStartSec === 'number' && Number.isFinite(trimStartSec)
      ? Math.max(0, trimStartSec)
      : 0;
  const safeTrimEndSec =
    typeof trimEndSec === 'number' &&
    Number.isFinite(trimEndSec) &&
    trimEndSec > safeTrimStartSec
      ? trimEndSec
      : safeTrimStartSec + 30;

  // Preview consumes the canonical display sequence (shared/
  // subtitleUtils.js): the same capped, pause-split, uppercase cards
  // the handoff projection sends to the ASS renderer, in VOD-absolute
  // seconds. No preview-only grouping or timing, so what is previewed
  // is what exports (export only clips to trim and shifts time).
  const hasEditedTimeline = Boolean(
    editedTimeline &&
    Array.isArray(editedTimeline.segments) &&
    editedTimeline.segments.length > 0,
  );
  const effectiveCards = hasEditedTimeline
    ? editedTimeline.editedSubtitleCards
    : subtitleCards;

  const sortedSubtitleCards = useMemo(() => {
    if (!Array.isArray(effectiveCards) || effectiveCards.length === 0) return [];
    return normalizeSubtitleCardsForDisplay(
      effectiveCards.filter((card) => card && typeof card === 'object'),
    );
  }, [effectiveCards]);

  const activeTimeForSubtitles = hasEditedTimeline ? editedTime : currentTime;
  const isHookSegment =
    hasEditedTimeline && editedTime < (editedTimeline.hookDurationSec || 0);

  const { activeSubtitleCard, activeWordIndex } = useMemo(() => {
    if (isHookSegment) {
      return { activeSubtitleCard: null, activeWordIndex: -1 };
    }
    const sync = findActiveSubtitleSync(sortedSubtitleCards, activeTimeForSubtitles);
    return {
      activeSubtitleCard:
        sync.activeCardIndex >= 0
          ? sortedSubtitleCards[sync.activeCardIndex]
          : null,
      // Word-level sync for the preview karaoke highlight. -1 when
      // the card has no word timings or the playhead is between
      // words; CropGuide916 then renders the plain whole card.
      activeWordIndex:
        typeof sync.activeWordIndex === 'number' ? sync.activeWordIndex : -1,
    };
  }, [isHookSegment, sortedSubtitleCards, activeTimeForSubtitles]);

  const isContextSegment = hasEditedTimeline
    ? !isHookSegment && editedTimeToSourceTime(editedTimeline, editedTime).isContext
    : (!contextMissing &&
      typeof coreStartSec === 'number' &&
      Number.isFinite(coreStartSec) &&
      coreStartSec > safeTrimStartSec + 0.1 &&
      currentTime >= safeTrimStartSec &&
      currentTime < coreStartSec);

  // Reset player position and playing state when the VOD source changes.
  // Band guides also reset: the Ruler opt-in is a per-VOD calibration
  // aid, and carrying it silently across jobs is how the labels ended
  // up over a fresh review screenshot (2026-12-11) despite the
  // default-off decision.
  useEffect(() => {
    lastSyncTimeRef.current = 0;
    setIsPlaying(false);
    setCurrentTime(0);
    setShowGuides(false);
  }, [src]);

  // Sync external seek targets even when seeking repeatedly to the same second.
  useEffect(() => {
    if (
      hasEditedTimeline &&
      seekTargetSec &&
      typeof seekTargetSec === 'object' &&
      typeof seekTargetSec.editedSec === 'number' &&
      Number.isFinite(seekTargetSec.editedSec)
    ) {
      const clamped = Math.max(0, Math.min(editedTimeline.totalEditedSec || 0, seekTargetSec.editedSec));
      const mapped = editedTimeToSourceTime(editedTimeline, clamped);
      setEditedTime(clamped);
      if (onEditedTimeUpdate) onEditedTimeUpdate(clamped);
      if (videoRef.current) {
        videoRef.current.currentTime = mapped.sourceSec;
      }
      lastSyncTimeRef.current = mapped.sourceSec;
      setCurrentTime(mapped.sourceSec);
      if (onTimeUpdate) onTimeUpdate(mapped.sourceSec);
      return;
    }
    const resolvedSec = seekTargetSec && typeof seekTargetSec === 'object'
      ? seekTargetSec.sec
      : seekTargetSec;
    if (typeof resolvedSec === 'number' && Number.isFinite(resolvedSec) && videoRef.current) {
      videoRef.current.currentTime = resolvedSec;
      lastSyncTimeRef.current = resolvedSec;
      setCurrentTime(resolvedSec);
      if (onTimeUpdate) onTimeUpdate(resolvedSec);
      if (hasEditedTimeline) {
        const mappedEdited = sourceTimeToEditedTime(editedTimeline, resolvedSec);
        setEditedTime(mappedEdited);
        if (onEditedTimeUpdate) onEditedTimeUpdate(mappedEdited);
      }
    }
  }, [seekTargetSec, hasEditedTimeline, editedTimeline, onTimeUpdate, onEditedTimeUpdate]);

  // Handle video element time updates + dead-air jump across edited render_segments
  const handleTimeUpdate = useCallback(() => {
    if (!videoRef.current) return;
    const t = videoRef.current.currentTime;
    lastSyncTimeRef.current = t;
    setCurrentTime(t);
    if (onTimeUpdate) onTimeUpdate(t);

    if (hasEditedTimeline) {
      if (!isHookSegment) {
        const mapped = sourceTimeToEditedTime(editedTimeline, t);
        setEditedTime(mapped);
        if (onEditedTimeUpdate) onEditedTimeUpdate(mapped);

        const segs = editedTimeline.renderSegOffsets || [];
        for (let i = 0; i < segs.length; i += 1) {
          const seg = segs[i];
          if (t >= seg.start_sec - 0.05 && t <= seg.end_sec + 0.05) {
            if (t >= seg.end_sec - 0.03) {
              if (i + 1 < segs.length) {
                const nextStart = segs[i + 1].start_sec;
                videoRef.current.currentTime = nextStart;
                lastSyncTimeRef.current = nextStart;
                return;
              }
              if (loopTrim) {
                setEditedTime(0);
                if (onEditedTimeUpdate) onEditedTimeUpdate(0);
                if ((editedTimeline.hookDurationSec || 0) > 0) {
                  videoRef.current.pause();
                  videoRef.current.currentTime = safeTrimStartSec;
                } else {
                  videoRef.current.currentTime = segs[0].start_sec;
                }
                return;
              }
              videoRef.current.pause();
              setIsPlaying(false);
            }
            break;
          }
        }
      }
      return;
    }

    // Loop within trim bounds if enabled
    if (loopTrim && t >= safeTrimEndSec) {
      const next = Math.max(0, safeTrimStartSec);
      videoRef.current.currentTime = next;
      lastSyncTimeRef.current = next;
    }
  }, [
    hasEditedTimeline,
    isHookSegment,
    editedTimeline,
    loopTrim,
    safeTrimStartSec,
    safeTrimEndSec,
    onTimeUpdate,
    onEditedTimeUpdate,
  ]);

  // Advance the 1.5s held HOOK beat in edited time before handing off to <video>
  useEffect(() => {
    if (!isPlaying || !hasEditedTimeline || !isHookSegment) return undefined;
    let rafId = null;
    let lastTs = performance.now();
    const hookDur = editedTimeline.hookDurationSec || 0;
    const tick = (now) => {
      const dt = ((now - lastTs) / 1000) * playbackRate;
      lastTs = now;
      setEditedTime((prev) => {
        const next = Math.min(hookDur, prev + dt);
        if (onEditedTimeUpdate) onEditedTimeUpdate(next);
        if (next >= hookDur && videoRef.current) {
          const firstSeg = (editedTimeline.render_segments || [])[0];
          const startAt = firstSeg ? firstSeg.start_sec : safeTrimStartSec;
          videoRef.current.currentTime = Math.max(0, startAt);
          videoRef.current.muted = isMuted;
          videoRef.current.play().catch(() => {});
        }
        return next;
      });
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [
    isPlaying,
    hasEditedTimeline,
    isHookSegment,
    editedTimeline,
    playbackRate,
    isMuted,
    safeTrimStartSec,
    onEditedTimeUpdate,
  ]);

  // Tighten active subtitle overlay timing (~30Hz) while video is actively playing.
  useEffect(() => {
    if (!isPlaying) return undefined;
    let rafId = null;
    const tick = () => {
      const v = videoRef.current;
      if (v && !v.paused) {
        const t = v.currentTime;
        if (Math.abs(t - lastSyncTimeRef.current) >= 0.03) {
          lastSyncTimeRef.current = t;
          setCurrentTime(t);
          if (onTimeUpdate) onTimeUpdate(t);
          if (loopTrim && t >= safeTrimEndSec) {
            v.currentTime = Math.max(0, safeTrimStartSec);
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isPlaying, loopTrim, safeTrimStartSec, safeTrimEndSec, onTimeUpdate]);

  const togglePlay = useCallback(() => {
    if (!videoRef.current) return;
    if (!isPlaying) {
      if (hasEditedTimeline) {
        const hookDur = editedTimeline.hookDurationSec || 0;
        const targetEdited = editedTime >= editedTimeline.totalEditedSec - 0.05 ? 0 : editedTime;
        if (targetEdited !== editedTime) {
          setEditedTime(targetEdited);
          if (onEditedTimeUpdate) onEditedTimeUpdate(targetEdited);
        }
        if (targetEdited < hookDur) {
          videoRef.current.pause();
          videoRef.current.currentTime = Math.max(0, safeTrimStartSec);
          setIsPlaying(true);
          return;
        }
        const mapped = editedTimeToSourceTime(editedTimeline, targetEdited);
        videoRef.current.currentTime = mapped.sourceSec;
        videoRef.current.muted = isMuted;
        videoRef.current.play().then(() => setIsPlaying(true)).catch(() => {});
        return;
      }
      if (videoRef.current.currentTime >= safeTrimEndSec || videoRef.current.currentTime < safeTrimStartSec) {
        videoRef.current.currentTime = Math.max(0, safeTrimStartSec);
      }
      videoRef.current.play().then(() => setIsPlaying(true)).catch(() => {});
    } else {
      videoRef.current.pause();
      setIsPlaying(false);
    }
  }, [
    isPlaying,
    hasEditedTimeline,
    editedTimeline,
    editedTime,
    isMuted,
    safeTrimStartSec,
    safeTrimEndSec,
    onEditedTimeUpdate,
  ]);

  // Click on the video area toggles play/pause; double-click toggles
  // Focus Preview. The crop window's own drag handling stops the click
  // from reaching here after a drag, so dragging the crop never toggles
  // playback. Clicks are ignored with no playable source loaded.
  const handleViewportClick = (e) => {
    if (!hasVideoSource) return;
    if (e.detail === 2) return;
    if (clickTimerRef.current) return;
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      togglePlay();
    }, 250);
  };

  const handleViewportDoubleClick = () => {
    if (!hasVideoSource) return;
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    if (onToggleFocusPreview) onToggleFocusPreview();
  };

  // Clear any pending single-click toggle on unmount.
  useEffect(() => {
    return () => {
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
    };
  }, []);

  // Frame stepping (at 60fps, 1 frame ≈ 0.016667s)
  const stepFrame = useCallback((frames) => {
    if (!videoRef.current) return;
    videoRef.current.pause();
    setIsPlaying(false);
    const frameDuration = 1 / 60;
    const target = Math.max(0, Math.min(duration, videoRef.current.currentTime + frames * frameDuration));
    videoRef.current.currentTime = target;
    setCurrentTime(target);
    if (onTimeUpdate) onTimeUpdate(target);
  }, [duration, onTimeUpdate]);

  const jumpToIn = useCallback(() => {
    if (hasEditedTimeline) {
      setEditedTime(0);
      if (onEditedTimeUpdate) onEditedTimeUpdate(0);
      if (videoRef.current) {
        videoRef.current.currentTime = Math.max(0, safeTrimStartSec);
      }
      setCurrentTime(safeTrimStartSec);
      if (onTimeUpdate) onTimeUpdate(safeTrimStartSec);
      return;
    }
    if (!videoRef.current) return;
    videoRef.current.currentTime = Math.max(0, safeTrimStartSec);
    setCurrentTime(safeTrimStartSec);
    if (onTimeUpdate) onTimeUpdate(safeTrimStartSec);
  }, [hasEditedTimeline, safeTrimStartSec, onTimeUpdate, onEditedTimeUpdate]);

  const jumpToOut = useCallback(() => {
    if (hasEditedTimeline) {
      const endEd = editedTimeline.totalEditedSec || 0;
      const mapped = editedTimeToSourceTime(editedTimeline, endEd);
      setEditedTime(endEd);
      if (onEditedTimeUpdate) onEditedTimeUpdate(endEd);
      if (videoRef.current) {
        videoRef.current.currentTime = mapped.sourceSec;
      }
      setCurrentTime(mapped.sourceSec);
      if (onTimeUpdate) onTimeUpdate(mapped.sourceSec);
      return;
    }
    if (!videoRef.current) return;
    videoRef.current.currentTime = Math.min(duration, safeTrimEndSec);
    setCurrentTime(safeTrimEndSec);
    if (onTimeUpdate) onTimeUpdate(safeTrimEndSec);
  }, [hasEditedTimeline, editedTimeline, duration, safeTrimEndSec, onTimeUpdate, onEditedTimeUpdate]);

  const changeRate = (rate) => {
    if (!videoRef.current) return;
    videoRef.current.playbackRate = rate;
    setPlaybackRate(rate);
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    videoRef.current.muted = !videoRef.current.muted;
    setIsMuted(videoRef.current.muted);
  };

  // Keyboard shortcut listener: Space to toggle play/pause without hijacking focused controls
  useEffect(() => {
    const handleKeyDown = (e) => {
      const target = e.target;
      const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
      const role = target && typeof target.getAttribute === 'function' ? target.getAttribute('role') : null;
      if (
        ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tag) ||
        role === 'button' ||
        role === 'tab' ||
        role === 'slider' ||
        (target && target.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        stepFrame(1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [togglePlay, stepFrame]);

  return (
    <TooltipProvider>
      <div data-testid="master-player-container" style={styles.playerContainer}>
      <div data-testid="master-player-stage" style={styles.stageWrapper}>
      {/* Full 9:16 Composition Preview OR Large 16:9 Source Footage Preview */}
      <div
        data-testid={previewMode === 'footage' ? 'preview-viewport-footage' : 'preview-viewport-916'}
        style={{
          ...styles.viewport,
          aspectRatio: previewMode === 'footage' ? '16 / 9' : '9 / 16',
          width:
            previewMode === 'footage'
              ? 'min(100cqw, calc(100cqh * 16 / 9))'
              : 'min(100cqw, calc(100cqh * 9 / 16))',
          height:
            previewMode === 'footage'
              ? 'min(100cqh, calc(100cqw * 9 / 16))'
              : 'min(100cqh, calc(100cqw * 16 / 9))',
        }}
        onClick={(e) => { setCutMenu(null); handleViewportClick(e); }}
        onDoubleClick={handleViewportDoubleClick}
        onContextMenu={(e) => {
          if (!onCutAtPlayhead && !onDeleteSegmentAtPlayhead) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          setCutMenu({ x: e.clientX - rect.left, y: e.clientY - rect.top });
        }}
        title="Klik untuk putar/jeda, klik dua kali untuk Fokus Preview"
        aria-label="Preview video: klik untuk putar/jeda, klik dua kali untuk Fokus Preview"
      >
        {previewMode === 'composition' && (
          <>
            <div data-testid="preview-matte-top" style={{ ...styles.matteBand, top: 0, height: `${(layoutConfig.bands.top_blur.height / layoutConfig.canvas.height) * 100}%` }} />
            <div data-testid="preview-matte-bottom" style={{ ...styles.matteBand, bottom: 0, height: `${(layoutConfig.bands.bottom_blur.height / layoutConfig.canvas.height) * 100}%` }} />
          </>
        )}
        <div
          data-testid="preview-sharp-band"
          style={
            previewMode === 'footage'
              ? {
                  position: 'absolute',
                  inset: 0,
                  overflow: 'hidden',
                  background: colors.black,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }
              : {
                  position: 'absolute',
                  top: `${(layoutConfig.bands.center_sharp.y_start / layoutConfig.canvas.height) * 100}%`,
                  height: `${(layoutConfig.bands.center_sharp.height / layoutConfig.canvas.height) * 100}%`,
                  left: 0,
                  right: 0,
                  zIndex: 1,
                  overflow: 'hidden',
                  background: colors.black,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }
          }
        >
          {src ? (
            <video
              ref={videoRef}
              src={src}
              style={{
                ...styles.videoElement,
                objectFit: previewMode === 'footage' ? 'contain' : 'cover',
                objectPosition: previewMode === 'footage' ? '50% 50%' : `${safeCropOffsetX * 100}% 50%`,
                filter: 'contrast(1.04) saturate(1.06)',
              }}
              onTimeUpdate={handleTimeUpdate}
              onSeeked={handleTimeUpdate}
              onPlay={() => {
                setIsPlaying(true);
                          }}
              onPause={() => {
                setIsPlaying(false);
                          }}
              onEnded={() => {
                setIsPlaying(false);
                          }}
              onLoadedMetadata={() => {
                if (videoRef.current) {
                  setDuration(videoRef.current.duration || 0);
                  setVideoError(null);
                              }
              }}
              onError={() => {
                setVideoError('Video tidak bisa dimuat untuk diputar');
              }}
              playsInline
            />
          ) : (
            <div style={styles.noSource}>
              <p>{emptyStateText}</p>
            </div>
          )}
        </div>

        {videoError && (
          <div style={styles.errorOverlay}>
            <p style={styles.errorText}>{videoError}</p>
          </div>
        )}

        {/* Reference-preset effects: same deriveEffectEvents() output
            the export filter graph consumes (preview/export parity).
            Rendered under CropGuide916 so watermark/subtitles stay on top. */}
        {(referenceEvents || [])
          .filter((ev) => editedTime >= ev.at_sec && editedTime < ev.at_sec + (ev.duration_sec || 0))
          .map((ev, i) => {
            if (ev.kind === 'flash' || ev.kind === 'tint') {
              return <div key={i} aria-hidden="true" style={{ position: 'absolute', inset: 0, background: ev.color, opacity: ev.opacity, pointerEvents: 'none' }} />;
            }
            if (ev.kind === 'onomatopoeia') {
              return <div key={i} aria-hidden="true" style={{ position: 'absolute', left: 0, right: 0, top: '62%', textAlign: 'center', fontFamily: 'Bungee, sans-serif', fontSize: 44, color: '#fff', WebkitTextStroke: '2px #000', transform: `rotate(${ev.rotation_deg || 0}deg)`, pointerEvents: 'none' }}>{ev.text}</div>;
            }
            if (ev.kind === 'sticker') {
              return <div key={i} aria-hidden="true" style={{ position: 'absolute', right: 24, top: '27%', fontSize: 56, color: '#ffb020', pointerEvents: 'none' }}>★</div>;
            }
            return null;
          })}

        {cutMenu && (
          <div
            data-testid="preview-cut-menu"
            role="menu"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'absolute', left: cutMenu.x, top: cutMenu.y, zIndex: 30,
              background: colors.surface || '#1a1a1a', border: `1px solid ${colors.border}`,
              borderRadius: 6, padding: 4, display: 'flex', flexDirection: 'column', gap: 2,
              boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
            }}
          >
            {onCutAtPlayhead && (
              <button
                type="button" role="menuitem" data-testid="preview-cut-at-playhead"
                style={styles.cutMenuBtn}
                onClick={() => { setCutMenu(null); onCutAtPlayhead(editedTime); }}
              >
                <Scissors size={13} aria-hidden="true" /> Potong di posisi putar (C)
              </button>
            )}
            {onDeleteSegmentAtPlayhead && (
              <button
                type="button" role="menuitem" data-testid="preview-delete-piece-at-playhead"
                style={styles.cutMenuBtn}
                onClick={() => { setCutMenu(null); onDeleteSegmentAtPlayhead(editedTime); }}
              >
                Hapus segmen di posisi putar
              </button>
            )}
            <button
              type="button" role="menuitem" style={styles.cutMenuBtn}
              onClick={() => setCutMenu(null)}
            >
              Tutup
            </button>
          </div>
        )}

        {/* 9:16 Portrait Framing Guide & Live Subtitle Overlay */}
        <CropGuide916
          cropOffsetX={safeCropOffsetX}
          onChangeCropOffsetX={onChangeCropOffsetX}
          showOverlay={showCropGuide}
          showGuides={showGuides && hasVideoSource}
          showWatermark={hasVideoSource}
          previewMode={previewMode}
          isContextSegment={isContextSegment}
          isHookSegment={isHookSegment}
          hookText={editedTimeline?.hookText || ''}
          hookElapsedSec={isHookSegment ? editedTime : 0}
          subtitleStyle={subtitleStyle}
          activeSubtitleCard={activeSubtitleCard}
          activeWordIndex={activeWordIndex}
        />
      </div>
      </div>

      {/* Primary Transport Controls */}
      <div style={styles.controlsBar} className="master-player-controls">
        <style>
          {`
            @container (max-width: 540px) {
              .master-player-controls .mp-crop-label {
                display: none;
              }
            }
          `}
        </style>
        <div style={styles.transportGroup}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={jumpToIn}
                title="Lompat ke awal trim"
                aria-label="Lompat ke awal trim"
              >
                <span style={styles.btnText}>In</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>Lompat ke awal trim</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={() => stepFrame(-1)}
                title="Mundur 1 frame (Panah Kiri)"
                aria-label="Mundur 1 frame"
              >
                <SkipBack size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Mundur 1 frame (Panah Kiri)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{ ...styles.iconBtn, ...styles.playBtn }}
                onClick={togglePlay}
                title={isPlaying ? 'Jeda (Spasi)' : 'Putar (Spasi)'}
                aria-label={isPlaying ? 'Jeda video' : 'Putar video'}
              >
                {isPlaying ? <Pause size={20} aria-hidden="true" /> : <Play size={20} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>{isPlaying ? 'Jeda (Spasi)' : 'Putar (Spasi)'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={() => stepFrame(1)}
                title="Maju 1 frame (Panah Kanan)"
                aria-label="Maju 1 frame"
              >
                <SkipForward size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Maju 1 frame (Panah Kanan)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={jumpToOut}
                title="Lompat ke akhir trim"
                aria-label="Lompat ke akhir trim"
              >
                <span style={styles.btnText}>Out</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>Lompat ke akhir trim</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{
                  ...styles.iconBtn,
                  ...(loopTrim ? styles.activeToggle : {}),
                }}
                onClick={(e) => { setLoopTrim((p) => !p); e.currentTarget["blur"](); }}
                title="Ulangi di dalam batas trim"
                aria-label="Ulangi di dalam batas trim"
              >
                <Repeat size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Ulangi di dalam batas trim</TooltipContent>
          </Tooltip>

          {onCutAtPlayhead && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid="player-cut-btn"
                  style={styles.iconBtn}
                  onClick={(e) => { onCutAtPlayhead(editedTime); e.currentTarget["blur"](); }}
                  title="Potong di posisi putar (C atau S)"
                  aria-label="Potong di posisi putar"
                >
                  <Scissors size={16} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent>Potong di posisi putar (C atau S)</TooltipContent>
            </Tooltip>
          )}
        </div>

        <ToggleGroup
          type="single"
          value={previewMode}
          onValueChange={(v) => { if (v) updatePreviewMode(v); }}
          data-testid="preview-mode-toggle"
          aria-label="Mode preview"
          className="shrink-0"
        >
          <ToggleGroupItem
            value="composition"
            data-testid="preview-mode-composition"
            title="Preview komposisi ekspor 9:16"
            className="h-7 px-2 text-[11px]"
            onClick={(e) => e.currentTarget["blur"]()}
          >
            Komposisi
          </ToggleGroupItem>
          <ToggleGroupItem
            value="footage"
            data-testid="preview-mode-footage"
            title="Footage sumber 16:9 penuh + kotak crop"
            className="h-7 px-2 text-[11px]"
            onClick={(e) => e.currentTarget["blur"]()}
          >
            Footage
          </ToggleGroupItem>
        </ToggleGroup>
        <button
          type="button"
          data-testid="player-more-controls-btn"
          style={{ ...styles.rateBtn, ...(showMoreControls ? styles.activeRateBtn : {}), border: `1px solid ${colors.border}`, borderRadius: 4, padding: '5px 8px', fontSize: 11 }}
          onClick={() => setShowMoreControls((v) => !v)}
          aria-expanded={showMoreControls}
          title="Crop, mask, panduan, kecepatan, dan suara"
        >
          {showMoreControls ? 'Sembunyikan kontrol' : 'Kontrol lain'}
        </button>

        <div data-testid="player-secondary-controls" hidden={!showMoreControls} style={{...styles.secondaryControls, ...(showMoreControls ? {} : {display:'none'})}}>

        {/* Crop Offset Slider */}
        <div style={styles.cropSliderGroup}>
          <Crop size={16} aria-hidden="true" style={styles.mutedIcon} />
          <span style={styles.sliderLabel} className="mp-crop-label" title="Geser crop horizontal 9:16">
            Crop X:
          </span>
          <Slider
            min={0}
            max={1}
            step={0.01}
            value={[safeCropOffsetX]}
            onValueChange={([v]) => onChangeCropOffsetX?.(v)}
            aria-label="Geser crop horizontal 9:16"
            className="w-[84px] shrink-0"
          />
          <span style={styles.sliderValue}>{(safeCropOffsetX * 100).toFixed(0)}%</span>
        </div>

        {/* View and Audio Controls */}
        <div style={styles.auxGroup}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{ ...styles.iconBtn, ...(showCropGuide ? styles.activeToggle : {}) }}
                onClick={() => setShowCropGuide((p) => !p)}
                title="Tampilkan/sembunyikan mask 9:16"
                aria-label="Tampilkan/sembunyikan mask 9:16"
              >
                {showCropGuide ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>Tampilkan/sembunyikan mask 9:16</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{ ...styles.iconBtn, ...(showGuides ? styles.activeToggle : {}) }}
                onClick={() => setShowGuides((p) => !p)}
                title="Tampilkan/sembunyikan garis panduan band"
                aria-label="Tampilkan/sembunyikan garis panduan band"
                aria-pressed={showGuides}
              >
                <Ruler size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Tampilkan/sembunyikan garis panduan band</TooltipContent>
          </Tooltip>

          {/* Speed Selector */}
          <ToggleGroup
            type="single"
            value={String(playbackRate)}
            onValueChange={(v) => { if (v) changeRate(Number(v)); }}
            aria-label="Kecepatan putar"
            className="shrink-0"
          >
            {[0.5, 1.0, 1.5, 2.0].map((rate) => (
              <ToggleGroupItem
                key={rate}
                value={String(rate)}
                aria-label={`Kecepatan putar ${rate}x`}
                className="h-7 px-1.5 text-[10px]"
              >
                {rate}x
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={toggleMute}
                title={isMuted ? 'Nyalakan suara' : 'Bisukan'}
                aria-label={isMuted ? 'Nyalakan suara' : 'Bisukan'}
              >
                {isMuted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>{isMuted ? 'Nyalakan suara' : 'Bisukan'}</TooltipContent>
          </Tooltip>
        </div>
        </div>
      </div>
      <div
        data-testid="bumbu-preview-note"
        style={{
          fontSize: 10,
          color: colors.textSubtle,
          marginTop: 2,
          textAlign: 'center',
        }}
      >
        Preview: grade + reframe + caption + hook langsung &middot; ducking SFX/BGM dirender saat ekspor (tidak di-preview langsung)
      </div>
      </div>
    </TooltipProvider>
  );
}

const styles = {
  // The player fills the centre column width; the viewport inside it
  // is sized by BOTH the column width and the zone height (cqh from
  // the centre column's container-type: size in
  // HighlightReviewWorkspace). Before this, the viewport was always
  // column-width wide, so at 1280x720 (upper zone ~330-400px) it was
  // either clipped by the grid or flex-squeezed shorter than 16:9,
  // which letterboxed the video inside a wider box and misaligned
  // the 9:16 crop overlay with the actual picture. Now the viewport
  // is always exactly 16:9 and fully inside the zone; the controls
  // bar keeps the full column width below it, so it never wraps just
  // because the picture got shorter. 49px = controls bar (43px) +
  // its 6px top margin.
  playerContainer: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    width: '100%',
    height: '100%',
    maxWidth: '100%',
    minWidth: 0,
    maxHeight: '100%',
    minHeight: 0,
    overflow: 'hidden',
    background: 'transparent',
  },
  stageWrapper: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    width: '100%',
    containerType: 'size',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  viewport: {
    position: 'relative',
    width: 'min(100%, calc((100cqh - 49px) * 9 / 16))',
    aspectRatio: '9 / 16',
    flexShrink: 0,
    background: colors.black,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    cursor: 'pointer',
  },
  matteBand: {
    position: 'absolute',
    left: 0,
    right: 0,
    background: 'rgba(14, 14, 18, 0.92)',
    pointerEvents: 'none',
  },
  videoElement: {
    width: '100%',
    height: '100%',
    objectFit: 'contain',
  },
  noSource: {
    color: colors.textSubtle,
    fontSize: 14,
    padding: '0 12px',
    textAlign: 'center',
    overflowWrap: 'break-word',
  },
  errorOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    background: 'rgba(0,0,0,0.85)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 10,
  },
  errorText: {
    color: colors.danger,
    fontSize: 14,
    fontWeight: 600,
  },
  controlsBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    rowGap: 4,
    flexShrink: 0,
    width: 'min(100%, 760px)',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    marginTop: 6,
    padding: '6px 8px',
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    // Narrow centre columns hide the rate group + crop label (see
    // the container query above) so the bar stays one row tall and
    // the height-bound viewport math stays exact.
    containerType: 'inline-size',
  },
  transportGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
  },
  cutMenuBtn: {
    display: 'flex', alignItems: 'center', gap: 6, background: 'transparent',
    border: 'none', color: colors.text, fontSize: 12, padding: '6px 10px',
    cursor: 'pointer', textAlign: 'left', borderRadius: 4, whiteSpace: 'nowrap',
  },
  iconBtn: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    flexShrink: 0,
    borderRadius: 4,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    color: colors.text,
    cursor: 'pointer',
    transition: 'background 0.15s',
  },
  playBtn: {
    background: colors.accentHover,
    color: colors.accentInk,
    border: `1px solid ${colors.accent}`,
  },
  activeToggle: {
    background: colors.accentHover,
    color: colors.accentInk,
    borderColor: colors.accent,
  },
  btnText: {
    fontSize: 11,
    fontWeight: 700,
  },
  cropSliderGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  mutedIcon: {
    color: colors.textMuted,
  },
  sliderLabel: {
    fontSize: 11,
    color: colors.textMuted,
    lineHeight: 1.4,
    whiteSpace: 'nowrap',
  },
  rangeInput: {
    width: 100,
    cursor: 'pointer',
    accentColor: colors.accent,
  },
  sliderValue: {
    fontSize: 11,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
    minWidth: 28,
    flexShrink: 0,
  },
  secondaryControls: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    width: '100%',
    minWidth: 0,
  },
  auxGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  rateGroup: {
    display: 'flex',
    borderRadius: 4,
    overflow: 'hidden',
    border: `1px solid ${colors.border}`,
  },
  rateBtn: {
    background: colors.surfaceRaised,
    border: 'none',
    borderRight: `1px solid ${colors.border}`,
    color: colors.textMuted,
    padding: '3px 5px',
    fontSize: 10,
    cursor: 'pointer',
  },
  activeRateBtn: {
    background: colors.accentHover,
    color: colors.accentInk,
    fontWeight: 600,
  },
};
