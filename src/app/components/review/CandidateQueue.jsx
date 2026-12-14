import React, { useState, useMemo, useEffect } from 'react';
import {
  CheckCircle2,
  XCircle,
  Clock,
  Sparkles,
  ShieldAlert,
  Car,
  Swords,
  Users,
  Flame,
  PanelLeftClose,
} from 'lucide-react';
import { colors } from '../../theme';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { ScrollArea } from '../ui/scroll-area';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../ui/tooltip';

// Placeholder/null candidate fields may arrive from the pipeline area.
// Absent values render as an explicit unknown marker, never as an
// invented number (no fake 00:00, 0.0s, 0% or CONCORDANT).
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function fmtTime(sec) {
  const value = finiteOrNull(sec);
  if (value === null) return '--:--';
  const m = Math.floor(value / 60);
  const s = Math.floor(value % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function getScenarioIcon(scenario) {
  switch (scenario) {
    case 'VEHICLE_PURSUIT':
      return Car;
    case 'COMBAT':
    case 'COMBAT_ACTION':
    case 'COLLISION':
      return Swords;
    case 'POLICE_ENCOUNTER':
      return ShieldAlert;
    case 'GROUP_INTERACTION':
      return Users;
    case 'CONFRONTATION':
      return Flame;
    default:
      return Sparkles;
  }
}

export default function CandidateQueue({
  candidates = [],
  selectedCandidateId = null,
  analysisStatus = null,
  onSelectCandidate,
  onUpdateStatus,
  onCollapse = null,
  // Reports the ids currently visible after filter/sort, in display
  // order, so keyboard review shortcuts move through what the user
  // actually sees, not the unfiltered list.
  onVisibleCandidatesChange,
  // UIUX P1: CTA analisis kontekstual di empty state.
  onAnalyzeColab = null,
  onAnalyzeLocal = null,
  hasVod = false,
  isLoading = false,
}) {
  const [scenarioFilter, setScenarioFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sortBy, setSortBy] = useState('TIME_ASC');

  const safeCandidates = useMemo(
    () =>
      (Array.isArray(candidates) ? candidates : []).filter(
        (c) => c && typeof c === 'object',
      ),
    [candidates],
  );

  // Calculate statistics
  const approvedCount = safeCandidates.filter((c) => c.status === 'APPROVED').length;
  const pendingCount = safeCandidates.filter((c) => c.status === 'PENDING').length;
  const rejectedCount = safeCandidates.filter((c) => c.status === 'REJECTED').length;

  const filteredCandidates = useMemo(() => {
    // Null/absent sort keys sort last instead of producing NaN
    // comparisons, which made the order arbitrary.
    const startOf = (c) => finiteOrNull(c.trim_start_sec) ?? Number.POSITIVE_INFINITY;
    const durationOf = (c) => {
      const start = finiteOrNull(c.trim_start_sec);
      const end = finiteOrNull(c.trim_end_sec);
      return start === null || end === null
        ? Number.NEGATIVE_INFINITY
        : end - start;
    };
    // Ranking score is the decision signal (Qwen max score / 10 for
    // Colab candidates); calibrated confidence is null there and must
    // not sort every card as equal-unknown.
    const confidenceOf = (c) =>
      finiteOrNull(c.ranking_score) ??
      finiteOrNull(c.confidence) ??
      Number.NEGATIVE_INFINITY;
    return safeCandidates
      .filter((c) => {
        if (scenarioFilter !== 'ALL' && c.scenario !== scenarioFilter) return false;
        if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === 'TIME_ASC') return startOf(a) - startOf(b);
        if (sortBy === 'TIME_DESC') return startOf(b) - startOf(a);
        if (sortBy === 'CONF_DESC') return confidenceOf(b) - confidenceOf(a);
        if (sortBy === 'DUR_DESC') return durationOf(b) - durationOf(a);
        return 0;
      });
  }, [safeCandidates, scenarioFilter, statusFilter, sortBy]);

  useEffect(() => {
    if (onVisibleCandidatesChange) {
      onVisibleCandidatesChange(filteredCandidates.map((c) => c.id));
    }
  }, [filteredCandidates, onVisibleCandidatesChange]);

  return (
    <div style={styles.container}>
      {/* Header with summary count */}
      <div style={styles.header}>
        <div style={styles.titleRow}>
          <h2 style={styles.title} aria-label="Candidate Moments">Momen Kandidat</h2>
          <div style={styles.titleRight}>
            <span
              style={styles.statsBadge}
              title={`${approvedCount} disetujui dari ${safeCandidates.length} kandidat`}
              aria-label={`${approvedCount} disetujui dari ${safeCandidates.length} kandidat`}
            >
              {approvedCount}/{safeCandidates.length}
            </span>
            {onCollapse && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    style={styles.collapseBtn}
                    onClick={onCollapse}
                    title="Sembunyikan panel kandidat"
                    aria-label="Sembunyikan panel kandidat"
                  >
                    <PanelLeftClose size={16} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Sembunyikan panel kandidat</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {/* Status Filter Tabs */}
        <Tabs value={statusFilter} onValueChange={setStatusFilter}>
          <TabsList className="flex w-full min-w-0 p-0.5" aria-label="Filter kandidat berdasarkan status">
            <TabsTrigger value="ALL" className="min-w-0 flex-1 overflow-hidden text-ellipsis px-0.5 py-1 text-[10px]" aria-label="Filter status SEMUA">
              SEMUA
            </TabsTrigger>
            <TabsTrigger value="PENDING" className="min-w-0 flex-1 overflow-hidden text-ellipsis px-0.5 py-1 text-[10px]" aria-label="Filter status MENUNGGU">
              MENUNGGU {pendingCount}
            </TabsTrigger>
            <TabsTrigger value="APPROVED" className="min-w-0 flex-1 overflow-hidden text-ellipsis px-0.5 py-1 text-[10px]" aria-label="Filter status DISETUJUI">
              DISETUJUI {approvedCount}
            </TabsTrigger>
            <TabsTrigger value="REJECTED" className="min-w-0 flex-1 overflow-hidden text-ellipsis px-0.5 py-1 text-[10px]" aria-label="Filter status DITOLAK">
              DITOLAK {rejectedCount}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {/* Scenario Filter and Sort Row */}
        <div style={styles.subFilterRow}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <Select value={scenarioFilter} onValueChange={setScenarioFilter}>
              <SelectTrigger className="h-6 min-w-0 px-2 text-[11px] [&>span]:min-w-0" aria-label="Filter jenis skenario">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">Semua Skenario</SelectItem>
                <SelectItem value="VEHICLE_PURSUIT">Kejar Kendaraan</SelectItem>
                <SelectItem value="COMBAT_ACTION">Aksi Tempur</SelectItem>
                <SelectItem value="POLICE_ENCOUNTER">Ketemu Polisi</SelectItem>
                <SelectItem value="CONFRONTATION">Konfrontasi</SelectItem>
                <SelectItem value="GROUP_INTERACTION">Interaksi Grup</SelectItem>
                <SelectItem value="CHARACTER_INTERACTION">Interaksi Karakter</SelectItem>
                <SelectItem value="COMEDIC_MOMENT">Momen Lucu</SelectItem>
                <SelectItem value="OTHER">Lainnya</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <Select value={sortBy} onValueChange={setSortBy}>
              <SelectTrigger className="h-6 min-w-0 px-2 text-[11px] [&>span]:min-w-0" aria-label="Urutkan kandidat">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="TIME_ASC">Waktu (Naik)</SelectItem>
                <SelectItem value="TIME_DESC">Waktu (Turun)</SelectItem>
                <SelectItem value="CONF_DESC">Skor ranking (Tinggi ke Rendah)</SelectItem>
                <SelectItem value="DUR_DESC">Durasi (Terpanjang Dulu)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Candidate Cards List */}
      <div
        style={{ ...styles.listContainer, overflow: 'hidden', padding: 0 }}
        role="feed"
        aria-label="Momen kandidat highlight"
      >
        <ScrollArea className="h-full w-full min-w-0">
          <div style={styles.listInner}>
        {filteredCandidates.length === 0 ? (
          <div style={styles.empty} data-testid="candidate-empty-state">
            <p style={styles.emptyText}>
              {isLoading
                ? "Memuat kandidat..."
                : safeCandidates.length > 0
                ? "Tidak ada kandidat yang cocok dengan filter ini."
                : !hasVod
                  ? "Belum ada VOD dipilih. Pilih VOD di header untuk mulai review."
                  : analysisStatus === "FAILED"
                    ? "Analisis gagal, jadi belum ada kandidat. Cek pesan error di atas lalu coba lagi."
                    : analysisStatus === "UNKNOWN"
                      ? "Job analisis ini tidak bisa dibaca, jadi belum ada kandidat."
                      : analysisStatus === "RUNNING"
                        ? "Analisis sedang berjalan. Kandidat muncul setelah selesai."
                        : analysisStatus === "COMPLETED_EMPTY"
                          ? "Analisis selesai tapi tidak menemukan momen kandidat di VOD ini."
                          : "Belum ada kandidat. Jalankan analisis untuk mencari momen highlight."}
            </p>
            {isLoading ? null : safeCandidates.length > 0 ? (
              <button
                type="button"
                style={styles.emptyCtaBtn}
                onClick={() => { setStatusFilter('ALL'); setScenarioFilter('ALL'); }}
              >
                Reset filter
              </button>
            ) : hasVod && analysisStatus !== "RUNNING" && (onAnalyzeColab || onAnalyzeLocal) ? (
              <div style={styles.emptyCtaRow}>
                {onAnalyzeColab && (
                  <button type="button" style={styles.emptyCtaBtn} data-testid="empty-analyze-colab" onClick={onAnalyzeColab}>
                    Analisis di Colab
                  </button>
                )}
                {onAnalyzeLocal && (
                  <button type="button" style={styles.emptyCtaBtn} data-testid="empty-analyze-local" onClick={onAnalyzeLocal}>
                    Analisis Lokal
                  </button>
                )}
              </div>
            ) : null}
          </div>
        ) : (
          filteredCandidates.map((cand, candIndex) => {
            const isSelected = cand.id != null && cand.id === selectedCandidateId;
            const scenarioLabel = textOrNull(cand.scenario) || 'UNKNOWN';
            const Icon = getScenarioIcon(scenarioLabel);
            const trimStart = finiteOrNull(cand.trim_start_sec);
            const trimEnd = finiteOrNull(cand.trim_end_sec);
            const duration =
              trimStart === null || trimEnd === null
                ? null
                : Math.max(0, trimEnd - trimStart);
            const confidence = finiteOrNull(cand.confidence);
            const rankingScore = finiteOrNull(cand.ranking_score);
            const attentionLine = textOrNull(cand.attention_line);
            const contextSummary = textOrNull(cand.context_summary);
            const secondarySignals = Array.isArray(cand.secondary_signals) ? cand.secondary_signals : [];
            const concordanceLabel = textOrNull(cand.concordance);
            const speechText = Array.isArray(cand.speech_segments)
              ? cand.speech_segments
                  .map((segment) => textOrNull(segment && segment.text))
                  .find(Boolean) || null
              : null;
            const isApproved = cand.status === 'APPROVED';
            const isRejected = cand.status === 'REJECTED';

            return (
              <Card
                key={cand.id ?? `candidate-${candIndex}`}
                style={{
                  ...styles.card,
                  ...(isSelected ? styles.selectedCard : {}),
                  ...(isApproved ? styles.approvedCard : {}),
                  ...(isRejected ? styles.rejectedCard : {}),
                }}
                onClick={() => onSelectCandidate && onSelectCandidate(cand)}
                role="article"
                aria-label={`Momen ${scenarioLabel} di ${fmtTime(trimStart)}`}
                tabIndex={0}
                // Enter selects the card. Space is deliberately NOT handled
                // here: the MasterPlayer window listener toggles
                // play/pause on Space, and handling it here too
                // re-selected the card (and seeked) on the same press.
                // Letting it bubble gives exactly one action per press.
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onSelectCandidate && onSelectCandidate(cand);
                  }
                }}
              >
                {/* Card Top Row: Scenario and Confidence */}
                <div style={styles.cardTop}>
                  <div style={styles.scenarioGroup}>
                    <Icon size={16} aria-hidden="true" style={styles.scenarioIcon} />
                    <span style={styles.scenarioName} title={scenarioLabel}>
                      {scenarioLabel}
                    </span>
                  </div>

                  <span
                    style={styles.confidenceScore}
                    title={
                      rankingScore !== null
                        ? `Skor ranking ${(Math.min(1, Math.max(0, rankingScore)) * 10).toFixed(1)}/10` +
                          (confidence === null
                            ? ' (tanpa confidence terkalibrasi)'
                            : '')
                        : confidence === null
                          ? 'No ranking or confidence score'
                          : 'Confidence'
                    }
                  >
                    {rankingScore !== null
                      ? `Skor ${(Math.min(1, Math.max(0, rankingScore)) * 10).toFixed(1)}/10`
                      : confidence === null
                        ? 'N/A'
                        : `${Math.round(Math.min(1, Math.max(0, confidence)) * 100)}%`}
                  </span>
                </div>

                {/* Card Middle: Time bounds and duration */}
                <div style={styles.cardMid}>
                  <div style={styles.timeSpan}>
                    <Clock size={16} aria-hidden="true" style={styles.timeIcon} />
                    <span style={styles.timeText}>
                      {fmtTime(trimStart)} - {fmtTime(trimEnd)}
                    </span>
                  </div>

                  <span style={styles.durationBadge}>
                    {duration === null ? '--' : `${duration.toFixed(1)}s`}
                  </span>
                </div>

                {/* Show grounded context summary OR raw speech snippet, never both repeating */}
                {!contextSummary && speechText && (
                  <p style={styles.speechSnippet} title={speechText}>
                    &ldquo;{speechText}&rdquo;
                  </p>
                )}

                {contextSummary && (
                  <p
                    data-testid="candidate-context-summary"
                    style={styles.speechSnippet}
                    title={contextSummary}
                  >
                    KONTEKS: {contextSummary.replace(/^Konteks:\s*/i, '')}
                  </p>
                )}

                {attentionLine && (
                  <p
                    style={styles.speechSnippet}
                    title={`Kalimat pembuka terkuat: ${attentionLine}`}
                  >
                    Pembuka: &ldquo;{attentionLine}&rdquo;
                  </p>
                )}

                {/* Card Bottom: Concordance & Decision Buttons */}
                <div style={styles.cardBottom}>
                  <span
                    style={styles.concordanceBadge}
                    title={concordanceLabel || 'Tidak ada bukti concordance'}
                  >
                    {concordanceLabel || '--'}
                    {secondarySignals.length > 0 ? ` · ${secondarySignals.join(', ')}` : ''}
                  </span>

                  <div style={styles.actionsGroup}>
                    <Button
                      variant={isApproved ? 'default' : 'secondary'}
                      size="sm"
                      className="h-6"
                      style={{
                        ...styles.actionBtn,
                        ...(isApproved ? styles.approvedBtnActive : styles.approveBtn),
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateStatus && onUpdateStatus(cand.id, isApproved ? 'PENDING' : 'APPROVED');
                        // UIUX P1: blur supaya Spasi berikutnya memutar
                        // video, bukan menekan tombol Setujui lagi.
                        e.currentTarget.blur();
                      }}
                      title={isApproved ? 'Kembalikan ke Menunggu (A)' : 'Setujui untuk render (A)'}
                      aria-label={`Setujui momen ${scenarioLabel}`}
                    >
                      <CheckCircle2 size={16} aria-hidden="true" className="shrink-0" />
                      <span>{isApproved ? 'Disetujui' : 'Setujui'}</span>
                    </Button>

                    <Button
                      variant={isRejected ? 'default' : 'secondary'}
                      size="sm"
                      className="h-6"
                      style={{
                        ...styles.actionBtn,
                        ...(isRejected ? styles.rejectedBtnActive : styles.rejectBtn),
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateStatus && onUpdateStatus(cand.id, isRejected ? 'PENDING' : 'REJECTED');
                        e.currentTarget.blur();
                      }}
                      title={isRejected ? 'Kembalikan ke Menunggu (R)' : 'Tolak momen ini (R)'}
                      aria-label={`Tolak momen ${scenarioLabel}`}
                    >
                      <XCircle size={16} aria-hidden="true" className="shrink-0" />
                      <span>{isRejected ? 'Ditolak' : 'Tolak'}</span>
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })
        )}
          </div>
        </ScrollArea>
      </div>

      {/* Keyboard review shortcuts (see HighlightReviewWorkspace).
          Two lines at the ~285px column width: the full text is kept (the
          interaction harness asserts on "pilih kandidat"), so this
          footer is 2 lines tall and the card/dock compaction below
          budgets for it. */}
      <div style={styles.shortcutHint} aria-label="Shortcut keyboard review kandidat">
        <span>&#8593; &#8595; pilih kandidat &middot; A setujui &middot; R tolak &middot; Spasi putar/jeda</span>
      </div>
    </div>
  );
}

