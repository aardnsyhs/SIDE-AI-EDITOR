import React, { useState } from 'react';
import {
  Captions,
  MessagesSquare,
  AudioWaveform,
  Layers,
  StickyNote,
  ShieldCheck,
  Clock,
  X,
} from 'lucide-react';
import SubtitleEditorPanel from './SubtitleEditorPanel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { ScrollArea } from '../ui/scroll-area';
import { Switch } from '../ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../ui/tooltip';
import { colors } from '../../theme';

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
  onUpdateContextSummary,
  onUpdateSubtitleCards,
  onUpdateSubtitleStyle,
  subtitleSaveState = { status: 'IDLE', error: null },
  registerDraftFlush,
  activeTab: controlledTab = null,
  onTabChange = null,
  onClose = null,
}) {
  const [internalTab, setInternalTab] = useState('SUBTITLES');
  const activeTab = controlledTab || internalTab;
  const setActiveTab = (tab) => {
    setInternalTab(tab);
    if (onTabChange) onTabChange(tab);
  };

  if (!candidate) {
    return (
      <div style={styles.emptyContainer}>
        <p style={styles.emptyText}>Pilih satu kandidat untuk melihat bukti, mengedit subtitle, dan menulis hook.</p>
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
          <div style={styles.headerRight}>
            <span style={styles.concordanceBadge}>{candidate.concordance}</span>
            {onClose && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    style={styles.closeBtn}
                    onClick={onClose}
                    title="Tutup panel subtitle/hook"
                    aria-label="Tutup panel subtitle/hook"
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Tutup panel subtitle/hook</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
        <div style={styles.timeInfo}>
          <Clock size={16} aria-hidden="true" style={styles.clockIcon} />
          <span>
            {fmtTime(candidate.trim_start_sec)} sampai {fmtTime(candidate.trim_end_sec)} ({Math.max(0, candidate.trim_end_sec - candidate.trim_start_sec).toFixed(1)}s)
          </span>
        </div>
      </div>

      {/* Tab navigation */}
      <Tabs
        value={activeTab}
        onValueChange={setActiveTab}
        // Flex column that actually shrinks (2026-12-07): this Tabs root
        // is a flex item of the container, but it used to be a plain
        // block div, so its contentBody (flex: 1) never constrained and
        // the inspector ScrollArea grew to its content height (326px)
        // inside a 231px drawer, clipped at the bottom with
        // scrollHeight == clientHeight, i.e. nothing to scroll.
        style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      >
        <TabsList
          className="w-full rounded-none border-b border-border bg-transparent p-0"
          aria-label="Kategori bukti dan editor"
        >
          <TabsTrigger value="SUBTITLES" className="flex-1 px-1 py-2 text-[10px] gap-1" aria-label={`Subtitles (${subtitleCards.length})`}>
            <Captions size={16} aria-hidden="true" />
            <span>Subtitle ({subtitleCards.length})</span>
          </TabsTrigger>
          <TabsTrigger value="DIALOGUE" className="flex-1 px-1 py-2 text-[10px] gap-1" aria-label={`Dialogue (${speechSegments.length})`}>
            <MessagesSquare size={16} aria-hidden="true" />
            <span>Dialog ({speechSegments.length})</span>
          </TabsTrigger>
          <TabsTrigger value="ACOUSTIC" className="flex-1 px-1 py-2 text-[10px] gap-1">
            <AudioWaveform size={16} aria-hidden="true" />
            <span>Akustik ({acousticEvents.length})</span>
          </TabsTrigger>
          <TabsTrigger value="SYNTHESIS" className="flex-1 px-1 py-2 text-[10px] gap-1">
            <Layers size={16} aria-hidden="true" />
            <span>Sintesis</span>
          </TabsTrigger>
          <TabsTrigger value="NOTES" className="flex-1 px-1 py-2 text-[10px] gap-1">
            <StickyNote size={16} aria-hidden="true" />
            <span>Hook &amp; Catatan</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab Panels */}
        <div style={{ ...styles.contentBody, overflow: 'hidden', padding: 0 }}>
          <ScrollArea className="h-full w-full">
            <div style={{ padding: '12px 14px', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', overflowWrap: 'anywhere' }}>
        {/* Tab 0: Interactive Subtitle Editor (Slice 4C.2) */}
        <TabsContent value="SUBTITLES" className="mt-0">
          {onUpdateSubtitleStyle && (
            <div
              data-testid="subtitle-style-controls"
              style={{
                marginBottom: 10,
                padding: '8px 10px',
                borderRadius: 6,
                border: `1px solid ${colors.border}`,
                background: 'rgba(255,255,255,0.03)',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                fontSize: 11,
              }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: colors.textMuted }}>
                Ukuran
                <input
                  type="range"
                  min={40}
                  max={72}
                  step={2}
                  value={candidate.subtitle_style?.fontSizePx ?? 54}
                  onChange={(e) =>
                    onUpdateSubtitleStyle({
                      ...(candidate.subtitle_style || {}),
                      fontSizePx: Number(e.target.value),
                    })
                  }
                  aria-label="Ukuran font subtitle"
                  style={{ width: 64 }}
                />
                <span style={{ fontFamily: 'monospace', color: colors.text }}>
                  {candidate.subtitle_style?.fontSizePx ?? 54}px
                </span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: colors.textMuted }}>
                Y
                <input
                  type="range"
                  min={1350}
                  max={1700}
                  step={10}
                  value={candidate.subtitle_style?.anchorY ?? 1562}
                  onChange={(e) =>
                    onUpdateSubtitleStyle({
                      ...(candidate.subtitle_style || {}),
                      anchorY: Number(e.target.value),
                    })
                  }
                  aria-label="Posisi vertikal subtitle Y"
                  style={{ width: 64 }}
                />
                <span style={{ fontFamily: 'monospace', color: colors.text }}>
                  {candidate.subtitle_style?.anchorY ?? 1562}
                </span>
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {['#FFFFFF', '#FACC15', '#38BDF8'].map((hex) => {
                  const active = (candidate.subtitle_style?.textColor || '#FFFFFF').toUpperCase() === hex;
                  return (
                    <button
                      key={hex}
                      type="button"
                      onClick={() =>
                        onUpdateSubtitleStyle({
                          ...(candidate.subtitle_style || {}),
                          textColor: hex,
                        })
                      }
                      aria-label={`Warna subtitle ${hex}`}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 4,
                        background: hex,
                        border: active ? `2px solid ${colors.sky}` : `1px solid ${colors.border}`,
                        cursor: 'pointer',
                      }}
                    />
                  );
                })}
                <button
                  type="button"
                  onClick={() => onUpdateSubtitleStyle(null)}
                  style={{
                    marginLeft: 4,
                    fontSize: 10,
                    padding: '2px 6px',
                    borderRadius: 4,
                    border: `1px solid ${colors.border}`,
                    background: 'transparent',
                    color: colors.textMuted,
                    cursor: 'pointer',
                  }}
                >
                  Atur ulang
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: colors.textMuted }}>
                Belum terucap
                <select
                  data-testid="unspoken-word-select"
                  value={candidate.subtitle_style?.unspokenMode || 'dimmed'}
                  onChange={(e) =>
                    onUpdateSubtitleStyle({
                      ...(candidate.subtitle_style || {}),
                      unspokenMode: e.target.value,
                    })
                  }
                  aria-label="Tampilan kata belum terucap"
                  style={{
                    background: colors.bg,
                    color: colors.text,
                    border: `1px solid ${colors.border}`,
                    borderRadius: 4,
                    fontSize: 10,
                    padding: '1px 4px',
                  }}
                >
                  <option value="dimmed">Redup</option>
                  <option value="reveal">Muncul bertahap</option>
                  <option value="off">Penuh</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: colors.textMuted }}>
                <Switch
                  data-testid="sfx-enabled-toggle"
                  checked={candidate.subtitle_style?.sfxEnabled !== false}
                  onCheckedChange={(checked) =>
                    onUpdateSubtitleStyle({
                      ...(candidate.subtitle_style || {}),
                      sfxEnabled: checked,
                    })
                  }
                  aria-label="Efek suara di titik edit"
                />
                SFX
              </label>
            </div>
          )}
          <SubtitleEditorPanel
            candidate={candidate}
            currentPlaySec={currentPlaySec}
            totalDurationSec={totalDurationSec}
            onSeek={onSeek}
            onUpdateSubtitleCards={onUpdateSubtitleCards}
            subtitleSaveState={subtitleSaveState}
            registerDraftFlush={registerDraftFlush}
          />
        </TabsContent>

        {/* Tab 1: Immutable AI Transcript */}
        <TabsContent value="DIALOGUE" className="mt-0">
          <div style={styles.tabContent}>
            {speechSegments.length === 0 ? (
              <p style={styles.muted}>Tidak ada ucapan tertranskrip di interval ini.</p>
            ) : (
              <ul style={styles.itemList} role="list">
                {speechSegments.map((seg, idx) => (
                  <li
                    key={idx}
                    style={styles.transcriptItem}
                    onClick={() => onSeek && onSeek(seg.start_sec)}
                    title="Klik untuk lompat ke baris dialog ini"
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
                          {Math.round(seg.confidence * 100)}% yakin
                        </span>
                      )}
                    </div>
                    <p style={styles.speechText}>&ldquo;{seg.text}&rdquo;</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </TabsContent>

        {/* Tab 2: Acoustic Events */}
        <TabsContent value="ACOUSTIC" className="mt-0">
          <div style={styles.tabContent}>
            {acousticEvents.length === 0 ? (
              <p style={styles.muted}>Tidak ada kejadian audio non-ucapan yang khas terdeteksi.</p>
            ) : (
              <ul style={styles.itemList} role="list">
                {acousticEvents.map((ev, idx) => (
                  <li
                    key={idx}
                    style={styles.acousticItem}
                    onClick={() => onSeek && onSeek(ev.start_sec)}
                    title="Klik untuk lompat ke kejadian suara ini"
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
                        {ev.peak_score != null || ev.mean_score != null ? `${Math.round((ev.peak_score ?? ev.mean_score) * 100)}%` : 'N/A'}
                      </span>
                    </div>
                    <p style={styles.acousticName}>
                      {ev.display_name || ev.class_name || 'Kejadian Akustik'}
                    </p>
                    {ev.category && (
                      <span style={styles.categoryTag}>{ev.category}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </TabsContent>

        {/* Tab 3: Multimodal Synthesis & Provenance */}
        <TabsContent value="SYNTHESIS" className="mt-0">
          <div style={styles.tabContent}>
            <div style={styles.metaBlock}>
              <h4 style={styles.metaHeading}>Ringkasan Bukti Multimodal</h4>
              <dl style={styles.metaList}>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Jenis Skenario:</dt>
                  <dd style={styles.dd}>{candidate.scenario || 'UNKNOWN'}</dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Concordance:</dt>
                  <dd style={styles.dd}>{candidate.concordance || '--'}</dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Confidence:</dt>
                  <dd style={styles.dd}>{candidate.confidence != null ? `${Math.round(candidate.confidence * 100)}%` : 'Unavailable'}</dd>
                </div>
                {candidate.actual_pre_margin_sec != null && (
                  <div style={styles.metaRow}>
                    <dt style={styles.dt}>Margin Konteks:</dt>
                    <dd style={styles.dd}>
                      +{candidate.actual_pre_margin_sec} dtk sebelum / +{candidate.actual_post_margin_sec} dtk sesudah
                    </dd>
                  </div>
                )}
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Interval AI:</dt>
                  <dd style={styles.dd}>
                    {fmtTime(candidate.original_start_sec)} - {fmtTime(candidate.original_end_sec)}
                  </dd>
                </div>
                <div style={styles.metaRow}>
                  <dt style={styles.dt}>Trim Pengguna:</dt>
                  <dd style={styles.dd}>
                    {fmtTime(candidate.trim_start_sec)} - {fmtTime(candidate.trim_end_sec)}
                  </dd>
                </div>
              </dl>
            </div>

            <div style={styles.provenanceBlock}>
              <div style={styles.provHeader}>
                <ShieldCheck size={16} aria-hidden="true" style={{ color: colors.success }} />
                <h4 style={styles.provHeading}>Kepercayaan &amp; Provenans</h4>
              </div>
              <p style={styles.provText}>
                Sumber: {candidate.provenance?.source || candidate.transcript_source || 'Tidak tersedia'}
              </p>
              <p style={styles.provText}>
                Model: {candidate.provenance?.model || candidate.transcript_model || 'Tidak tersedia'}
              </p>
            </div>
          </div>
        </TabsContent>

        {/* Tab 4: Editor Notes & 1.5s Hook */}
        <TabsContent value="NOTES" className="mt-0">
          <div style={styles.tabContent}>
            <label htmlFor="hook-text-input" style={styles.notesLabel}>
              Teks Hook Pembuka (0-1,5 dtk, maks ~10 kata):
            </label>
            <textarea
              id="hook-text-input"
              style={{ ...styles.notesArea, marginBottom: 12 }}
              value={candidate.hook_text || ''}
              onChange={(e) => onUpdateHookText && onUpdateHookText(e.target.value)}
              placeholder="e.g. UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?"
              rows={2}
            />
            <label htmlFor="context-summary-input" style={styles.notesLabel}>
              Ringkasan Konteks (KONTEKS{candidate.context_missing ? ' - konteks tidak ada' : ''}):
            </label>
            <textarea
              id="context-summary-input"
              data-testid="context-summary-input"
              style={{ ...styles.notesArea, marginBottom: 12 }}
              value={candidate.context_summary || ''}
              onChange={(e) => onUpdateContextSummary && onUpdateContextSummary(e.target.value)}
              placeholder="Ringkasan 1 baris konteks sebelum momen inti..."
              rows={2}
            />
            {Array.isArray(candidate.secondary_signals) && candidate.secondary_signals.length > 0 && (
              <p style={{ ...styles.provText, marginBottom: 8 }}>
                Sinyal sekunder: {candidate.secondary_signals.join(', ')}
              </p>
            )}
            <label htmlFor="editor-notes-input" style={styles.notesLabel}>
              Catatan Klip &amp; Produksi:
            </label>
            <textarea
              id="editor-notes-input"
              style={styles.notesArea}
              value={candidate.notes || ''}
              onChange={(e) => onUpdateNotes && onUpdateNotes(e.target.value)}
              placeholder="Tambah catatan editor, ide hook, atau konteks roleplay..."
              rows={6}
            />
          </div>
        </TabsContent>
            </div>
          </ScrollArea>
        </div>
      </Tabs>
    </div>
  );
}

const styles = {
  container: {
    display: 'flex',
    flexDirection: 'column',
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  emptyContainer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    height: '100%',
    background: colors.surface,
    border: `1px solid ${colors.border}`,
    borderRadius: 8,
  },
  emptyText: {
    color: colors.textSubtle,
    fontSize: 12,
  },
  header: {
    padding: '12px 14px',
    background: colors.surface,
    borderBottom: `1px solid ${colors.border}`,
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  scenarioRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  closeBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    border: `1px solid ${colors.border}`,
    background: colors.surfaceRaised,
    color: colors.textMuted,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  },
  scenarioLabel: {
    fontSize: 13,
    fontWeight: 700,
    color: colors.text,
  },
  concordanceBadge: {
    fontSize: 10,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
    background: colors.accentSurface,
    padding: '2px 6px',
    borderRadius: 4,
    border: `1px solid ${colors.accentHover}`,
  },
  timeInfo: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    color: colors.textMuted,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
  },
  clockIcon: {
    color: colors.textSubtle,
  },
  navTabs: {
    display: 'flex',
    borderBottom: `1px solid ${colors.border}`,
    background: colors.surface,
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
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: 600,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    transition: 'color 0.15s, border-color 0.15s',
  },
  activeTabBtn: {
    color: colors.accent,
    borderBottomColor: colors.accent,
    background: colors.surfaceRaised,
  },
  contentBody: {
    flex: 1,
    minHeight: 0,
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
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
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
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
  },
  confidenceMini: {
    fontSize: 10,
    color: colors.textSubtle,
  },
  speechText: {
    fontSize: 12,
    color: colors.text,
    lineHeight: 1.4,
  },
  acousticItem: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: 6,
    padding: '8px 10px',
    cursor: 'pointer',
  },
  acousticScore: {
    fontSize: 10,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.success,
    background: colors.successSurface,
    padding: '1px 4px',
    borderRadius: 3,
  },
  acousticName: {
    fontSize: 12,
    fontWeight: 600,
    color: colors.text,
  },
  categoryTag: {
    display: 'inline-block',
    fontSize: 10,
    fontFamily: 'monospace',
    fontVariantNumeric: 'tabular-nums',
    color: colors.textMuted,
    background: colors.border,
    padding: '1px 5px',
    borderRadius: 3,
    marginTop: 4,
  },
  muted: {
    fontSize: 11,
    color: colors.textSubtle,
    fontStyle: 'italic',
  },
  metaBlock: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: 6,
    padding: '10px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  metaHeading: {
    fontSize: 12,
    fontWeight: 700,
    color: colors.text,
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
    color: colors.textMuted,
  },
  dd: {
    color: colors.text,
    fontWeight: 600,
  },
  provenanceBlock: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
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
    color: colors.text,
    margin: 0,
  },
  provText: {
    fontSize: 11,
    color: colors.textMuted,
    lineHeight: 1.4,
  },
  notesLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: colors.text,
    marginBottom: 4,
    display: 'block',
  },
  notesArea: {
    width: '100%',
    background: colors.surfaceRaised,
    border: `1px solid ${colors.border}`,
    borderRadius: 6,
    padding: 8,
    color: colors.text,
    fontSize: 12,
    fontFamily: 'inherit',
    lineHeight: 1.4,
    resize: 'vertical',
    outline: 'none',
  },
};
