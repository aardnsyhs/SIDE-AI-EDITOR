import React, { useRef, useState, useCallback, useMemo } from "react";
import { RotateCcw, ArrowLeftToLine, ArrowRightToLine, Scissors } from "lucide-react";
import {
  clampTrimRange,
  MAX_CLIP_SEC,
  MIN_CLIP_SEC,
} from "../../utils/trimUtils";
import { colors } from '../../theme';

function fmtTime(sec) {
  if (sec == null || isNaN(sec)) return "00:00.00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}

// Deterministic waveform pattern (TrimTimeline.jsx, waveformBars, line 35).
// VERIFIED by grep (2026-12-07): no real audio peak or sample data exists
// anywhere in src/app. The only "peak" in the codebase is EvidenceInspector's
// peak_score, a candidate scoring value, not audio samples, and TrimTimeline
// receives only time bounds, a label, and bgmApplied. So this renders a
// stable, deterministic bar pattern seeded from the clip identity, NOT
// measured audio. It is labelled illustrative in the UI (title attributes on
// both waveform layers) and must never be presented as measured peaks.
function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function waveformBars(seed, count) {
  let state = hashSeed(seed) || 1;
  const bars = [];
  for (let i = 0; i < count; i++) {
    // mulberry32 step, deterministic across renders for the same seed.
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    const env = 0.55 + 0.45 * Math.abs(Math.sin(i / 8));
    bars.push(Math.max(0.12, Math.min(1, (0.2 + 0.8 * r) * env)));
  }
  return bars;
}

export default function TrimTimeline({
  currentSec = 0,
  totalDurationSec = 100,
  originalStartSec = 0,
  originalEndSec = 30,
  trimStartSec = 0,
  trimEndSec = 30,
  coreStartSec = null,
  contextMissing = false,
  editedTimeline = null,
  editedTimeSec = 0,
  onSeekEdited = null,
  onSplitSegment = null,
  onDeleteSegment = null,
  onTrimSegmentEdge = null,
  selectedSegIndex: controlledSegIndex = undefined,
  onSelectSegment = null,
  onRetimeSubtitleCard = null,
  onShiftSubtitleCard = null,
  editMarkers = [],
  onToggleEditMarker = null,
  onTrimChange,
  onSeek,
  onResetTrim,
  candidateLabel = "Timeline",
}) {
  const trackRef = useRef(null);
  const dragRef = useRef(null);
  // Hover time tooltip (2026-12-07): {x, w, sec} while the pointer is
  // over the Context Zoom Window strip. pointerEvents none, so it can
  // never intercept clicks or drags; it is hidden while a trim handle
  // is being dragged.
  const [hover, setHover] = useState(null);
  const [timelineZoom, setTimelineZoom] = useState(1.5);
  const [internalSegIndex, setInternalSegIndex] = useState(null);
  const selectedSegIndex = controlledSegIndex !== undefined ? controlledSegIndex : internalSegIndex;
  const setSelectedSegIndex = (idx) => {
    if (onSelectSegment) onSelectSegment(idx);
    if (controlledSegIndex === undefined) setInternalSegIndex(idx);
  };
  const segDragRef = useRef(null);
  const [selectedSubId, setSelectedSubId] = useState(null);
  const subTrackRef = useRef(null);
  const subDragRef = useRef(null);
  const duration = Math.max(0, trimEndSec - trimStartSec);
  const minDuration = Math.min(MIN_CLIP_SEC, Math.max(0, totalDurationSec));
  const maxDuration = Math.min(MAX_CLIP_SEC, Math.max(0, totalDurationSec));

  // Platform duration classification badge
  let badgeColor = colors.danger; // Red
  let badgeText =
    totalDurationSec < MIN_CLIP_SEC
      ? `Source shorter than ${MIN_CLIP_SEC}s minimum`
      : `Out of Bounds (<${MIN_CLIP_SEC}s or >${MAX_CLIP_SEC}s)`;
  if (duration >= 20.0 && duration <= 60.0) {
    badgeColor = colors.success; // Green
    badgeText = "Optimal TikTok / Shorts (20s - 60s)";
  } else if (duration > 60.0 && duration <= 90.0) {
    badgeColor = colors.warning; // Amber
    badgeText = "Acceptable Long-Form (60s - 90s)";
  } else if (
    totalDurationSec >= MIN_CLIP_SEC &&
    duration >= MIN_CLIP_SEC &&
    duration < 20.0
  ) {
    badgeColor = colors.warning;
    badgeText = "Short Clip (10s - 20s)";
  }

  // Calculate percentages relative to the local context window around the moment:
  // Show a zoomed window around the candidate: 10s before originalStart and 10s after originalEnd
  const viewStart = Math.max(0, originalStartSec - 10);
  const viewEnd = Math.min(
    totalDurationSec,
    Math.max(originalEndSec + 10, viewStart + 30),
  );
  const viewSpan = Math.max(1, viewEnd - viewStart);

  const getPct = (sec) => {
    const clamped = Math.max(viewStart, Math.min(viewEnd, sec));
    return ((clamped - viewStart) / viewSpan) * 100;
  };

  const origStartPct = getPct(originalStartSec);
  const origEndPct = getPct(originalEndSec);
  const trimStartPct = getPct(trimStartSec);
  const trimEndPct = getPct(trimEndSec);
  const hasContextLead =
    !contextMissing &&
    typeof coreStartSec === "number" &&
    Number.isFinite(coreStartSec) &&
    coreStartSec > trimStartSec + 0.1 &&
    coreStartSec <= trimEndSec;
  const contextEndPct = hasContextLead ? getPct(Math.min(coreStartSec, trimEndSec)) : trimStartPct;
  const playheadPct = getPct(currentSec);

  // Illustrative waveform bars, deterministic per clip (see waveformBars).
  // Same clip and same view window always produce the same bars.
  const zoomWave = useMemo(
    () =>
      waveformBars(
        `zoom:${candidateLabel}:${totalDurationSec}:${viewStart.toFixed(2)}-${viewEnd.toFixed(2)}`,
        96,
      ),
    [candidateLabel, totalDurationSec, viewStart, viewEnd],
  );

  const handleTrackClick = useCallback(
    (e) => {
      if (!trackRef.current || !onSeek) return;
      const rect = trackRef.current.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const ratio = Math.max(0, Math.min(1, clickX / rect.width));
      const targetSec = viewStart + ratio * viewSpan;
      onSeek(targetSec);
    },
    [viewStart, viewSpan, onSeek],
  );

  // Hover position on the zoom strip, converted to a time with the same
  // mapping as click-to-seek. Hidden while a trim handle is dragged so
  // the tooltip never fights the drag.
  const handleTrackPointerMove = (e) => {
    if (!trackRef.current) return;
    if (dragRef.current) {
      setHover(null);
      return;
    }
    const rect = trackRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = e.clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, x / rect.width));
    setHover({ x, w: rect.width, sec: viewStart + ratio * viewSpan });
  };

  const handlePointerDown = (edge) => (e) => {
    if (!onTrimChange) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { edge, pointerId: e.pointerId };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e) => {
    const drag = dragRef.current;
    if (
      !drag ||
      drag.pointerId !== e.pointerId ||
      !trackRef.current ||
      !onTrimChange
    )
      return;
    const rect = trackRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left) / rect.width),
    );
    const pointerSec = viewStart + ratio * viewSpan;
    onTrimChange(
      clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge: drag.edge,
        pointerSec,
      }),
    );
  };

  const endPointerDrag = (e) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleKeyDown = (edge) => (e) => {
    if (!onTrimChange) return;
    const step = e.shiftKey ? 5 : 1;
    let pointerSec;
    if (e.key === "ArrowLeft")
      pointerSec = (edge === "start" ? trimStartSec : trimEndSec) - step;
    else if (e.key === "ArrowRight")
      pointerSec = (edge === "start" ? trimStartSec : trimEndSec) + step;
    else if (e.key === "Home") pointerSec = 0;
    else if (e.key === "End") pointerSec = totalDurationSec;
    else return;
    e.preventDefault();
    e.stopPropagation();
    onTrimChange(
      clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge,
        pointerSec,
      }),
    );
  };

  const handleProps = (edge, value) => ({
    role: "slider",
    tabIndex: onTrimChange ? 0 : -1,
    "aria-label": edge === "start" ? "Trim start" : "Trim end",
    "aria-valuemin":
      edge === "start"
        ? Math.max(0, trimEndSec - maxDuration)
        : trimStartSec + minDuration,
    "aria-valuemax":
      edge === "start"
        ? trimEndSec - minDuration
        : Math.min(totalDurationSec, trimStartSec + maxDuration),
    "aria-valuenow": value,
    "aria-valuetext": fmtTime(value),
    "aria-disabled": !onTrimChange,
    onPointerDown: handlePointerDown(edge),
    onPointerMove: handlePointerMove,
    onPointerUp: endPointerDrag,
    onPointerCancel: endPointerDrag,
    onLostPointerCapture: endPointerDrag,
    onKeyDown: handleKeyDown(edge),
    onClick: (e) => e.stopPropagation(),
  });

  const handleSetInToPlayhead = () => {
    if (!onTrimChange) return;
    onTrimChange(
      clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge: "start",
        pointerSec: currentSec,
      }),
    );
  };

  const handleSetOutToPlayhead = () => {
    if (!onTrimChange) return;
    onTrimChange(
      clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge: "end",
        pointerSec: currentSec,
      }),
    );
  };

  const handleReset = () => {
    if (!onTrimChange) {
      onResetTrim?.();
      return;
    }
    onTrimChange(
      clampTrimRange({
        trimStartSec: originalStartSec,
        trimEndSec: originalEndSec,
        totalDurationSec,
      }),
    );
  };

  const editedDuration = editedTimeline?.totalEditedSec ?? duration;
  const editedSegments = Array.isArray(editedTimeline?.segments) ? editedTimeline.segments : [];
  const hasEditedSegments = editedSegments.length > 0 && editedDuration > 0;
  const displayDuration = hasEditedSegments ? editedDuration : duration;
  const editedPlayheadPct =
    displayDuration > 0
      ? Math.max(0, Math.min(100, ((editedTimeSec || 0) / displayDuration) * 100))
      : 0;

  return (
    <div style={styles.container}>
      <div style={styles.headerRow}>
        <div style={styles.timecodeGroup}>
          <span style={styles.label}>{hasEditedSegments ? "Edited:" : "In:"}</span>
          <span style={styles.playheadTimecode} data-testid="edited-time-readout">
            {hasEditedSegments ? `${fmtTime(editedTimeSec || 0)} / ${fmtTime(displayDuration)}` : fmtTime(trimStartSec)}
          </span>
          <span style={styles.label}>Source:</span>
          <span style={styles.timecode}>
            {fmtTime(trimStartSec)} - {fmtTime(trimEndSec)}
          </span>
          {!hasEditedSegments && (
            <>
              <span style={styles.label}>Playhead:</span>
              <span style={styles.playheadTimecode}>{fmtTime(currentSec)}</span>
            </>
          )}
        </div>

        <div style={styles.durationBadgeGroup}>
          <span
            style={{
              ...styles.badge,
              borderColor: badgeColor,
              color: badgeColor,
            }}
          >
            {duration.toFixed(1)}s &bull; {badgeText}
          </span>
        </div>

        <div style={styles.buttonGroup}>
          <button
            style={styles.actionBtn}
            onClick={handleSetInToPlayhead}
            title="Set In-point to current playhead position"
            aria-label="Set In-point to current playhead"
          >
            <ArrowLeftToLine size={16} aria-hidden="true" />
            Set In
          </button>
          <button
            style={styles.actionBtn}
            onClick={handleSetOutToPlayhead}
            title="Set Out-point to current playhead position"
            aria-label="Set Out-point to current playhead"
          >
            <ArrowRightToLine size={16} aria-hidden="true" />
            Set Out
          </button>
          <button
            style={styles.actionBtn}
            onClick={handleReset}
            title="Reset trim bounds to original AI detection interval"
            aria-label="Reset trim to AI bounds"
          >
            <RotateCcw size={16} aria-hidden="true" />
            Reset AI
          </button>
          {hasEditedSegments && onSplitSegment && (
            <button
              type="button"
              data-testid="timeline-split-btn"
              style={styles.actionBtn}
              onClick={() => onSplitSegment(editedTimeSec || 0)}
              title="Cut at playhead: split the piece under the playhead (C or S). Click the ruler/segment to seek first, then cut."
              aria-label="Cut at playhead"
            >
              <Scissors size={14} aria-hidden="true" /> Cut
            </button>
          )}
          {hasEditedSegments && onDeleteSegment && (
            <button
              type="button"
              data-testid="timeline-delete-seg-btn"
              disabled={selectedSegIndex === null || (editedTimeline?.render_segments?.length || 0) <= 1}
              style={{
                ...styles.actionBtn,
                opacity: selectedSegIndex === null || (editedTimeline?.render_segments?.length || 0) <= 1 ? 0.45 : 1,
              }}
              onClick={() => {
                if (selectedSegIndex !== null) {
                  onDeleteSegment(selectedSegIndex);
                  setSelectedSegIndex(null);
                }
              }}
              title="Ripple delete selected piece: removes it and closes the gap (Del)"
            >
              Del Seg
            </button>
          )}
          <button
            type="button"
            data-testid="timeline-zoom-out"
            style={styles.actionBtn}
            onClick={() => setTimelineZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
            title="Zoom out timeline"
          >
            -
          </button>
          <span style={{ fontSize: 10, fontFamily: 'monospace', color: colors.textMuted }}>
            {timelineZoom}x
          </span>
          <button
            type="button"
            data-testid="timeline-zoom-in"
            style={styles.actionBtn}
            onClick={() => setTimelineZoom((z) => Math.min(4, Number((z + 0.5).toFixed(1))))}
            title="Zoom in timeline"
          >
            +
          </button>
        </div>
      </div>

      <div style={{ overflowX: 'auto', width: '100%' }}>
        <div style={{ width: `${timelineZoom * 100}%`, minWidth: '100%' }}>
      {hasEditedSegments && (
        <div
          data-testid="edited-timeline-track"
          onPointerMove={(e) => {
            const drag = segDragRef.current;
            if (!drag || !onTrimSegmentEdge) return;
            const rect = e.currentTarget.getBoundingClientRect();
            if (!rect || rect.width <= 0) return;
            if (Math.abs(e.clientX - drag.startX) < 2) return;
            drag.moved = true;
            const dt = ((e.clientX - drag.startX) / rect.width) * displayDuration;
            onTrimSegmentEdge(drag.renderIndex, drag.edge, drag.origSourceSec + dt, !drag.recorded);
            drag.recorded = true;
          }}
          onPointerUp={() => { segDragRef.current = segDragRef.current?.moved ? { moved: true } : null; }}
          onPointerCancel={() => { segDragRef.current = null; }}
          onClick={(e) => {
            if (!onSeekEdited) return;
            const rect = e.currentTarget.getBoundingClientRect();
            if (!rect || rect.width <= 0) return;
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            onSeekEdited(ratio * displayDuration);
          }}
          style={{
            position: "relative",
            height: 24,
            borderRadius: 6,
            overflow: "hidden",
            display: "flex",
            background: "rgba(255,255,255,0.04)",
            border: `1px solid ${colors.border}`,
            marginBottom: 4,
            cursor: onSeekEdited ? "pointer" : "default",
          }}
          title="Edited Timeline (click to seek or select segment)"
        >
          {editedSegments.map((seg) => {
            const segDur = Math.max(0, seg.edited_end_sec - seg.edited_start_sec);
            const widthPct = (segDur / displayDuration) * 100;
            const testId =
              seg.kind === "HOOK"
                ? "timeline-hook-segment"
                : seg.kind === "KONTEKS"
                  ? "timeline-context-segment"
                  : "timeline-core-segment";
            const bg =
              seg.kind === "HOOK"
                ? "rgba(255, 255, 255, 0.16)"
                : seg.kind === "KONTEKS"
                  ? "rgba(251, 191, 36, 0.22)"
                  : "rgba(56, 189, 248, 0.16)";
            const textColor =
              seg.kind === "HOOK"
                ? colors.text
                : seg.kind === "KONTEKS"
                  ? colors.warning
                  : colors.sky;
            const isSegSelected =
              !seg.is_hook && typeof seg.render_index === "number" && seg.render_index === selectedSegIndex;
            return (
              <div
                key={seg.id}
                data-testid={testId}
                onClick={(e) => {
                  if (segDragRef.current?.moved) { segDragRef.current = null; return; }
                  if (!seg.is_hook && typeof seg.render_index === "number") {
                    // Seek to the clicked point inside the piece (not
                    // its start) so click-ruler-then-Cut cuts there.
                    e.stopPropagation();
                    setSelectedSegIndex(seg.render_index);
                    if (onSeekEdited) {
                      const track = e.currentTarget.parentElement;
                      const rect = track?.getBoundingClientRect();
                      if (rect && rect.width > 0) {
                        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                        onSeekEdited(ratio * displayDuration);
                      } else {
                        onSeekEdited(seg.edited_start_sec);
                      }
                    }
                  }
                }}
                style={{
                  width: `${widthPct}%`,
                  minWidth: seg.kind === "HOOK" ? 64 : 44,
                  flexShrink: seg.kind === "HOOK" ? 0 : 1,
                  padding: "0 4px",
                  height: "100%",
                  background: bg,
                  borderRight: `1px solid ${colors.border}`,
                  outline: isSegSelected ? `2px solid ${colors.text}` : "none",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 9,
                  fontFamily: "monospace",
                  fontWeight: 700,
                  color: textColor,
                  overflow: "hidden",
                  whiteSpace: "nowrap",
                  position: "relative",
                }}
              >
                {(() => {
                  const rs = editedTimeline?.render_segments?.[seg.render_index];
                  if (!rs || seg.is_hook || !onTrimSegmentEdge) return null;
                  const handle = (edge, sourceSec) => (
                    <span
                      key={edge}
                      data-testid={`timeline-seg-edge-${edge}`}
                      title={`Drag to trim piece ${edge === "start" ? "start" : "end"}`}
                      onPointerDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedSegIndex(seg.render_index);
                        segDragRef.current = {
                          renderIndex: seg.render_index, edge,
                          startX: e.clientX, origSourceSec: sourceSec,
                          moved: false, recorded: false,
                        };
                      }}
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        position: "absolute", top: 0, bottom: 0, width: 7,
                        [edge === "start" ? "left" : "right"]: 0,
                        cursor: "ew-resize", touchAction: "none", zIndex: 2,
                        background: "rgba(255,255,255,0.18)",
                      }}
                    />
                  );
                  return (
                    <>
                      {Math.abs(seg.source_start_sec - rs.start_sec) < 0.001 && handle("start", rs.start_sec)}
                      {Math.abs(seg.source_end_sec - rs.end_sec) < 0.001 && handle("end", rs.end_sec)}
                    </>
                  );
                })()}
                {seg.kind === "HOOK" ? `HOOK ${segDur.toFixed(1)}s` : `${seg.label} (${segDur.toFixed(1)}s)`}
              </div>
            );
          })}
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${editedPlayheadPct}%`,
              width: 2,
              background: colors.text,
              pointerEvents: "none",
            }}
          />
        </div>
      )}

      {hasEditedSegments && Array.isArray(editedTimeline?.editedSubtitleCards) && (
        <div
          ref={subTrackRef}
          data-testid="timeline-subtitle-track"
          onPointerMove={(e) => {
            const drag = subDragRef.current;
            if (!drag || !subTrackRef.current) return;
            const rect = subTrackRef.current.getBoundingClientRect();
            if (!rect || rect.width <= 0) return;
            const dt = ((e.clientX - drag.startX) / rect.width) * displayDuration;
            if (drag.edge === "move") {
              if (!onShiftSubtitleCard || Math.abs(e.clientX - drag.startX) < 3) return;
              drag.moved = true;
              // Cumulative delta from drag start; workspace snaps the
              // resulting start to the nearest speech onset.
              onShiftSubtitleCard(drag.cardId, drag.absStart, dt, !drag.recorded);
              drag.recorded = true;
              return;
            }
            if (!onRetimeSubtitleCard) return;
            let nextStart = drag.origStart;
            let nextEnd = drag.origEnd;
            if (drag.edge === "start") {
              nextStart = Math.max(drag.minStart, Math.min(drag.origEnd - 0.2, drag.origStart + dt));
            } else {
              nextEnd = Math.min(drag.maxEnd, Math.max(drag.origStart + 0.2, drag.origEnd + dt));
            }
            const deltaStart = nextStart - drag.origStart;
            const deltaEnd = nextEnd - drag.origEnd;
            onRetimeSubtitleCard(
              drag.cardId,
              Number((drag.absStart + deltaStart).toFixed(3)),
              Number((drag.absEnd + deltaEnd).toFixed(3)),
            );
          }}
          onPointerUp={() => { subDragRef.current = subDragRef.current?.moved ? { moved: true } : null; }}
          onPointerCancel={() => { subDragRef.current = null; }}
          style={{
            position: "relative",
            height: 20,
            borderRadius: 4,
            background: "rgba(255,255,255,0.02)",
            border: `1px solid ${colors.border}`,
            marginBottom: 6,
            overflow: "hidden",
          }}
          title="Subtitle Track (click block to seek, drag block to shift timing with speech-onset snap, drag edges to retime)"
        >
          {editedTimeline.editedSubtitleCards.map((card, idx, arr) => {
            const leftPct = (card.start_sec / displayDuration) * 100;
            const wPct = (Math.max(0.15, card.end_sec - card.start_sec) / displayDuration) * 100;
            const prevEnd = idx > 0 ? arr[idx - 1].end_sec : (editedTimeline.hookDurationSec || 0);
            const nextStart = idx + 1 < arr.length ? arr[idx + 1].start_sec : displayDuration;
            const origAbsCard = editedTimeline._absCardMap?.[card.id];
            const absStart = origAbsCard ? origAbsCard.start_sec : card.start_sec;
            const absEnd = origAbsCard ? origAbsCard.end_sec : card.end_sec;
            const isSel = selectedSubId === card.id;
            return (
              <div
                key={card.id || idx}
                data-testid="timeline-subtitle-block"
                onPointerDown={(e) => {
                  if (!onShiftSubtitleCard) return;
                  subDragRef.current = {
                    cardId: card.id, edge: "move", startX: e.clientX,
                    absStart, absEnd, moved: false, recorded: false,
                  };
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedSubId(card.id);
                  if (subDragRef.current?.moved) { subDragRef.current = null; return; }
                  if (onSeekEdited) onSeekEdited(card.start_sec);
                }}
                style={{
                  position: "absolute",
                  top: 2,
                  bottom: 2,
                  left: `${leftPct}%`,
                  width: `${wPct}%`,
                  background: isSel ? "rgba(250, 204, 21, 0.35)" : "rgba(250, 204, 21, 0.18)",
                  border: `1px solid ${colors.warning}`,
                  borderRadius: 3,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  fontSize: 9,
                  color: colors.text,
                  padding: "0 3px",
                  overflow: "hidden",
                  whiteSpace: "nowrap",
                  cursor: onShiftSubtitleCard ? "grab" : "pointer",
                touchAction: "none",
                }}
                title={`${card.text} (${card.start_sec.toFixed(1)}s-${card.end_sec.toFixed(1)}s)`}
              >
                <span
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    subDragRef.current = {
                      cardId: card.id,
                      edge: "start",
                      startX: e.clientX,
                      origStart: card.start_sec,
                      origEnd: card.end_sec,
                      absStart,
                      absEnd,
                      minStart: prevEnd,
                      maxEnd: nextStart,
                    };
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                  }}
                  style={{ width: 4, height: "100%", cursor: "ew-resize", flexShrink: 0 }}
                />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{card.text}</span>
                <span
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    subDragRef.current = {
                      cardId: card.id,
                      edge: "end",
                      startX: e.clientX,
                      origStart: card.start_sec,
                      origEnd: card.end_sec,
                      absStart,
                      absEnd,
                      minStart: prevEnd,
                      maxEnd: nextStart,
                    };
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                  }}
                  style={{ width: 4, height: "100%", cursor: "ew-resize", flexShrink: 0 }}
                />
              </div>
            );
          })}
        </div>
      )}

      {hasEditedSegments && Array.isArray(editMarkers) && editMarkers.length > 0 && (
        <div
          data-testid="timeline-marker-track"
          style={{ position: "relative", height: 16, marginBottom: 6 }}
          title="SFX / edit variation markers (click to enable or disable)"
        >
          {editMarkers.map((marker) => (
            <button
              key={marker.marker_id}
              type="button"
              data-testid="timeline-edit-marker"
              data-marker-id={marker.marker_id}
              data-enabled={marker.enabled ? "true" : "false"}
              aria-pressed={Boolean(marker.enabled)}
              aria-label={`${marker.kind}${marker.sfx_kind ? ` ${marker.sfx_kind}` : ""} marker at ${marker.at_sec.toFixed(2)}s, ${marker.enabled ? "enabled" : "disabled"}`}
              title={`${marker.kind}${marker.sfx_kind ? ` ${marker.sfx_kind}` : ""} @ ${marker.at_sec.toFixed(2)}s (${marker.enabled ? "on, click to disable" : "off, click to enable"})`}
              onClick={(e) => { e.stopPropagation(); onToggleEditMarker && onToggleEditMarker(marker.marker_id); }}
              style={{
                position: "absolute",
                left: `${Math.max(0, Math.min(100, (marker.at_sec / displayDuration) * 100))}%`,
                top: 1,
                transform: "translateX(-50%)",
                width: 14, height: 14, padding: 0, borderRadius: "50%",
                border: `1px solid ${marker.kind === "sfx" ? colors.warning : colors.sky}`,
                background: marker.enabled
                  ? (marker.kind === "sfx" ? colors.warning : colors.sky)
                  : "transparent",
                opacity: marker.enabled ? 1 : 0.45,
                cursor: onToggleEditMarker ? "pointer" : "default",
                fontSize: 8, lineHeight: "12px", color: colors.black, fontWeight: 800,
              }}
            >
              {marker.kind === "sfx" ? "S" : marker.kind.slice(0, 1).toUpperCase()}
            </button>
          ))}
        </div>
      )}

      {/* Interactive Timeline Track */}
      <div
        ref={trackRef}
        style={styles.timelineTrack}
        onClick={handleTrackClick}
        onPointerMove={handleTrackPointerMove}
        onPointerLeave={() => setHover(null)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          onSeek?.(
            Math.max(
              viewStart,
              Math.min(viewEnd, currentSec + (e.key === "ArrowRight" ? 1 : -1)),
            ),
          );
        }}
        role="group"
        tabIndex={0}
        aria-label="Video scrubber and trim timeline"
      >
        {/* Original AI Interval Marker (Subtle blue-gray background) */}
        <div
          style={{
            ...styles.originalAiZone,
            left: `${origStartPct}%`,
            width: `${Math.max(0, origEndPct - origStartPct)}%`,
          }}
          title={`Original AI Evidence Interval: ${fmtTime(originalStartSec)} - ${fmtTime(originalEndSec)}`}
        />

        {/* User Active Trim Selection (Vibrant cyan/blue zone) */}
        <div
          style={{
            ...styles.activeTrimZone,
            left: `${trimStartPct}%`,
            width: `${Math.max(0, trimEndPct - trimStartPct)}%`,
          }}
        />

        {hasContextLead && (
          <div
            data-testid="timeline-context-segment"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${trimStartPct}%`,
              width: `${Math.max(0, contextEndPct - trimStartPct)}%`,
              background: "rgba(251, 191, 36, 0.18)",
              borderRight: `2px dashed ${colors.warning}`,
              pointerEvents: "none",
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "center",
              paddingTop: 2,
              zIndex: 2,
            }}
            title={`KONTEKS: ${fmtTime(trimStartSec)} - ${fmtTime(coreStartSec)}`}
          >
            <span
              style={{
                fontSize: 9,
                fontFamily: "monospace",
                fontWeight: 700,
                color: colors.warning,
                letterSpacing: "0.06em",
              }}
            >
              KONTEKS
            </span>
          </div>
        )}

        {/* Illustrative waveform in the Context Zoom Window strip.
            Deterministic pattern, not measured audio peaks. */}
        <div
          style={styles.waveformStrip}
          aria-hidden="true"
          title="Illustrative waveform pattern, not measured audio peaks"
        >
          <span
            data-testid="waveform-illustrative-label"
            style={{
              position: "absolute",
              left: 6,
              top: 2,
              fontSize: 9,
              fontFamily: "monospace",
              color: colors.textSubtle,
              pointerEvents: "none",
              zIndex: 1,
            }}
          >
            Illustrative waveform (not measured peaks)
          </span>
          {zoomWave.map((h, i) => (
            <span
              key={i}
              style={{ ...styles.waveformBar, height: `${Math.round(h * 100)}%` }}
            />
          ))}
        </div>

        {/* Trim In Handle */}
        <div
          {...handleProps("start", trimStartSec)}
          style={{
            ...styles.handle,
            ...styles.handleIn,
            left: `${trimStartPct}%`,
          }}
          title={`Trim In: ${fmtTime(trimStartSec)}`}
        >
          <span style={styles.handleLabel}>[</span>
        </div>

        {/* Trim Out Handle */}
        <div
          {...handleProps("end", trimEndSec)}
          style={{
            ...styles.handle,
            ...styles.handleOut,
            left: `${trimEndPct}%`,
          }}
          title={`Trim Out: ${fmtTime(trimEndSec)}`}
        >
          <span style={styles.handleLabel}>]</span>
        </div>

        {/* Playhead Indicator */}
        <div
          style={{
            ...styles.playhead,
            left: `${playheadPct}%`,
          }}
        />

        {/* Hover time tooltip (same time format as the timecodes) */}
        {hover && (
          <div
            data-testid="timeline-hover-tooltip"
            aria-hidden="true"
            style={{
              ...styles.hoverTooltip,
              left: `${Math.max(34, Math.min(hover.x, hover.w - 34))}px`,
            }}
          >
            {fmtTime(hover.sec)}
          </div>
        )}
      </div>
        </div>
      </div>

      <div style={styles.footerRow}>
        <span style={styles.muted}>{fmtTime(viewStart)}</span>
        <span style={styles.muted}>Context Zoom Window</span>
        <span style={styles.muted}>{fmtTime(viewEnd)}</span>
      </div>

    </div>
  );
}

