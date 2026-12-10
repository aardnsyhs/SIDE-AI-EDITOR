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

function fmtTime(sec) {
  if (sec == null || isNaN(sec)) return '00:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getScenarioIcon(scenario) {
  switch (scenario) {
    case 'VEHICLE_PURSUIT':
      return Car;
    case 'COMBAT':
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
}) {
  const [scenarioFilter, setScenarioFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sortBy, setSortBy] = useState('TIME_ASC');

  // Calculate statistics
  const approvedCount = candidates.filter((c) => c.status === 'APPROVED').length;
  const pendingCount = candidates.filter((c) => c.status === 'PENDING').length;
  const rejectedCount = candidates.filter((c) => c.status === 'REJECTED').length;

  const filteredCandidates = useMemo(() => {
    return candidates
      .filter((c) => {
        if (scenarioFilter !== 'ALL' && c.scenario !== scenarioFilter) return false;
        if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === 'TIME_ASC') return a.trim_start_sec - b.trim_start_sec;
        if (sortBy === 'TIME_DESC') return b.trim_start_sec - a.trim_start_sec;
        if (sortBy === 'CONF_DESC') return (b.confidence || 0) - (a.confidence || 0);
        if (sortBy === 'DUR_DESC') {
          return (b.trim_end_sec - b.trim_start_sec) - (a.trim_end_sec - a.trim_start_sec);
        }
        return 0;
      });
  }, [candidates, scenarioFilter, statusFilter, sortBy]);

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
          <h2 style={styles.title}>Candidate Moments</h2>
          <div style={styles.titleRight}>
            <span style={styles.statsBadge}>
              {approvedCount} Approved / {candidates.length}
            </span>
            {onCollapse && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    style={styles.collapseBtn}
                    onClick={onCollapse}
                    title="Collapse panel kandidat"
                    aria-label="Collapse panel kandidat"
                  >
                    <PanelLeftClose size={16} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Collapse panel kandidat</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {/* Status Filter Tabs */}
        <Tabs value={statusFilter} onValueChange={setStatusFilter}>
          <TabsList className="w-full p-0.5" aria-label="Filter candidates by status">
            <TabsTrigger value="ALL" className="flex-1 px-1 py-1 text-[10px]" aria-label="Filter by status ALL">
              ALL
            </TabsTrigger>
            <TabsTrigger value="PENDING" className="flex-1 px-1 py-1 text-[10px]" aria-label="Filter by status PENDING">
              PENDING ({pendingCount})
            </TabsTrigger>
            <TabsTrigger value="APPROVED" className="flex-1 px-1 py-1 text-[10px]" aria-label="Filter by status APPROVED">
              APPROVED ({approvedCount})
            </TabsTrigger>
            <TabsTrigger value="REJECTED" className="flex-1 px-1 py-1 text-[10px]" aria-label="Filter by status REJECTED">
              REJECTED ({rejectedCount})
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {/* Scenario Filter and Sort Row */}
        <div style={styles.subFilterRow}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <Select value={scenarioFilter} onValueChange={setScenarioFilter}>
              <SelectTrigger className="h-6 text-[11px]" aria-label="Filter by scenario type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All Scenarios</SelectItem>
                <SelectItem value="VEHICLE_PURSUIT">Vehicle Pursuit</SelectItem>
                <SelectItem value="COMBAT">Combat</SelectItem>
                <SelectItem value="POLICE_ENCOUNTER">Police Encounter</SelectItem>
                <SelectItem value="CONFRONTATION">Confrontation</SelectItem>
                <SelectItem value="GROUP_INTERACTION">Group Interaction</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <Select value={sortBy} onValueChange={setSortBy}>
              <SelectTrigger className="h-6 text-[11px]" aria-label="Sort candidates by">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="TIME_ASC">Time (Ascending)</SelectItem>
                <SelectItem value="TIME_DESC">Time (Descending)</SelectItem>
                <SelectItem value="CONF_DESC">Confidence (High to Low)</SelectItem>
                <SelectItem value="DUR_DESC">Duration (Longest First)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Candidate Cards List */}
      <div
        style={{ ...styles.listContainer, overflow: 'hidden', padding: 0 }}
        role="feed"
        aria-label="Highlight candidate moments"
      >
        <ScrollArea className="h-full w-full">
          <div style={{ padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {filteredCandidates.length === 0 ? (
          <div style={styles.empty}>
            <p style={styles.emptyText}>
              {analysisStatus === "FAILED"
                ? "Analysis failed, so there are no candidates. Check the error above and retry."
                : analysisStatus === "UNKNOWN"
                  ? "This analysis job could not be read, so there are no candidates."
                  : "No candidates match the selected filters."}
            </p>
          </div>
        ) : (
          filteredCandidates.map((cand) => {
            const isSelected = cand.id === selectedCandidateId;
            const Icon = getScenarioIcon(cand.scenario);
            const duration = Math.max(0, cand.trim_end_sec - cand.trim_start_sec);
            const isApproved = cand.status === 'APPROVED';
            const isRejected = cand.status === 'REJECTED';

            return (
              <Card
                key={cand.id}
                style={{
                  ...styles.card,
                  ...(isSelected ? styles.selectedCard : {}),
                  ...(isApproved ? styles.approvedCard : {}),
                  ...(isRejected ? styles.rejectedCard : {}),
                }}
                onClick={() => onSelectCandidate && onSelectCandidate(cand)}
                role="article"
                aria-label={`${cand.scenario} moment at ${fmtTime(cand.trim_start_sec)}`}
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
                    <span style={styles.scenarioName}>{cand.scenario}</span>
                  </div>

                  <span style={styles.confidenceScore}>
                    {cand.confidence != null ? `${Math.round(cand.confidence * 100)}%` : 'N/A'}
                  </span>
                </div>

                {/* Card Middle: Time bounds and duration */}
                <div style={styles.cardMid}>
                  <div style={styles.timeSpan}>
                    <Clock size={16} aria-hidden="true" style={styles.timeIcon} />
                    <span>{fmtTime(cand.trim_start_sec)} - {fmtTime(cand.trim_end_sec)}</span>
                  </div>

                  <span style={styles.durationBadge}>
                    {duration.toFixed(1)}s
                  </span>
                </div>

                {/* Speech text preview snippet if available */}
                {cand.speech_segments && cand.speech_segments.length > 0 && (
                  <p style={styles.speechSnippet}>
                    &ldquo;{cand.speech_segments[0].text}&rdquo;
                  </p>
                )}

                {/* Card Bottom: Concordance & Decision Buttons */}
                <div style={styles.cardBottom}>
                  <span style={styles.concordanceBadge}>
                    {cand.concordance || 'CONCORDANT'}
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
                      }}
                      title={isApproved ? 'Mark as Pending (A)' : 'Approve for Rendering (A)'}
                      aria-label={`Approve ${cand.scenario} moment`}
                    >
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <span>{isApproved ? 'Approved' : 'Approve'}</span>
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
                      }}
                      title={isRejected ? 'Mark as Pending (R)' : 'Reject moment (R)'}
                      aria-label={`Reject ${cand.scenario} moment`}
                    >
                      <XCircle size={16} aria-hidden="true" />
                      <span>{isRejected ? 'Rejected' : 'Reject'}</span>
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
          Two lines at 296px column width: the full text is kept (the
          interaction harness asserts on "pilih kandidat"), so this
          footer is 2 lines tall and the card/dock compaction below
          budgets for it. */}
      <div style={styles.shortcutHint} aria-label="Keyboard shortcuts for candidate review">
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
    minWidth: 0,
    overflow: 'hidden',
  },
  header: {
    padding: '8px 12px',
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
    gap: 8,
  },
  titleRight: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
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
  },
  statsBadge: {
    fontSize: 11,
    fontFamily: 'monospace',
    color: colors.accent,
    background: colors.accentSurface,
    padding: '2px 6px',
    borderRadius: 4,
    border: `1px solid ${colors.accentHover}`,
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
  },
  empty: {
    padding: 24,
    textAlign: 'center',
  },
  emptyText: {
    color: colors.textSubtle,
    fontSize: 12,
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
    borderLeftColor: colors.success,
  },
  rejectedCard: {
    opacity: 0.6,
    borderLeftWidth: 3,
    borderLeftStyle: 'solid',
    borderLeftColor: colors.danger,
  },
  cardTop: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  scenarioGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
  },
  scenarioIcon: {
    color: colors.accent,
  },
  scenarioName: {
    fontSize: 13,
    fontWeight: 600,
    color: colors.text,
    letterSpacing: '-0.01em',
    lineHeight: 1.3,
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
  },
  cardMid: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  timeSpan: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
  },
  timeIcon: {
    color: colors.textSubtle,
  },
  durationBadge: {
    fontSize: 11,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.text,
    background: colors.border,
    padding: '1px 5px',
    borderRadius: 3,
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
  },
  cardBottom: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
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
  },
  actionsGroup: {
    display: 'flex',
    gap: 4,
  },
  actionBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 3,
    padding: '2px 6px',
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
    background: colors.successStrong,
    color: colors.accentInk,
    borderTopColor: colors.success,
    borderRightColor: colors.success,
    borderBottomColor: colors.success,
    borderLeftColor: colors.success,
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
    background: colors.dangerStrong,
    color: colors.white,
    borderTopColor: colors.danger,
    borderRightColor: colors.danger,
    borderBottomColor: colors.danger,
    borderLeftColor: colors.danger,
  },
};