const styles = {
  container: {
    display: 'flex',
    flexDirection: 'column',
    background: colors.surface,
    borderRight: `1px solid ${colors.borderStrong}`,
    height: '100%',
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    overflow: 'hidden',
  },
  header: {
    padding: '8px 10px',
    minWidth: 0,
    borderBottom: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    gap: 5,
    background: colors.surface,
  },
  titleRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  titleRight: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
    minWidth: 0,
  },
  collapseBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.textMuted,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    flexShrink: 0,
  },
  title: {
    fontSize: 14,
    fontWeight: 700,
    color: colors.text,
    margin: 0,
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  statsBadge: {
    fontSize: 10,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
    background: colors.accentSurface,
    padding: '2px 5px',
    borderRadius: 4,
    border: `1px solid ${colors.accentHover}`,
    whiteSpace: 'nowrap',
  },
  tabsRow: {
    display: 'flex',
    borderRadius: 4,
    overflow: 'hidden',
    border: `1px solid ${colors.border}`,
  },
  tabBtn: {
    flex: 1,
    background: colors.surfaceRaised,
    border: 'none',
    borderRight: `1px solid ${colors.border}`,
    color: colors.textMuted,
    padding: '4px 6px',
    fontSize: 10,
    fontWeight: 600,
    cursor: 'pointer',
    textAlign: 'center',
  },
  activeTabBtn: {
    background: colors.accentHover,
    color: colors.accentInk,
  },
  subFilterRow: {
    display: 'flex',
    gap: 6,
    minWidth: 0,
  },
  selectInput: {
    flex: 1,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: 4,
    color: colors.text,
    fontSize: 11,
    padding: '4px 6px',
    outline: 'none',
  },
  listContainer: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    padding: '8px 10px',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    // Inline-size container so listInner can pin its width in cqw
    // units (see listInner). Height stays flex-driven.
    containerType: 'inline-size',
  },
  // Radix ScrollArea wraps this in a display:table div. Percentage
  // widths inside a table size to max-content, so a nowrap speech
  // snippet widened the whole list past the panel edge and the
  // card's right side was cut off (measured 460px card in a 296px
  // panel). Pinning the width to 100cqw of the list container gives
  // the table a definite width; every card row also carries
  // minWidth 0 / ellipsis so text truncates inside the card. Right
  // padding clears the 14px always-visible Radix scrollbar.
  listInner: {
    padding: '6px 18px 6px 8px',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100cqw',
    maxWidth: '100cqw',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  empty: {
    padding: 24,
    textAlign: 'center',
  },
  emptyCtaRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    marginTop: 10,
  },
  emptyCtaBtn: {
    padding: '7px 10px',
    borderRadius: 6,
    border: `1px solid ${colors.borderStrong}`,
    background: colors.surfaceRaised,
    color: colors.text,
    fontSize: 12,
    fontWeight: 700,
    cursor: 'pointer',
  },
  emptyText: {
    color: colors.textSubtle,
    fontSize: 12,
    overflowWrap: 'break-word',
  },
  shortcutHint: {
    padding: '5px 10px',
    borderTop: `1px solid ${colors.border}`,
    background: colors.surface,
    color: colors.textSubtle,
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.02em',
    lineHeight: 1.4,
    textAlign: 'center',
    flexShrink: 0,
    minWidth: 0,
    overflowWrap: 'break-word',
  },
  // All border longhands are fully atomic (per-side width/style/color):
  // React treats borderWidth/borderStyle/borderColor as shorthands for
  // their side-specific longhands, so mixing them with borderLeft*
  // fired the "don't mix shorthand and non-shorthand" warning and made
  // React drop borderLeftWidth/borderColor on rerenders (the approved /
  // rejected left border lost its color whenever the card was not
  // selected). Atomic longhands keep every state deterministic.
  card: {
    background: colors.surfaceRaised,
    borderTopWidth: 1,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderLeftWidth: 1,
    borderTopStyle: 'solid',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderTopColor: colors.border,
    borderRightColor: colors.border,
    borderBottomColor: colors.border,
    borderLeftColor: colors.border,
    borderRadius: 6,
    padding: '6px 10px',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    cursor: 'pointer',
    transition: 'border-color 0.15s, background 0.15s',
  },
  selectedCard: {
    borderTopColor: colors.accent,
    borderRightColor: colors.accent,
    borderBottomColor: colors.accent,
    borderLeftColor: colors.accent,
    background: colors.surfaceTint,
    boxShadow: '0 0 8px rgba(56, 189, 248, 0.25)',
  },
  approvedCard: {
    borderLeftWidth: 3,
    borderLeftStyle: 'solid',
    borderLeftColor: '#22c55e',
  },
  rejectedCard: {
    opacity: 0.6,
    borderLeftWidth: 3,
    borderLeftStyle: 'solid',
    borderLeftColor: '#ef4444',
  },
  cardTop: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  scenarioGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flex: '1 1 auto',
    minWidth: 0,
  },
  scenarioIcon: {
    color: colors.accent,
    flexShrink: 0,
  },
  scenarioName: {
    fontSize: 13,
    fontWeight: 600,
    color: colors.text,
    letterSpacing: '-0.01em',
    lineHeight: 1.3,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  confidenceScore: {
    fontSize: 11,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 700,
    color: colors.success,
    background: colors.successSurface,
    border: `1px solid ${colors.successSurface}`,
    padding: '1px 5px',
    borderRadius: 3,
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  cardMid: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  timeSpan: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    flex: '1 1 auto',
    minWidth: 0,
  },
  timeText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  timeIcon: {
    color: colors.textSubtle,
    flexShrink: 0,
  },
  durationBadge: {
    fontSize: 11,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.text,
    background: colors.border,
    padding: '1px 5px',
    borderRadius: 3,
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  speechSnippet: {
    fontSize: 12,
    fontStyle: 'italic',
    color: colors.textSecondary,
    lineHeight: 1.35,
    margin: '0',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    // Without minWidth 0 the nowrap snippet's min-content is the full
    // sentence, which forced the card wider than the panel.
    minWidth: 0,
    maxWidth: '100%',
  },
  cardBottom: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    // Wraps only at the narrowest column width: concordance keeps its
    // own line and the decision buttons move below instead of being
    // pushed past the card edge.
    flexWrap: 'wrap',
    gap: 4,
    minWidth: 0,
    marginTop: 0,
    paddingTop: 4,
    borderTop: `1px solid ${colors.border}`,
  },
  concordanceBadge: {
    fontSize: 10,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.textMuted,
    letterSpacing: '0.04em',
    lineHeight: 1.4,
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  actionsGroup: {
    display: 'flex',
    gap: 4,
    flexShrink: 0,
    marginLeft: 'auto',
  },
  actionBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 3,
    padding: '2px 5px',
    minWidth: 0,
    borderRadius: 3,
    fontSize: 10,
    fontWeight: 600,
    cursor: 'pointer',
    borderTopWidth: 1,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderLeftWidth: 1,
    borderTopStyle: 'solid',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderTopColor: 'transparent',
    borderRightColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: 'transparent',
  },
  approveBtn: {
    background: colors.surfaceRaised,
    color: colors.textMuted,
    borderTopColor: colors.border,
    borderRightColor: colors.border,
    borderBottomColor: colors.border,
    borderLeftColor: colors.border,
  },
  approvedBtnActive: {
    background: '#15803d',
    color: '#ffffff',
    borderTopColor: '#22c55e',
    borderRightColor: '#22c55e',
    borderBottomColor: '#22c55e',
    borderLeftColor: '#22c55e',
  },
  rejectBtn: {
    background: colors.surfaceRaised,
    color: colors.textMuted,
    borderTopColor: colors.border,
    borderRightColor: colors.border,
    borderBottomColor: colors.border,
    borderLeftColor: colors.border,
  },
  rejectedBtnActive: {
    background: '#b91c1c',
    color: '#ffffff',
    borderTopColor: '#ef4444',
    borderRightColor: '#ef4444',
    borderBottomColor: '#ef4444',
    borderLeftColor: '#ef4444',
  },
};
