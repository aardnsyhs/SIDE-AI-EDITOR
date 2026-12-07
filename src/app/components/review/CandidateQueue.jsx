import React, { useState, useMemo } from 'react';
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
  onSelectCandidate,
  onUpdateStatus,
  onCollapse = null,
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
              <button
                type="button"
                style={styles.collapseBtn}
                onClick={onCollapse}
                title="Collapse panel kandidat"
                aria-label="Collapse panel kandidat"
              >
                <PanelLeftClose size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Status Filter Tabs */}
        <div style={styles.tabsRow}>
          {['ALL', 'PENDING', 'APPROVED', 'REJECTED'].map((st) => (
            <button
              key={st}
              style={{
                ...styles.tabBtn,
                ...(statusFilter === st ? styles.activeTabBtn : {}),
              }}
              onClick={() => setStatusFilter(st)}
              aria-label={`Filter by status ${st}`}
            >
              {st}
              {st === 'PENDING' && ` (${pendingCount})`}
              {st === 'APPROVED' && ` (${approvedCount})`}
              {st === 'REJECTED' && ` (${rejectedCount})`}
            </button>
          ))}
        </div>

        {/* Scenario Filter and Sort Row */}
        <div style={styles.subFilterRow}>
          <select
            value={scenarioFilter}
            onChange={(e) => setScenarioFilter(e.target.value)}
            style={styles.selectInput}
            aria-label="Filter by scenario type"
          >
            <option value="ALL">All Scenarios</option>
            <option value="VEHICLE_PURSUIT">Vehicle Pursuit</option>
            <option value="COMBAT">Combat</option>
            <option value="POLICE_ENCOUNTER">Police Encounter</option>
            <option value="CONFRONTATION">Confrontation</option>
            <option value="GROUP_INTERACTION">Group Interaction</option>
          </select>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            style={styles.selectInput}
            aria-label="Sort candidates by"
          >
            <option value="TIME_ASC">Time (Ascending)</option>
            <option value="TIME_DESC">Time (Descending)</option>
            <option value="CONF_DESC">Confidence (High to Low)</option>
            <option value="DUR_DESC">Duration (Longest First)</option>
          </select>
        </div>
      </div>

      {/* Candidate Cards List */}
      <div style={styles.listContainer} role="feed" aria-label="Highlight candidate moments">
        {filteredCandidates.length === 0 ? (
          <div style={styles.empty}>
            <p style={styles.emptyText}>No candidates match the selected filters.</p>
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
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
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
                      style={{
                        ...styles.actionBtn,
                        ...(isApproved ? styles.approvedBtnActive : styles.approveBtn),
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateStatus && onUpdateStatus(cand.id, isApproved ? 'PENDING' : 'APPROVED');
                      }}
                      title={isApproved ? 'Mark as Pending' : 'Approve for Rendering'}
                      aria-label={`Approve ${cand.scenario} moment`}
                    >
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <span>{isApproved ? 'Approved' : 'Approve'}</span>
                    </Button>

                    <Button
                      variant={isRejected ? 'default' : 'secondary'}
                      size="sm"
                      style={{
                        ...styles.actionBtn,
                        ...(isRejected ? styles.rejectedBtnActive : styles.rejectBtn),
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateStatus && onUpdateStatus(cand.id, isRejected ? 'PENDING' : 'REJECTED');
                      }}
                      title={isRejected ? 'Mark as Pending' : 'Reject moment'}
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
    padding: '12px 14px',
    borderBottom: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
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
    width: 30,
    height: 30,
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
    overflowY: 'auto',
    padding: '10px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  empty: {
    padding: 24,
    textAlign: 'center',
  },
  emptyText: {
    color: colors.textSubtle,
    fontSize: 12,
  },
  card: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: 6,
    padding: '10px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    cursor: 'pointer',
    transition: 'border-color 0.15s, background 0.15s',
  },
  selectedCard: {
    borderColor: colors.accent,
    background: colors.surfaceTint,
    boxShadow: '0 0 8px rgba(56, 189, 248, 0.25)',
  },
  approvedCard: {
    borderLeft: `3px solid ${colors.success}`,
  },
  rejectedCard: {
    opacity: 0.6,
    borderLeft: `3px solid ${colors.danger}`,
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
    fontSize: 12,
    fontWeight: 700,
    color: colors.text,
    letterSpacing: '0.02em',
  },
  confidenceScore: {
    fontSize: 11,
    fontFamily: 'monospace',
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
  },
  timeIcon: {
    color: colors.textSubtle,
  },
  durationBadge: {
    fontSize: 11,
    fontFamily: 'monospace',
    color: colors.text,
    background: colors.border,
    padding: '1px 5px',
    borderRadius: 3,
  },
  speechSnippet: {
    fontSize: 11,
    fontStyle: 'italic',
    color: colors.textSecondary,
    margin: '2px 0',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  cardBottom: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 2,
    paddingTop: 6,
    borderTop: `1px solid ${colors.border}`,
  },
  concordanceBadge: {
    fontSize: 9,
    fontFamily: 'monospace',
    color: colors.textMuted,
    letterSpacing: '0.04em',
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
    border: '1px solid transparent',
  },
  approveBtn: {
    background: colors.surfaceRaised,
    color: colors.textMuted,
    borderColor: colors.border,
  },
  approvedBtnActive: {
    background: colors.successStrong,
    color: colors.accentInk,
    borderColor: colors.success,
  },
  rejectBtn: {
    background: colors.surfaceRaised,
    color: colors.textMuted,
    borderColor: colors.border,
  },
  rejectedBtnActive: {
    background: colors.dangerStrong,
    color: colors.white,
    borderColor: colors.danger,
  },
};
