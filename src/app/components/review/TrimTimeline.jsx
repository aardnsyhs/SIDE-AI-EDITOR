import React, { useRef, useState, useCallback, useEffect } from "react";
import { RotateCcw, ArrowLeftToLine, ArrowRightToLine, Scissors } from "lucide-react";
import {
  clampTrimRange,
  MAX_CLIP_SEC,
  MIN_CLIP_SEC,
} from "../../utils/trimUtils";
import { colors } from '../../theme';
import { Button } from '../ui/button';
import { Slider } from '../ui/slider';
import { Switch } from '../ui/switch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../ui/context-menu';

function fmtTime(sec) {
  if (sec == null || isNaN(sec)) return "00:00.00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}

// UIUX P1: tidak ada data peak audio terukur yang tersedia untuk
// komponen ini (tidak ada IPC peaks), jadi strip audio ditampilkan
// sebagai keadaan kosong yang jujur, bukan pola waveform buatan.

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
  onDeleteSubtitleCard = null,
  onShiftSubtitleCard = null,
  editMarkers = [],
  onToggleEditMarker = null,
  onTrimChange,
  onSeek,
  onResetTrim,
  candidateLabel = "Timeline",
  candidateId = null,
  hasCandidate = true,
  bgmFilename = null,
  bgmDurationSec = null,
  emptyText = null,
}) {
  const trackRef = useRef(null);
  const dragRef = useRef(null);
  // Hover time tooltip (2026-12-07): {x, w, sec} while the pointer is
  // over the Context Zoom Window strip. pointerEvents none, so it can
  // never intercept clicks or drags; it is hidden while a trim handle
  // is being dragged.
  const [hover, setHover] = useState(null);
  // UIUX P1: default fit (1x) supaya seluruh klip terlihat tanpa scroll.
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [dragReadout, setDragReadout] = useState(null);
  const [pendingDeleteSeg, setPendingDeleteSeg] = useState(null);
  const scrollRef = useRef(null);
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
  // UIUX P1: ganti kandidat membersihkan seleksi segmen/subtitle internal.
  useEffect(() => {
    setInternalSegIndex(null);
    setSelectedSubId(null);
    setDragReadout(null);
  }, [candidateId]);
  const duration = Math.max(0, trimEndSec - trimStartSec);
  const minDuration = Math.min(MIN_CLIP_SEC, Math.max(0, totalDurationSec));
  const maxDuration = Math.min(MAX_CLIP_SEC, Math.max(0, totalDurationSec));

  // Platform duration classification badge
  let badgeColor = "#ef4444"; // semantic danger
  let badgeText =
    totalDurationSec < MIN_CLIP_SEC
      ? `Sumber lebih pendek dari minimum ${MIN_CLIP_SEC} dtk`
      : `Di luar batas (<${MIN_CLIP_SEC} dtk atau >${MAX_CLIP_SEC} dtk)`;
  if (duration >= 20.0 && duration <= 60.0) {
    badgeColor = "#22c55e"; // semantic success
    badgeText = "Optimal TikTok / Shorts (20-60 dtk)";
  } else if (duration > 60.0 && duration <= 90.0) {
    badgeColor = "#f59e0b"; // semantic warning
    badgeText = "Panjang, masih diterima (60-90 dtk)";
  } else if (
    totalDurationSec >= MIN_CLIP_SEC &&
    duration >= MIN_CLIP_SEC &&
    duration < 20.0
  ) {
    badgeColor = colors.warning;
    badgeText = "Klip pendek (10-20 dtk)";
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
    setDragReadout(
      `Trim ${drag.edge === "start" ? "awal" : "akhir"}: ${fmtTime(pointerSec)}`,
    );
    onTrimChange({
      ...clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge: drag.edge,
        pointerSec,
      }),
      coalesce: true,
    });
  };

  const endPointerDrag = (e) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragReadout(null);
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
    onTrimChange({
      ...clampTrimRange({
        trimStartSec,
        trimEndSec,
        totalDurationSec,
        edge,
        pointerSec,
      }),
      coalesce: true,
    });
  };

  const handleProps = (edge, value) => ({
    role: "slider",
    tabIndex: onTrimChange ? 0 : -1,
    "aria-label": edge === "start" ? "Trim awal" : "Trim akhir",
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

  // UIUX P1: ikuti playhead saat zoom > fit; hanya scroll bila playhead
  // keluar dari area terlihat, supaya tidak melawan scroll manual user.
  useEffect(() => {
    if (!followPlayhead || timelineZoom <= 1 || !scrollRef.current) return;
    const el = scrollRef.current;
    const pct = hasEditedSegments ? editedPlayheadPct : playheadPct;
    const x = (pct / 100) * el.scrollWidth;
    if (x < el.scrollLeft + 24 || x > el.scrollLeft + el.clientWidth - 24) {
      el.scrollLeft = Math.max(0, x - el.clientWidth / 2);
    }
  }, [followPlayhead, timelineZoom, editedTimeSec, currentSec, hasEditedSegments, editedPlayheadPct, playheadPct]);

  if (!hasCandidate) {
    return (
      <div style={styles.container}>
        <div data-testid="timeline-empty" role="status" style={styles.emptyLane}>
          {emptyText ||
            "Belum ada kandidat dipilih. Timeline muncul setelah analisis menghasilkan kandidat dan satu kandidat dipilih."}
        </div>
      </div>
    );
  }

  return (
    <div style={styles.container}>
      <div style={styles.headerRow}>
        <div style={styles.timecodeGroup}>
          <span style={styles.label}>{hasEditedSegments ? "Hasil edit:" : "Awal:"}</span>
          <span style={styles.playheadTimecode} data-testid="edited-time-readout">
            {hasEditedSegments ? `${fmtTime(editedTimeSec || 0)} / ${fmtTime(displayDuration)}` : fmtTime(trimStartSec)}
          </span>
          <span style={styles.label}>Sumber:</span>
          <span style={styles.timecode}>
            {fmtTime(trimStartSec)} - {fmtTime(trimEndSec)}
          </span>
          {!hasEditedSegments && (
            <>
              <span style={styles.label}>Posisi putar:</span>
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

        {dragReadout && (
          <span data-testid="timeline-drag-readout" role="status" style={styles.dragReadout}>
            {dragReadout}
          </span>
        )}

        <div style={styles.buttonGroup}>
          <button
            style={styles.actionBtn}
            onClick={handleSetInToPlayhead}
            title="Tandai awal trim di posisi putar (I)"
            aria-label="Tandai awal trim di posisi putar"
          >
            <ArrowLeftToLine size={16} aria-hidden="true" />
            Awal
          </button>
          <button
            style={styles.actionBtn}
            onClick={handleSetOutToPlayhead}
            title="Tandai akhir trim di posisi putar (O)"
            aria-label="Tandai akhir trim di posisi putar"
          >
            <ArrowRightToLine size={16} aria-hidden="true" />
            Akhir
          </button>
          <button
            style={styles.actionBtn}
            onClick={handleReset}
            title="Reset trim ke interval deteksi AI awal"
            aria-label="Reset trim ke batas AI"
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
              title="Potong di posisi putar (C atau S). Klik segmen untuk seek dulu, lalu potong."
              aria-label="Cut at playhead"
            >
              <Scissors size={14} aria-hidden="true" /> Potong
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
                if (selectedSegIndex !== null) setPendingDeleteSeg(selectedSegIndex);
              }}
              title="Hapus segmen terpilih dan tutup celahnya (Del)"
            >
              Hapus segmen
            </button>
          )}
          <button
            type="button"
            data-testid="timeline-zoom-out"
            style={styles.actionBtn}
            onClick={() => setTimelineZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
            title="Perkecil timeline" aria-label="Perkecil timeline"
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
            title="Perbesar timeline" aria-label="Perbesar timeline"
          >
            +
          </button>
          <Button
            type="button"
            variant={timelineZoom === 1 ? "sky" : "secondary"}
            size="sm"
            data-testid="timeline-fit-btn"
            style={styles.actionBtn}
            onClick={() => setTimelineZoom(1)}
            title="Pas-kan seluruh klip ke lebar timeline"
            aria-pressed={timelineZoom === 1}
          >
            Pas
          </Button>
          <label style={styles.followLabel} title="Timeline mengikuti posisi putar saat zoom">
            <Switch
              data-testid="timeline-follow-btn"
              checked={followPlayhead}
              onCheckedChange={setFollowPlayhead}
              aria-label="Ikuti posisi putar"
            />
            Ikuti posisi
          </label>
        </div>
      </div>

      <div ref={scrollRef} data-testid="timeline-scroll" style={{ overflowX: 'auto', width: '100%' }}>
        <div style={{ width: `${timelineZoom * 100}%`, minWidth: '100%' }}>
      {hasEditedSegments && (
        <div style={styles.laneRow}>
          <span style={styles.laneLabel} data-testid="timeline-lane-label">Video</span>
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
            setDragReadout(`Tepi segmen ${drag.edge === "start" ? "awal" : "akhir"}: ${fmtTime(drag.origSourceSec + dt)} (sumber)`);
            onTrimSegmentEdge(drag.renderIndex, drag.edge, drag.origSourceSec + dt, !drag.recorded);
            drag.recorded = true;
          }}
          onPointerUp={() => { segDragRef.current = segDragRef.current?.moved ? { moved: true } : null; setDragReadout(null); }}
          onPointerCancel={() => { segDragRef.current = null; setDragReadout(null); }}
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
            flex: 1,
            minWidth: 0,
            cursor: onSeekEdited ? "pointer" : "default",
          }}
          title="Timeline hasil edit (klik untuk seek atau pilih segmen)"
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
              <ContextMenu key={seg.id}>
                <ContextMenuTrigger asChild>
              <div
                data-testid={testId}
                onContextMenu={() => {
                  if (!seg.is_hook && typeof seg.render_index === "number") {
                    setSelectedSegIndex(seg.render_index);
                  }
                }}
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
                      title={`Seret untuk trim tepi ${edge === "start" ? "awal" : "akhir"} segmen`}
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
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuLabel>
                    Segmen {seg.kind} ({segDur.toFixed(1)} dtk)
                  </ContextMenuLabel>
                  <ContextMenuItem
                    disabled={!onSeekEdited}
                    onSelect={() => onSeekEdited && onSeekEdited(seg.edited_start_sec)}
                  >
                    Lompat ke awal segmen
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={seg.is_hook || !onSplitSegment}
                    onSelect={() => onSplitSegment && onSplitSegment(editedTimeSec || 0)}
                  >
                    Potong di posisi putar (C)
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={seg.is_hook || typeof seg.render_index !== "number" || !onDeleteSegment}
                    onSelect={() => setPendingDeleteSeg(seg.render_index)}
                  >
                    Hapus segmen...
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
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
        </div>
      )}

      {hasEditedSegments && Array.isArray(editedTimeline?.editedSubtitleCards) && (
        <div style={styles.laneRow}>
          <span style={styles.laneLabel} data-testid="timeline-lane-label">Subtitle</span>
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
              setDragReadout(`Geser subtitle: ${dt >= 0 ? "+" : ""}${dt.toFixed(2)} dtk`);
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
            setDragReadout(`Subtitle: ${fmtTime(nextStart)} - ${fmtTime(nextEnd)} (hasil edit)`);
            const deltaStart = nextStart - drag.origStart;
            const deltaEnd = nextEnd - drag.origEnd;
            onRetimeSubtitleCard(
              drag.cardId,
              Number((drag.absStart + deltaStart).toFixed(3)),
              Number((drag.absEnd + deltaEnd).toFixed(3)),
            );
          }}
          onPointerUp={() => { subDragRef.current = subDragRef.current?.moved ? { moved: true } : null; setDragReadout(null); }}
          onPointerCancel={() => { subDragRef.current = null; setDragReadout(null); }}
          style={{
            position: "relative",
            height: 20,
            borderRadius: 4,
            background: "rgba(255,255,255,0.02)",
            border: `1px solid ${colors.border}`,
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
          }}
          title="Track subtitle (klik blok untuk seek, seret blok untuk geser waktu, seret tepi untuk ubah timing)"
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
              <ContextMenu key={card.id || idx}>
                <ContextMenuTrigger asChild>
              <div
                data-testid="timeline-subtitle-block"
                onContextMenu={() => setSelectedSubId(card.id)}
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
                  background: isSel ? "rgba(250, 204, 21, 0.55)" : "rgba(250, 204, 21, 0.22)",
                  border: isSel ? "2px solid #facc15" : "1px solid #f59e0b",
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
                  data-testid="timeline-subtitle-handle" title="Seret untuk ubah timing subtitle" style={{ width: 8, height: "100%", cursor: "ew-resize", flexShrink: 0, background: "#f59e0b", borderRadius: 2, touchAction: "none" }}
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
                  data-testid="timeline-subtitle-handle" title="Seret untuk ubah timing subtitle" style={{ width: 8, height: "100%", cursor: "ew-resize", flexShrink: 0, background: "#f59e0b", borderRadius: 2, touchAction: "none" }}
                />
              </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuLabel>Subtitle {fmtTime(card.start_sec)} - {fmtTime(card.end_sec)}</ContextMenuLabel>
                  <ContextMenuItem
                    disabled={!onSeekEdited}
                    onSelect={() => onSeekEdited && onSeekEdited(card.start_sec)}
                  >
                    Lompat ke subtitle ini
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={!onDeleteSubtitleCard}
                    onSelect={() => onDeleteSubtitleCard && onDeleteSubtitleCard(card.id)}
                  >
                    Hapus kartu subtitle
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
        </div>
      )}

      {hasEditedSegments && Array.isArray(editMarkers) && editMarkers.length > 0 && (
        <div style={styles.laneRow}>
          <span style={styles.laneLabel} data-testid="timeline-lane-label">Penanda</span>
        <div
          data-testid="timeline-marker-track"
          style={{ position: "relative", height: 16, flex: 1, minWidth: 0 }}
          title="Penanda SFX / variasi edit (klik untuk aktif/nonaktif)"
        >
          {editMarkers.map((marker) => (
            <button
              key={marker.marker_id}
              type="button"
              data-testid="timeline-edit-marker"
              data-marker-id={marker.marker_id}
              data-enabled={marker.enabled ? "true" : "false"}
              aria-pressed={Boolean(marker.enabled)}
              aria-label={`${marker.kind}${marker.sfx_kind ? ` ${marker.sfx_kind}` : ""} marker at ${marker.at_sec.toFixed(2)}s, ${marker.enabled ? "aktif" : "nonaktif"}`}
              title={`${marker.kind}${marker.sfx_kind ? ` ${marker.sfx_kind}` : ""} @ ${marker.at_sec.toFixed(2)}s (${marker.enabled ? "aktif, klik untuk nonaktifkan" : "nonaktif, klik untuk aktifkan"})`}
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
        </div>
      )}

      {/* Interactive Timeline Track */}
      <div style={styles.laneRow}>
        <span style={styles.laneLabel} data-testid="timeline-lane-label">Trim</span>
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
        aria-label="Scrubber video dan timeline trim"
      >
        {/* Original AI Interval Marker (Subtle blue-gray background) */}
        <div
          style={{
            ...styles.originalAiZone,
            left: `${origStartPct}%`,
            width: `${Math.max(0, origEndPct - origStartPct)}%`,
          }}
          title={`Interval bukti AI awal: ${fmtTime(originalStartSec)} - ${fmtTime(originalEndSec)}`}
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

        {/* UIUX P1: strip audio jujur, tanpa bar buatan. testid lama
            dipertahankan untuk kompatibilitas harness. */}
        <div
          style={styles.audioEmptyStrip}
          aria-hidden="true"
          title="Data peak audio belum tersedia"
        >
          <span data-testid="waveform-illustrative-label" style={styles.audioEmptyLabel}>
            Audio: data peak belum tersedia
          </span>
        </div>

        {/* Trim In Handle */}
        <div
          {...handleProps("start", trimStartSec)}
          style={{
            ...styles.handle,
            ...styles.handleIn,
            left: `${trimStartPct}%`,
          }}
          title={`Trim awal: ${fmtTime(trimStartSec)}`}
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
          title={`Trim akhir: ${fmtTime(trimEndSec)}`}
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

      {/* UIUX P1: lane BGM dengan chip nama file. Volume belum bisa
          diatur manual: render memakai ducking otomatis dan tidak ada
          parameter volume di IPC render, jadi slider dinonaktifkan
          secara jujur, bukan kontrol palsu. */}
      <div style={styles.laneRow}>
        <span style={styles.laneLabel} data-testid="timeline-lane-label">Musik</span>
        <div data-testid="timeline-bgm-lane" style={styles.bgmLane}>
          <span data-testid="bgm-filename-chip" style={styles.bgmChip} title={bgmFilename || undefined}>
            {bgmFilename
              ? `BGM: ${bgmFilename}${bgmDurationSec ? ` (${Number(bgmDurationSec).toFixed(1)} dtk)` : ""}`
              : "BGM belum dipilih, render tanpa BGM"}
          </span>
          <label style={styles.bgmVolumeLabel}>
            Volume
            <Slider
              min={-24}
              max={0}
              step={1}
              value={[-12]}
              disabled
              aria-label="Volume BGM, ducking otomatis saat render, belum bisa diatur manual"
              title="Ducking otomatis saat render, belum bisa diatur manual"
              className="w-[90px]"
            />
          </label>
          <span style={styles.bgmNote}>Ducking otomatis saat render</span>
        </div>
      </div>
        </div>
      </div>

      <AlertDialog
        open={pendingDeleteSeg !== null}
        onOpenChange={(open) => { if (!open) setPendingDeleteSeg(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Hapus segmen ini?</AlertDialogTitle>
            <AlertDialogDescription>
              Segmen terpilih akan dihapus dan celahnya ditutup (ripple delete).
              Kamu masih bisa Urungkan (Ctrl+Z) setelahnya.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Batal</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingDeleteSeg !== null && onDeleteSegment) {
                  onDeleteSegment(pendingDeleteSeg);
                  setSelectedSegIndex(null);
                }
                setPendingDeleteSeg(null);
              }}
            >
              Hapus segmen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <div style={styles.footerRow}>
        <span style={styles.muted}>{fmtTime(viewStart)}</span>
        <span style={styles.muted}>Jendela konteks di sekitar kandidat</span>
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
  laneRow: {
    display: "flex",
    alignItems: "center",
    gap: 0,
    marginBottom: 4,
    minWidth: 0,
  },
  laneLabel: {
    width: 64,
    flexShrink: 0,
    textAlign: "right",
    paddingRight: 8,
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: colors.textMuted,
    fontFamily: "sans-serif",
  },
  dragReadout: {
    fontSize: 11,
    fontFamily: "monospace",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 700,
    color: "#111827",
    background: "#facc15",
    borderRadius: 4,
    padding: "2px 8px",
    whiteSpace: "nowrap",
  },
  actionBtnActive: {
    background: colors.accentHover,
    color: colors.accentInk,
    borderColor: colors.accent,
  },
  emptyLane: {
    padding: "14px 16px",
    border: `1px dashed ${colors.borderStrong}`,
    borderRadius: 8,
    color: colors.textMuted,
    fontSize: 12,
    textAlign: "center",
  },
  audioEmptyStrip: {
    position: "absolute",
    left: 6,
    bottom: 4,
    pointerEvents: "none",
    zIndex: 2,
  },
  audioEmptyLabel: {
    fontSize: 9,
    fontFamily: "monospace",
    color: colors.textSubtle,
    background: colors.background,
    border: `1px solid ${colors.border}`,
    borderRadius: 3,
    padding: "1px 5px",
  },
  bgmLane: {
    flex: 1,
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: 10,
    flexWrap: "wrap",
    border: `1px solid ${colors.border}`,
    borderRadius: 6,
    background: "rgba(255,255,255,0.02)",
    padding: "3px 8px",
    minHeight: 24,
    boxSizing: "border-box",
  },
  bgmChip: {
    fontSize: 11,
    fontWeight: 600,
    color: colors.text,
    maxWidth: 320,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  followLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontSize: 11,
    fontWeight: 600,
    color: colors.text,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  bgmVolumeLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontSize: 11,
    color: colors.textMuted,
  },
  bgmNote: {
    fontSize: 10,
    color: colors.textSubtle,
  },
  timelineTrack: {
    flex: 1,
    minWidth: 0,
    position: "relative",
    height: 40,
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
    // other lane content at the left edge of the A1 clip, which made
    // it unreadable. A solid chip keeps the text legible.
    background: colors.background,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 4,
    padding: "2px 6px",
  },
};