const styles = {
  container: {
    background: colors.background,
    borderTop: `1px solid ${colors.borderStrong}`,
    padding: "6px 24px 8px",
    display: "flex",
    flexDirection: "column",
    gap: 3,
    width: "100%",
    minWidth: 0,
  },
  headerRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  timecodeGroup: {
    display: "flex",
    alignItems: "center",
    gap: 8,
  },
  label: {
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: "0.05em",
    textTransform: "uppercase",
    lineHeight: 1.4,
    color: colors.textMuted,
    fontFamily: "sans-serif",
  },
  timecode: {
    fontSize: 12,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
    color: colors.text,
    background: colors.border,
    padding: "2px 6px",
    borderRadius: 4,
  },
  playheadTimecode: {
    fontSize: 12,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
    color: colors.accent,
    background: colors.accentSurface,
    padding: "2px 6px",
    borderRadius: 4,
    fontWeight: 600,
  },
  durationBadgeGroup: {
    display: "flex",
    alignItems: "center",
  },
  badge: {
    fontSize: 11,
    fontWeight: 600,
    padding: "3px 8px",
    borderRadius: 4,
    border: "1px solid",
    background: colors.surfaceRaised,
  },
  buttonGroup: {
    display: "flex",
    alignItems: "center",
    gap: 6,
  },
  actionBtn: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    background: colors.border,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.text,
    padding: "4px 8px",
    borderRadius: 4,
    fontSize: 11,
    cursor: "pointer",
    transition: "background 0.15s",
  },
  timelineTrack: {
    position: "relative",
    height: 48,
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 8,
    cursor: "pointer",
    overflow: "hidden",
  },
  originalAiZone: {
    position: "absolute",
    top: 8,
    bottom: 8,
    background: "rgba(255, 255, 255, 0.12)",
    borderLeft: `1px dashed ${colors.textMuted}`,
    borderRight: `1px dashed ${colors.textMuted}`,
    borderRadius: 2,
    pointerEvents: "none",
  },
  activeTrimZone: {
    position: "absolute",
    top: 6,
    bottom: 6,
    background: "rgba(255, 255, 255, 0.28)",
    border: `1px solid ${colors.accent}`,
    borderRadius: 4,
    pointerEvents: "none",
  },
  handle: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 14,
    background: colors.accent,
    color: colors.black,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontWeight: 800,
    fontSize: 12,
    cursor: "ew-resize",
    touchAction: "none",
    userSelect: "none",
    zIndex: 4,
    boxShadow: "0 0 6px rgba(0,0,0,0.6)",
  },
  handleIn: {
    borderTopLeftRadius: 4,
    borderBottomLeftRadius: 4,
    transform: "translateX(-100%)",
  },
  handleOut: {
    borderTopRightRadius: 4,
    borderBottomRightRadius: 4,
  },
  handleLabel: {
    userSelect: "none",
  },
  playhead: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 2,
    background: colors.white,
    pointerEvents: "none",
    zIndex: 5,
  },
  hoverTooltip: {
    position: "absolute",
    top: 4,
    transform: "translateX(-50%)",
    background: colors.background,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 4,
    padding: "2px 6px",
    fontSize: 11,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
    color: colors.text,
    pointerEvents: "none",
    whiteSpace: "nowrap",
    zIndex: 6,
  },
  footerRow: {
    display: "flex",
    justifyContent: "space-between",
    padding: "0 2px",
  },
  muted: {
    fontSize: 10,
    color: colors.textSubtle,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
  },
  ruler: {
    display: "flex",
    justifyContent: "space-between",
    fontSize: 10.5,
    color: colors.textSubtle,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
    padding: "2px 2px 0",
  },
  trackRow: {
    display: "grid",
    gridTemplateColumns: "44px minmax(0, 1fr)",
    gap: 12,
    alignItems: "center",
  },
  trackLabel: {
    fontSize: 11,
    fontWeight: 800,
    color: colors.textMuted,
    textAlign: "center",
    background: colors.surfaceTint,
    borderRadius: 6,
    padding: "5px 0",
  },
  trackLane: {
    // Recessed well: sunken surface sits below the page background so the
    // lanes read as grooves the clips sit in, not flat panels.
    background: colors.surfaceSunken,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    height: 30,
    position: "relative",
    overflow: "hidden",
  },
  clipBlock: {
    position: "absolute",
    top: 3,
    bottom: 3,
    borderRadius: 6,
    fontSize: 11,
    fontWeight: 700,
    padding: "4px 10px",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    display: "flex",
    alignItems: "center",
  },
  clipVideo: {
    background: colors.trackVideo,
    border: `1px solid ${colors.accent}`,
    color: colors.white,
  },
  clipAudio: {
    background: colors.trackAudio,
    border: `1px solid ${colors.borderStrong}`,
    color: colors.textSecondary,
  },
  clipBgm: {
    background: colors.trackBgm,
    border: `1px solid ${colors.border}`,
    color: colors.textMuted,
  },
  clipLabel: {
    position: "relative",
    zIndex: 1,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    // Defect fix (2026-12-07): the label used to sit directly on top of
    // the tall waveform bars at the left edge of the A1 clip, which made
    // it unreadable. A solid chip keeps the text legible while the
    // waveform stays visible around and behind it.
    background: colors.background,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 4,
    padding: "2px 6px",
  },
  waveformStrip: {
    position: "absolute",
    left: 2,
    right: 2,
    bottom: 4,
    height: 40,
    display: "flex",
    alignItems: "flex-end",
    gap: 1,
    pointerEvents: "none",
    zIndex: 2,
  },
  waveformBar: {
    flex: "1 1 0",
    minWidth: 1,
    background: "rgba(255, 255, 255, 0.35)",
    borderRadius: 1,
  },
  waveformStripAudio: {
    position: "absolute",
    left: 8,
    right: 8,
    bottom: 4,
    height: 24,
    display: "flex",
    alignItems: "flex-end",
    gap: 1,
    pointerEvents: "none",
  },
  waveformBarAudio: {
    flex: "1 1 0",
    minWidth: 1,
    background: "rgba(255, 255, 255, 0.45)",
    borderRadius: 1,
  },
};
