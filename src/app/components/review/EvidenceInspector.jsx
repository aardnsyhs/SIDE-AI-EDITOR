import React, { useState } from 'react';
import {
  Captions,
  MessageSquare,
  Activity,
  Layers,
  FileText,
  ShieldCheck,
  Clock,
} from 'lucide-react';
import SubtitleEditorPanel from './SubtitleEditorPanel';

function fmtTime(sec) {
  if (sec == null || isNaN(sec)) return '00:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${ms}`;
}

export default function EvidenceInspector({
  candidate,
  currentPlaySec = 0,
  totalDurationSec = null,
  onSeek,
  onUpdateNotes,
  onUpdateHookText,
  onUpdateSubtitleCards,
  subtitleSaveState = { status: 'IDLE', error: null },
  registerDraftFlush,
}) {
  const [activeTab, setActiveTab] = useState('SUBTITLES');

  if (!candidate) {
    return (
      <div style={styles.emptyContainer}>
        <p style={styles.emptyText}>Select a candidate moment to inspect evidence and edit subtitles.</p>
      </div>
    );
  }

  const speechSegments = candidate.speech_segments || [];
  const acousticEvents = candidate.acoustic_events || [];
  const subtitleCards = candidate.subtitle_cards || [];

  return (
    <div style={styles.container}>
      {/* Header with moment details */}
      <div style={styles.header}>
        <div style={styles.scenarioRow}>
          <span style={styles.scenarioLabel}>{candidate.scenario}</span>
          <span style={styles.concordanceBadge}>{candidate.concordance}</span>
        </div>
        <div style={styles.timeInfo}>
          <Clock size={12} aria-hidden="true" style={styles.clockIcon} />
          <span>
            {fmtTime(candidate.trim_start_sec)} to {fmtTime(candidate.trim_end_sec)} ({Math.max(0, candidate.trim_end_sec - candidate.trim_start_sec).toFixed(1)}s)
          </span>
        </div>
      </div>

      {/* Tab navigation */}
      <div style={styles.navTabs} role="tablist" aria-label="Evidence and editor categories">
        <button
          type="button"
          style={{ ...styles.tabBtn, ...(activeTab === 'SUBTITLES' ? styles.activeTabBtn : {}) }}
          onClick={() => setActiveTab('SUBTITLES')}
          role="tab"
          aria-selected={activeTab === 'SUBTITLES'}
        >
          <Captions size={13} aria-hidden="true" />
          <span>Subtitles ({subtitleCards.length})</span>
        </button>

        <button
          type="button"
          style={{ ...styles.tabBtn, ...(activeTab === 'TRANSCRIPT' ? styles.activeTabBtn : {}) }}
          onClick={() => setActiveTab('TRANSCRIPT')}
          role="tab"
          aria-selected={activeTab === 'TRANSCRIPT'}
        >
          <MessageSquare size={13} aria-hidden="true" />
          <span>Dialogue ({speechSegments.length})</span>
        </button>

        <button
          type="button"
          style={{ ...styles.tabBtn, ...(activeTab === 'ACOUSTIC' ? styles.activeTabBtn : {}) }}
          onClick={() => setActiveTab('ACOUSTIC')}
          role="tab"
          aria-selected={activeTab === 'ACOUSTIC'}
        >
          <Activity size={13} aria-hidden="true" />
          <span>Acoustic ({acousticEvents.length})</span>
        </button>

        <button
          type="button"
          style={{ ...styles.tabBtn, ...(activeTab === 'SYNTHESIS' ? styles.activeTabBtn : {}) }}
          onClick={() => setActiveTab('SYNTHESIS')}
          role="tab"
          aria-selected={activeTab === 'SYNTHESIS'}
        >
          <Layers size={13} aria-hidden="true" />
          <span>Synthesis</span>
        </button>

        <button
          type="button"
          style={{ ...styles.tabBtn, ...(activeTab === 'NOTES' ? styles.activeTabBtn : {}) }}
          onClick={() => setActiveTab('NOTES')}
          role="tab"
          aria-selected={activeTab === 'NOTES'}
        >
          <FileText size={13} aria-hidden="true" />
          <span>Notes</span>
        </button>
      </div>

      {/* Tab Panels */}
      <div style={styles.contentBody}>
        {/* Tab 0: Interactive Subtitle Editor (Slice 4C.2) */}
        {activeTab === 'SUBTITLES' && (
          <SubtitleEditorPanel
            candidate={candidate}
            currentPlaySec={currentPlaySec}
            totalDurationSec={totalDurationSec}
            onSeek={onSeek}
            onUpdateSubtitleCards={onUpdateSubtitleCards}
            subtitleSaveState={subtitleSaveState}
            registerDraftFlush={registerDraftFlush}
          />
        )}

        {/* Tab 1: Immutable AI Transcript */}
        {activeTab === 'TRANSCRIPT' && (
          <div style={styles.tabContent}>
            {speechSegments.length === 0 ? (
              <p style={styles.muted}>No transcribed speech detected in this interval.</p>
            ) : (
              <ul style={styles.itemList} role="list">
                {speechSegments.map((seg, idx) => (
                  <li
                    key={idx}
                    style={styles.transcriptItem}
                    onClick={() => onSeek && onSeek(seg.start_sec)}
                    title="Click to seek to this dialogue line"
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSeek && onSeek(seg.start_sec);
                      }
                    }}
                  >
                    <div style={styles.itemHeader}>
                      <span style={styles.itemTime}>{fmtTime(seg.start_sec)}</span>
                      {seg.confidence != null && (
                        <span style={styles.confidenceMini}>
                          {Math.round(seg.confidence * 100)}% conf
                        </span>
                      )}
                    </div>
                    <p style={styles.speechText}>&ldquo;{seg.text}&rdquo;</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Tab 2: Acoustic Events */}
        {activeTab === 'ACOUSTIC' && (
          <div style={styles.tabContent}>
            {acousticEvents.length === 0 ? (
              <p style={styles.muted}>No distinctive non-speech audio events detected.</p>
            ) : (
              <ul style={styles.itemList} role="list">
                {acousticEvents.map((ev, idx) => (
                  <li
                    key={idx}
                    style={styles.acousticItem}
                    onClick={() => onSeek && onSeek(ev.start_sec)}
                    title="Click to seek to this sound event"
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSeek && onSeek(ev.start_sec);
                      }
                    }}
                  >
                    <div style={styles.itemHeader}>
                      <span style={styles.itemTime}>{fmtTime(ev.start_sec)}</span>
                      <span style={styles.acousticScore}>
                        {Math.round((ev.peak_score || ev.mean_score || 0.8) * 100)}%
                      </span>
                    </div>
                    <p style={styles.acousticName}>
                      {ev.display_name || ev.class_name || 'Acoustic Event'}
                    </p>
                    {ev.category && (
                      <span style={styles.categoryTag}>{ev.category}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Tab 3: Multimodal Synthesis & Provenance */}
        {activeTab === 'SYNTHESIS' && (
          <div style={styles.tabContent}>
            <div style={styles.metaBlock}>
              <h4 style={styles.metaHeading}>Multimodal Evidence Summary</h4>
              <dl style={styles.metaList}>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Scenario Type:</dt>
                  <dd style={styles.dd}>{candidate.scenario || 'UNKNOWN'}</dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Concordance:</dt>
                  <dd style={styles.dd}>{candidate.concordance || 'DISCORDANT'}</dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Confidence:</dt>
                  <dd style={styles.dd}>{candidate.confidence != null ? `${Math.round(candidate.confidence * 100)}%` : 'Unavailable'}</dd>
                </div>
                {candidate.actual_pre_margin_sec != null && (
                  <div style={styles.metaRow}>
                    <dt style={styles.dt}>Context Margins:</dt>
                    <dd style={styles.dd}>
                      +{candidate.actual_pre_margin_sec}s pre / +{candidate.actual_post_margin_sec}s post
                    </dd>
                  </div>
                )}
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>AI Interval:</dt>
                  <dd style={styles.dd}>
                    {fmtTime(candidate.original_start_sec)} - {fmtTime(candidate.original_end_sec)}
                  </dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>User Trimmed:</dt>
                  <dd style={styles.dd}>
                    {fmtTime(candidate.trim_start_sec)} - {fmtTime(candidate.trim_end_sec)}
                  </dd>
                </div>
              </dl>
            </div>

            <div style={styles.provenanceBlock}>
              <div style={styles.provHeader}>
                <ShieldCheck size={14} aria-hidden="true" style={{ color: '#22c55e' }} />
                <h4 style={styles.provHeading}>Trust & Provenance</h4>
              </div>
              <p style={styles.provText}>
                Model: Faster-Whisper CPU INT8 + YAMNet AudioSet.
              </p>
              <p style={styles.provText}>
                Pipeline: Non-destructive local inspection with SHA-256 verification.
              </p>
            </div>
          </div>
        )}

        {/* Tab 4: Editor Notes & 1.5s Hook */}
        {activeTab === 'NOTES' && (
          <div style={styles.tabContent}>
            <label htmlFor="hook-text-input" style={styles.notesLabel}>
              Opening Hook Text (0-1.5s, max ~10 words):
            </label>
            <textarea
              id="hook-text-input"
              style={{ ...styles.notesArea, marginBottom: 12 }}
              value={candidate.hook_text || ''}
              onChange={(e) => onUpdateHookText && onUpdateHookText(e.target.value)}
              placeholder="e.g. UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?"
              rows={2}
            />
            <label htmlFor="editor-notes-input" style={styles.notesLabel}>
              Clip Annotations & Production Notes:
            </label>
            <textarea
              id="editor-notes-input"
              style={styles.notesArea}
              value={candidate.notes || ''}
              onChange={(e) => onUpdateNotes && onUpdateNotes(e.target.value)}
              placeholder="Add editor notes, hook ideas, or roleplay context..."
              rows={6}
            />
          </div>
        )}
      </div>
    </div>
  );
}

const styles = {
  container: {
    display: 'flex',
    flexDirection: 'column',
    background: '#111113',
    border: '1px solid #27272a',
    borderRadius: 8,
    height: '100%',
    overflow: 'hidden',
  },
  emptyContainer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    height: '100%',
    background: '#111113',
    border: '1px solid #27272a',
    borderRadius: 8,
  },
  emptyText: {
    color: '#71717a',
    fontSize: 12,
  },
  header: {
    padding: '12px 14px',
    background: '#161618',
    borderBottom: '1px solid #27272a',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  scenarioRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  scenarioLabel: {
    fontSize: 13,
    fontWeight: 700,
    color: '#f4f4f5',
  },
  concordanceBadge: {
    fontSize: 10,
    fontFamily: 'monospace',
    color: '#38bdf8',
    background: '#0c4a6e',
    padding: '2px 6px',
    borderRadius: 4,
    border: '1px solid #0284c7',
  },
  timeInfo: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    color: '#a1a1aa',
    fontFamily: 'monospace',
  },
  clockIcon: {
    color: '#71717a',
  },
  navTabs: {
    display: 'flex',
    borderBottom: '1px solid #27272a',
    background: '#141416',
  },
  tabBtn: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    padding: '8px 3px',
    background: 'transparent',
    border: 'none',
    borderBottom: '2px solid transparent',
    color: '#a1a1aa',
    fontSize: 10,
    fontWeight: 600,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    transition: 'color 0.15s, border-color 0.15s',
  },
  activeTabBtn: {
    color: '#38bdf8',
    borderBottomColor: '#38bdf8',
    background: '#18181b',
  },
  contentBody: {
    flex: 1,
    overflowY: 'auto',
    padding: '12px 14px',
  },
  tabContent: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  itemList: {
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  transcriptItem: {
    background: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 6,
    padding: '8px 10px',
    cursor: 'pointer',
    transition: 'background 0.15s, border-color 0.15s',
  },
  itemHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  itemTime: {
    fontSize: 10,
    fontFamily: 'monospace',
    color: '#38bdf8',
  },
  confidenceMini: {
    fontSize: 10,
    color: '#71717a',
  },
  speechText: {
    fontSize: 12,
    color: '#e4e4e7',
    lineHeight: 1.4,
  },
  acousticItem: {
    background: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 6,
    padding: '8px 10px',
    cursor: 'pointer',
  },
  acousticScore: {
    fontSize: 10,
    fontFamily: 'monospace',
    color: '#22c55e',
    background: '#052e16',
    padding: '1px 4px',
    borderRadius: 3,
  },
  acousticName: {
    fontSize: 12,
    fontWeight: 600,
    color: '#f4f4f5',
  },
  categoryTag: {
    display: 'inline-block',
    fontSize: 9,
    fontFamily: 'monospace',
    color: '#a1a1aa',
    background: '#27272a',
    padding: '1px 5px',
    borderRadius: 3,
    marginTop: 4,
  },
  muted: {
    fontSize: 11,
    color: '#71717a',
    fontStyle: 'italic',
  },
  metaBlock: {
    background: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 6,
    padding: '10px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  metaHeading: {
    fontSize: 12,
    fontWeight: 700,
    color: '#f4f4f5',
    margin: 0,
  },
  metaList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  metaRow: {
    display: 'flex',
    justifyContent: 'space-between',
    fontSize: 11,
  },
  dt: {
    color: '#a1a1aa',
  },
  dd: {
    color: '#f4f4f5',
    fontWeight: 600,
  },
  provenanceBlock: {
    background: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 6,
    padding: '10px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  provHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  provHeading: {
    fontSize: 12,
    fontWeight: 700,
    color: '#f4f4f5',
    margin: 0,
  },
  provText: {
    fontSize: 11,
    color: '#a1a1aa',
    lineHeight: 1.4,
  },
  notesLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: '#e4e4e7',
    marginBottom: 4,
    display: 'block',
  },
  notesArea: {
    width: '100%',
    background: '#18181b',
    border: '1px solid #27272a',
    borderRadius: 6,
    padding: 8,
    color: '#f4f4f5',
    fontSize: 12,
    fontFamily: 'inherit',
    lineHeight: 1.4,
    resize: 'vertical',
    outline: 'none',
  },
};
