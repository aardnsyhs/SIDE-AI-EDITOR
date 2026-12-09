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
} from 'lucide-react';
import CropGuide916 from './CropGuide916';
import { findActiveSubtitleSync } from '../../utils/subtitleUtils';
import { colors } from '../../theme';
import { Slider } from '../ui/slider';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';

export default function MasterPlayer({
  src,
  trimStartSec = 0,
  trimEndSec = 30,
  cropOffsetX = 0.5,
  subtitleCards = [],
  onChangeCropOffsetX,
  onTimeUpdate,
  seekTargetSec = null,
  onToggleFocusPreview,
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
  const [duration, setDuration] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [loopTrim, setLoopTrim] = useState(false);
  const [showGuides, setShowGuides] = useState(true);
  const [showCropGuide, setShowCropGuide] = useState(true);
  const [videoError, setVideoError] = useState(null);

  // Defect fix (2026-12-07): the crop-guide band labels ("CENTER SHARP
  // (1000px)" etc.) are centred in the same stage as the empty-state
  // message ("No video source loaded"), so the two texts render on top of
  // each other when no video is loaded. Hide the guide labels whenever
  // there is no playable source, so the empty/error message stands alone.
  // The 9:16 geometry itself is untouched; only the labels are gated.
  const hasVideoSource = Boolean(src) && !videoError;

  const sortedSubtitleCards = useMemo(() => {
    if (!Array.isArray(subtitleCards) || subtitleCards.length === 0) return [];
    return subtitleCards.slice().sort((a, b) => a.start_sec - b.start_sec);
  }, [subtitleCards]);

  const activeSubtitleCard = useMemo(() => {
    const { activeCardIndex } = findActiveSubtitleSync(sortedSubtitleCards, currentTime);
    return activeCardIndex >= 0 ? sortedSubtitleCards[activeCardIndex] : null;
  }, [sortedSubtitleCards, currentTime]);

  // Reset player position and playing state when the VOD source changes.
  useEffect(() => {
    lastSyncTimeRef.current = 0;
    setIsPlaying(false);
    setCurrentTime(0);
  }, [src]);

  // Sync external seek targets even when seeking repeatedly to the same second.
  useEffect(() => {
    const resolvedSec = seekTargetSec && typeof seekTargetSec === 'object'
      ? seekTargetSec.sec
      : seekTargetSec;
    if (typeof resolvedSec === 'number' && Number.isFinite(resolvedSec) && videoRef.current) {
      videoRef.current.currentTime = resolvedSec;
      lastSyncTimeRef.current = resolvedSec;
      setCurrentTime(resolvedSec);
      if (onTimeUpdate) onTimeUpdate(resolvedSec);
    }
  }, [seekTargetSec, onTimeUpdate]);

  // Handle video element time updates
  const handleTimeUpdate = useCallback(() => {
    if (!videoRef.current) return;
    const t = videoRef.current.currentTime;
    lastSyncTimeRef.current = t;
    setCurrentTime(t);
    if (onTimeUpdate) onTimeUpdate(t);

    // Loop within trim bounds if enabled
    if (loopTrim && t >= trimEndSec) {
      const next = Math.max(0, trimStartSec);
      videoRef.current.currentTime = next;
      lastSyncTimeRef.current = next;
    }
  }, [loopTrim, trimStartSec, trimEndSec, onTimeUpdate]);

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
          if (loopTrim && t >= trimEndSec) {
            v.currentTime = Math.max(0, trimStartSec);
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isPlaying, loopTrim, trimStartSec, trimEndSec, onTimeUpdate]);

  const togglePlay = useCallback(() => {
    if (!videoRef.current) return;
    if (videoRef.current.paused) {
      // If playhead is outside or at end of trim, jump to trimStart
      if (videoRef.current.currentTime >= trimEndSec || videoRef.current.currentTime < trimStartSec) {
        videoRef.current.currentTime = Math.max(0, trimStartSec);
      }
      videoRef.current.play().then(() => setIsPlaying(true)).catch(() => {});
    } else {
      videoRef.current.pause();
      setIsPlaying(false);
    }
  }, [trimStartSec, trimEndSec]);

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
    if (!videoRef.current) return;
    videoRef.current.currentTime = Math.max(0, trimStartSec);
    setCurrentTime(trimStartSec);
    if (onTimeUpdate) onTimeUpdate(trimStartSec);
  }, [trimStartSec, onTimeUpdate]);

  const jumpToOut = useCallback(() => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = Math.min(duration, trimEndSec);
    setCurrentTime(trimEndSec);
    if (onTimeUpdate) onTimeUpdate(trimEndSec);
  }, [duration, trimEndSec, onTimeUpdate]);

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
      <div style={styles.playerContainer}>
      {/* Video Viewport Area with 9:16 Crop Overlay */}
      <div
        style={styles.viewport}
        onClick={handleViewportClick}
        onDoubleClick={handleViewportDoubleClick}
        title="Click to play or pause, double-click for Focus Preview"
        aria-label="Video preview: click to play or pause, double-click for Focus Preview"
      >
        {src ? (
          <video
            ref={videoRef}
            src={src}
            style={styles.videoElement}
            onTimeUpdate={handleTimeUpdate}
            onSeeked={handleTimeUpdate}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => setIsPlaying(false)}
            onLoadedMetadata={() => {
              if (videoRef.current) {
                setDuration(videoRef.current.duration || 0);
                setVideoError(null);
              }
            }}
            onError={() => {
              setVideoError('Unable to load video source for playback');
            }}
            playsInline
          />
        ) : (
          <div style={styles.noSource}>
            <p>No video source loaded</p>
          </div>
        )}

        {videoError && (
          <div style={styles.errorOverlay}>
            <p style={styles.errorText}>{videoError}</p>
          </div>
        )}

        {/* 9:16 Portrait Framing Guide & Live Subtitle Overlay */}
        <CropGuide916
          cropOffsetX={cropOffsetX}
          onChangeCropOffsetX={onChangeCropOffsetX}
          showOverlay={showCropGuide}
          showGuides={showGuides && hasVideoSource}
          activeSubtitleCard={activeSubtitleCard}
        />
      </div>

      {/* Primary Transport Controls */}
      <div style={styles.controlsBar}>
        <div style={styles.transportGroup}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={jumpToIn}
                title="Jump to Trim In"
                aria-label="Jump to Trim In"
              >
                <span style={styles.btnText}>In</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>Jump to Trim In</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={() => stepFrame(-1)}
                title="Step Back 1 Frame (Left Arrow)"
                aria-label="Step Back 1 Frame"
              >
                <SkipBack size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Step Back 1 Frame (Left Arrow)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{ ...styles.iconBtn, ...styles.playBtn }}
                onClick={togglePlay}
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                aria-label={isPlaying ? 'Pause video' : 'Play video'}
              >
                {isPlaying ? <Pause size={20} aria-hidden="true" /> : <Play size={20} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>{isPlaying ? 'Pause (Space)' : 'Play (Space)'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={() => stepFrame(1)}
                title="Step Forward 1 Frame (Right Arrow)"
                aria-label="Step Forward 1 Frame"
              >
                <SkipForward size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Step Forward 1 Frame (Right Arrow)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={jumpToOut}
                title="Jump to Trim Out"
                aria-label="Jump to Trim Out"
              >
                <span style={styles.btnText}>Out</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>Jump to Trim Out</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{
                  ...styles.iconBtn,
                  ...(loopTrim ? styles.activeToggle : {}),
                }}
                onClick={() => setLoopTrim((p) => !p)}
                title="Loop Trim Bounds"
                aria-label="Loop Trim Bounds"
              >
                <Repeat size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Loop Trim Bounds</TooltipContent>
          </Tooltip>
        </div>

        {/* Crop Offset Slider */}
        <div style={styles.cropSliderGroup}>
          <Crop size={16} aria-hidden="true" style={styles.mutedIcon} />
          <span style={styles.sliderLabel}>9:16 Crop X:</span>
          <Slider
            min={0}
            max={1}
            step={0.01}
            value={[cropOffsetX]}
            onValueChange={([v]) => onChangeCropOffsetX?.(v)}
            aria-label="9:16 Portrait Horizontal Crop Offset"
            className="w-[100px]"
          />
          <span style={styles.sliderValue}>{(cropOffsetX * 100).toFixed(0)}%</span>
        </div>

        {/* View and Audio Controls */}
        <div style={styles.auxGroup}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={{ ...styles.iconBtn, ...(showCropGuide ? styles.activeToggle : {}) }}
                onClick={() => setShowCropGuide((p) => !p)}
                title="Toggle 9:16 Portrait Mask"
                aria-label="Toggle 9:16 Portrait Mask"
              >
                {showCropGuide ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>Toggle 9:16 Portrait Mask</TooltipContent>
          </Tooltip>

          {/* Speed Selector */}
          <div style={styles.rateGroup}>
            {[0.5, 1.0, 1.5, 2.0].map((rate) => (
              <button
                key={rate}
                style={{
                  ...styles.rateBtn,
                  ...(playbackRate === rate ? styles.activeRateBtn : {}),
                }}
                onClick={() => changeRate(rate)}
                aria-label={`Playback speed ${rate}x`}
              >
                {rate}x
              </button>
            ))}
          </div>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                style={styles.iconBtn}
                onClick={toggleMute}
                title={isMuted ? 'Unmute' : 'Mute'}
                aria-label={isMuted ? 'Unmute' : 'Mute'}
              >
                {isMuted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent>{isMuted ? 'Unmute' : 'Mute'}</TooltipContent>
          </Tooltip>
        </div>
      </div>
      </div>
    </TooltipProvider>
  );
}

const styles = {
  playerContainer: {
    display: 'flex',
    flexDirection: 'column',
    background: colors.background,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    overflow: 'hidden',
  },
  viewport: {
    position: 'relative',
    width: '100%',
    aspectRatio: '16 / 9',
    background: colors.black,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    cursor: 'pointer',
  },
  videoElement: {
    width: '100%',
    height: '100%',
    objectFit: 'contain',
  },
  noSource: {
    color: colors.textSubtle,
    fontSize: 14,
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
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '6px 12px',
    background: colors.surface,
    borderTop: `1px solid ${colors.border}`,
    flexWrap: 'wrap',
    gap: 10,
  },
  transportGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
  },
  iconBtn: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 30,
    height: 30,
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
    gap: 8,
  },
  mutedIcon: {
    color: colors.textMuted,
  },
  sliderLabel: {
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 1.4,
  },
  rangeInput: {
    width: 100,
    cursor: 'pointer',
    accentColor: colors.accent,
  },
  sliderValue: {
    fontSize: 12,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
    minWidth: 32,
  },
  auxGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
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
    padding: '4px 6px',
    fontSize: 11,
    cursor: 'pointer',
  },
  activeRateBtn: {
    background: colors.accentHover,
    color: colors.accentInk,
    fontWeight: 600,
  },
};
