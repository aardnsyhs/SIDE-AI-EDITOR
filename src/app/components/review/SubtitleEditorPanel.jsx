import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Plus,
  Trash2,
  Scissors,
  Merge,
  RotateCcw,
  Pencil,
  Check,
  X,
  AlertCircle,
  AlertTriangle,
  Crosshair,
  Play,
} from 'lucide-react';
import {
  buildSubtitleCardsFromSpeech,
  createManualSubtitleCard,
  insertSubtitleCardSorted,
  updateSubtitleCard,
  splitSubtitleCard,
  mergeSubtitleCards,
  deleteSubtitleCard,
  resetSubtitleCardToAi,
  findActiveSubtitleSync,
  nudgeSubtitleCardTiming,
  resolveSplitTargetSec,
  suggestManualCardBounds,
  getSubtitleCardWarnings,
  applyWordEdit,
} from '../../utils/subtitleUtils';
import { colors } from '../../theme';
import { Input } from '../ui/input';
import { Label } from '../ui/label';

function fmtSec(sec) {
  if (sec == null || Number.isNaN(Number(sec))) return '0.00';
  return Number(sec).toFixed(2);
}

function fmtTimecode(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '00:00.0';
  const safe = Math.max(0, Number(sec));
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenths}`;
}

function cardsDifferFromAi(card, aiCard) {
  if (!aiCard) return false;
  if (card.word_edits && Object.keys(card.word_edits).length > 0) return true;
  if (card.timing_offset_sec) return true;
  if (card.text !== aiCard.text) return true;
  if (Math.abs(card.start_sec - aiCard.start_sec) > 1e-3) return true;
  if (Math.abs(card.end_sec - aiCard.end_sec) > 1e-3) return true;
  const aWords = Array.isArray(card.words) ? card.words.length : 0;
  const bWords = Array.isArray(aiCard.words) ? aiCard.words.length : 0;
  return aWords !== bWords;
}

export default function SubtitleEditorPanel({
  candidate,
  currentPlaySec = 0,
  totalDurationSec = null,
  onSeek,
  onUpdateSubtitleCards,
  subtitleSaveState = { status: 'IDLE', error: null },
  registerDraftFlush,
}) {
  const cards = useMemo(() => {
    const raw = candidate && Array.isArray(candidate.subtitle_cards) ? candidate.subtitle_cards : [];
    return raw.slice().sort((a, b) => a.start_sec - b.start_sec);
  }, [candidate]);

  const aiDefaultCards = useMemo(() => {
    const segs = candidate && Array.isArray(candidate.speech_segments) ? candidate.speech_segments : [];
    return buildSubtitleCardsFromSpeech(segs);
  }, [candidate]);

  const aiCardMap = useMemo(() => {
    const map = new Map();
    for (const c of aiDefaultCards) {
      map.set(c.id, c);
    }
    return map;
  }, [aiDefaultCards]);

  const { activeCardId, activeWordIndex } = useMemo(
    () => findActiveSubtitleSync(cards, currentPlaySec),
    [cards, currentPlaySec]
  );

  // Inline text draft state
  const [editingTextCardId, setEditingTextCardId] = useState(null);
  const [textDraft, setTextDraft] = useState('');
  // Per-word inline edit: { cardId, wordIndex } + draft token. Timing
  // is preserved by applyWordEdit; commit goes through commitCards so
  // undo/redo and review_state persistence apply as for any edit.
  const [editingWord, setEditingWord] = useState(null);
  const [wordDraft, setWordDraft] = useState('');

  // Timing draft state per card: { [cardId]: { startStr, endStr } }
  const [timingDrafts, setTimingDrafts] = useState({});

  // Add manual card form state
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [addStartStr, setAddStartStr] = useState('0.00');
  const [addEndStr, setAddEndStr] = useState('2.00');
  const [addText, setAddText] = useState('');

  const [validationError, setValidationError] = useState(null);

  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const candidateIdRef = useRef(candidate ? candidate.id : null);

  // Clear stale drafts when switching to a different candidate
  useEffect(() => {
    const nextId = candidate ? candidate.id : null;
    if (candidateIdRef.current !== nextId) {
      candidateIdRef.current = nextId;
      setEditingTextCardId(null);
      setTextDraft('');
      setEditingWord(null);
      setWordDraft('');
      setTimingDrafts({});
      setIsAddOpen(false);
      setAddText('');
      setValidationError(null);
    }
  }, [candidate]);

  const commitCards = useCallback((nextCards, hasCustom = true) => {
    if (!candidate || !onUpdateSubtitleCards) return;
    setValidationError(null);
    onUpdateSubtitleCards(candidate.id, nextCards, hasCustom);
  }, [candidate, onUpdateSubtitleCards]);

  const commitTextDraft = useCallback(() => {
    if (!editingTextCardId || !candidate) return { ok: true };
    const trimmed = textDraft.trim();
    if (!trimmed) {
      const msg = 'Subtitle text cannot be empty.';
      setValidationError(msg);
      return { ok: false, error: msg };
    }
    try {
      const current = cardsRef.current.find((c) => c.id === editingTextCardId);
      if (current && current.text !== trimmed) {
        const next = updateSubtitleCard(cardsRef.current, editingTextCardId, { text: trimmed });
        commitCards(next, true);
      }
      setEditingTextCardId(null);
      setTextDraft('');
      setValidationError(null);
      return { ok: true };
    } catch (err) {
      setValidationError(err.message);
      return { ok: false, error: err.message };
    }
  }, [editingTextCardId, textDraft, candidate, commitCards]);

  const commitWordDraft = useCallback(() => {
    if (!editingWord || !candidate) return { ok: true };
    const currentCard = cardsRef.current.find((c) => c.id === editingWord.cardId);
    if (currentCard?.words?.[editingWord.wordIndex]?.word === wordDraft.trim()) {
      setEditingWord(null);
      setWordDraft('');
      return { ok: true };
    }
    try {
      const next = applyWordEdit(cardsRef.current, editingWord.cardId, editingWord.wordIndex, wordDraft);
      commitCards(next, true);
      setEditingWord(null);
      setWordDraft('');
      setValidationError(null);
      return { ok: true };
    } catch (err) {
      setValidationError(err.message);
      return { ok: false, error: err.message };
    }
  }, [editingWord, wordDraft, candidate, commitCards]);

  const commitTimingDraft = useCallback((cardId, overrideField = null, overrideVal = null) => {
    if (!candidate) return { ok: true };
    const card = cardsRef.current.find((c) => c.id === cardId);
    if (!card) return { ok: true };

    const draft = timingDrafts[cardId] || {};
    const startRaw = overrideField === 'start_sec' ? overrideVal : (draft.startStr !== undefined ? draft.startStr : String(card.start_sec));
    const endRaw = overrideField === 'end_sec' ? overrideVal : (draft.endStr !== undefined ? draft.endStr : String(card.end_sec));

    const startNum = Number(startRaw);
    const endNum = Number(endRaw);
    if (!Number.isFinite(startNum) || !Number.isFinite(endNum)) {
      const msg = `Card timing values for "${card.id}" must be valid numbers in VOD seconds.`;
      setValidationError(msg);
      return { ok: false, error: msg };
    }

    try {
      const patch = {};
      if (Math.abs(startNum - card.start_sec) > 1e-4) patch.start_sec = startNum;
      if (Math.abs(endNum - card.end_sec) > 1e-4) patch.end_sec = endNum;
      if (Object.keys(patch).length > 0) {
        const next = updateSubtitleCard(cardsRef.current, cardId, patch);
        commitCards(next, true);
      }
      setTimingDrafts((prev) => {
        if (!prev[cardId]) return prev;
        const copy = { ...prev };
        delete copy[cardId];
        return copy;
      });
      setValidationError(null);
      return { ok: true };
    } catch (err) {
      setValidationError(err.message);
      return { ok: false, error: err.message };
    }
  }, [candidate, timingDrafts, commitCards]);

  // Expose synchronous draft flush so candidate switching and export commit active edits first
  useEffect(() => {
    if (!registerDraftFlush) return;
    const flushDrafts = () => {
      if (editingTextCardId) {
        const res = commitTextDraft();
        if (!res.ok) return res;
      }
      if (editingWord) {
        const res = commitWordDraft();
        if (!res.ok) return res;
      }
      const timingIds = Object.keys(timingDrafts);
      for (const cid of timingIds) {
        const res = commitTimingDraft(cid);
        if (!res.ok) return res;
      }
      return { ok: true };
    };
    registerDraftFlush(flushDrafts);
    return () => registerDraftFlush(null);
  }, [registerDraftFlush, editingTextCardId, editingWord, timingDrafts, commitTextDraft, commitWordDraft, commitTimingDraft]);

  if (!candidate) return null;

  const openAddForm = () => {
    const suggested = suggestManualCardBounds(
      cards,
      currentPlaySec,
      candidate.trim_start_sec,
      candidate.trim_end_sec,
      totalDurationSec
    );
    setAddStartStr(fmtSec(suggested.start_sec));
    setAddEndStr(fmtSec(suggested.end_sec));
    setAddText('');
    setValidationError(null);
    setIsAddOpen(true);
  };

  const handleCreateManualCard = (e) => {
    e.preventDefault();
    const sNum = Number(addStartStr);
    const eNum = Number(addEndStr);
    if (!Number.isFinite(sNum) || !Number.isFinite(eNum)) {
      setValidationError('Start and End times must be valid numbers in VOD seconds.');
      return;
    }
    try {
      const card = createManualSubtitleCard(
        { start_sec: sNum, end_sec: eNum, text: addText },
        cards
      );
      const next = insertSubtitleCardSorted(cards, card);
      commitCards(next, true);
      setIsAddOpen(false);
      setAddText('');
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleNudge = (cardId, field, deltaSec) => {
    try {
      const next = nudgeSubtitleCardTiming(cards, cardId, field, deltaSec);
      setTimingDrafts((prev) => {
        if (!prev[cardId]) return prev;
        const copy = { ...prev };
        delete copy[cardId];
        return copy;
      });
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleSetFromPlayhead = (cardId, field) => {
    try {
      const target = Math.max(0, Math.round(Number(currentPlaySec || 0) * 1000) / 1000);
      const next = updateSubtitleCard(cards, cardId, { [field]: target });
      setTimingDrafts((prev) => {
        if (!prev[cardId]) return prev;
        const copy = { ...prev };
        delete copy[cardId];
        return copy;
      });
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleSplit = (card, splitInfo) => {
    if (!splitInfo.canSplit) return;
    try {
      const next = splitSubtitleCard(cards, card.id, splitInfo.targetSec);
      setEditingTextCardId(null);
      setTimingDrafts({});
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleMergeNext = (cardId) => {
    try {
      const next = mergeSubtitleCards(cards, cardId);
      setEditingTextCardId(null);
      setTimingDrafts({});
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleResetSingleCard = (cardId) => {
    try {
      const next = resetSubtitleCardToAi(cards, cardId, candidate.speech_segments || []);
      if (editingTextCardId === cardId) {
        setEditingTextCardId(null);
        setTextDraft('');
      }
      setTimingDrafts((prev) => {
        if (!prev[cardId]) return prev;
        const copy = { ...prev };
        delete copy[cardId];
        return copy;
      });
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleDeleteCard = (cardId) => {
    try {
      const next = deleteSubtitleCard(cards, cardId);
      if (editingTextCardId === cardId) {
        setEditingTextCardId(null);
        setTextDraft('');
      }
      commitCards(next, true);
    } catch (err) {
      setValidationError(err.message);
    }
  };

  const handleRestoreAllAi = () => {
    if (aiDefaultCards.length === 0) return;
    setEditingTextCardId(null);
    setTextDraft('');
    setTimingDrafts({});
    commitCards(aiDefaultCards, false);
  };

  const hasAiSpeech = aiDefaultCards.length > 0;
  const saveStatusText =
    subtitleSaveState.status === 'SAVING'
      ? 'Saving...'
      : subtitleSaveState.status === 'SAVED'
      ? 'Saved'
      : subtitleSaveState.status === 'ERROR'
      ? 'Save Failed'
      : (candidate.has_custom_subtitles ? 'Custom Saved' : 'Synced');

  return (
    <div style={styles.wrapper}>
      {/* Editor Toolbar */}
      <div style={styles.toolbar}>
        <div style={styles.toolbarTopRow}>
          <div style={styles.playheadPill}>
            <Play size={16} aria-hidden="true" style={{ color: colors.accent }} />
            <span>Playhead: {fmtTimecode(currentPlaySec)} ({fmtSec(currentPlaySec)}s)</span>
          </div>
          <span
            style={{
              ...styles.saveBadge,
              ...(subtitleSaveState.status === 'ERROR'
                ? styles.saveBadgeError
                : subtitleSaveState.status === 'SAVING'
                ? styles.saveBadgeSaving
                : styles.saveBadgeSaved),
            }}
            role="status"
            aria-live="polite"
          >
            {saveStatusText}
          </span>
        </div>

        <div style={styles.toolbarActions}>
          <button
            type="button"
            style={styles.primaryActionBtn}
            onClick={() => (isAddOpen ? setIsAddOpen(false) : openAddForm())}
            aria-expanded={isAddOpen}
          >
            <Plus size={16} aria-hidden="true" />
            <span>{isAddOpen ? 'Close Add Form' : 'Add Card'}</span>
          </button>

          {hasAiSpeech && (
            <button
              type="button"
              style={styles.secondaryActionBtn}
              onClick={handleRestoreAllAi}
              disabled={!candidate.has_custom_subtitles}
              title={
                candidate.has_custom_subtitles
                  ? 'Restore all subtitle cards to original AI transcription'
                  : 'Subtitles already match AI defaults'
              }
            >
              <RotateCcw size={16} aria-hidden="true" />
              <span>Restore All AI</span>
            </button>
          )}
        </div>
      </div>

      {/* Persistence or Validation Error Alert */}
      {(validationError || subtitleSaveState.status === 'ERROR') && (
        <div style={styles.errorBanner} role="alert">
          <AlertCircle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>{validationError || subtitleSaveState.error || 'Subtitle validation or save error.'}</span>
          {validationError && (
            <button
              type="button"
              style={styles.dismissErrorBtn}
              onClick={() => setValidationError(null)}
              aria-label="Dismiss validation error"
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Collapsible Manual Card Creation Form */}
      {isAddOpen && (
        <form
          style={styles.addForm}
          onSubmit={handleCreateManualCard}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setIsAddOpen(false);
            }
          }}
        >
          <div style={styles.addFormHeader}>
            <span style={styles.addFormTitle}>New Subtitle Card (VOD Seconds)</span>
          </div>

          <div style={styles.addTimeGrid}>
            <div style={styles.fieldGroup}>
              <Label htmlFor="add-card-start" style={styles.fieldLabel}>Start (s)</Label>
              <div style={styles.inlineFieldRow}>
                <Input
                  id="add-card-start"
                  type="text"
                  inputMode="decimal"
                  style={styles.timeInput}
                  className="h-auto" 
                  value={addStartStr}
                  onChange={(e) => setAddStartStr(e.target.value)}
                />
                <button
                  type="button"
                  style={styles.miniBtn}
                  onClick={() => setAddStartStr(fmtSec(Math.max(0, currentPlaySec)))}
                  title="Use current playhead for start time"
                  aria-label="Use current playhead for new card start time"
                >
                  <Crosshair size={16} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div style={styles.fieldGroup}>
              <Label htmlFor="add-card-end" style={styles.fieldLabel}>End (s)</Label>
              <div style={styles.inlineFieldRow}>
                <Input
                  id="add-card-end"
                  type="text"
                  inputMode="decimal"
                  style={styles.timeInput}
                  className="h-auto" 
                  value={addEndStr}
                  onChange={(e) => setAddEndStr(e.target.value)}
                />
                <button
                  type="button"
                  style={styles.miniBtn}
                  onClick={() => setAddEndStr(fmtSec(Math.max(0, currentPlaySec)))}
                  title="Use current playhead for end time"
                  aria-label="Use current playhead for new card end time"
                >
                  <Crosshair size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          <div style={styles.fieldGroup}>
            <label htmlFor="add-card-text" style={styles.fieldLabel}>Subtitle Text</label>
            <textarea
              id="add-card-text"
              rows={2}
              style={styles.textArea}
              value={addText}
              onChange={(e) => setAddText(e.target.value)}
              placeholder="Enter spoken dialogue or manual caption..."
            />
          </div>

          <div style={styles.formButtons}>
            <button type="submit" style={styles.applyBtn}>
              <Check size={16} aria-hidden="true" />
              <span>Create Card</span>
            </button>
            <button
              type="button"
              style={styles.cancelSmallBtn}
              onClick={() => {
                setIsAddOpen(false);
                setValidationError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Empty States: Zero-Speech vs User Cleared */}
      {cards.length === 0 ? (
        <div style={styles.emptyBox}>
          <p style={styles.emptyHeadline}>
            {hasAiSpeech
              ? 'All subtitle cards were removed.'
              : 'Zero-speech clip: no detected speech.'}
          </p>
          <p style={styles.emptyDesc}>
            {hasAiSpeech
              ? 'An empty subtitle track will be preserved on save and render unless you add a card or restore AI defaults.'
              : 'You can add manual subtitle cards for sound effects, reactions, or narration at any playhead position.'}
          </p>
          <div style={styles.emptyActions}>
            {!isAddOpen && (
              <button type="button" style={styles.primaryActionBtn} onClick={openAddForm}>
                <Plus size={16} aria-hidden="true" />
                <span>Add Manual Subtitle</span>
              </button>
            )}
            {hasAiSpeech && (
              <button type="button" style={styles.secondaryActionBtn} onClick={handleRestoreAllAi}>
                <RotateCcw size={16} aria-hidden="true" />
                <span>Restore AI Cards</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <ul style={styles.cardList} aria-label="Chronological subtitle cards">
          {cards.map((card, idx) => {
            const isActiveCard = card.id === activeCardId;
            const isEditingText = editingTextCardId === card.id;
            const hasWords = Array.isArray(card.words) && card.words.length > 0;
            const aiMatch = aiCardMap.get(card.id) || null;
            const canResetToAi = Boolean(aiMatch && cardsDifferFromAi(card, aiMatch));
            const splitInfo = resolveSplitTargetSec(card, currentPlaySec);
            const canMergeNext = idx < cards.length - 1;
            const warnings = getSubtitleCardWarnings(card, candidate.trim_start_sec, candidate.trim_end_sec);
            const cardDraft = timingDrafts[card.id];
            const startInputVal = cardDraft && cardDraft.startStr !== undefined ? cardDraft.startStr : fmtSec(card.start_sec);
            const endInputVal = cardDraft && cardDraft.endStr !== undefined ? cardDraft.endStr : fmtSec(card.end_sec);

            return (
              <li
                key={card.id}
                style={{
                  ...styles.card,
                  ...(isActiveCard ? styles.activeCard : {}),
                }}
              >
                {/* Card Header: Seek button + Source + Live tag */}
                <div style={styles.cardHeader}>
                  <button
                    type="button"
                    style={styles.cardSeekBtn}
                    onClick={() => onSeek && onSeek(card.start_sec)}
                    title={`Seek to card start at ${fmtSec(card.start_sec)}s`}
                    aria-label={`Seek to subtitle card ${idx + 1} at ${fmtSec(card.start_sec)} seconds`}
                  >
                    <span style={styles.cardIndex}>#{idx + 1}</span>
                    <span style={styles.cardRange}>
                      {fmtTimecode(card.start_sec)} - {fmtTimecode(card.end_sec)}
                    </span>
                    <span style={styles.cardDuration}>
                      ({(card.end_sec - card.start_sec).toFixed(1)}s)
                    </span>
                  </button>

                  <div style={styles.badgeGroup}>
                    {isActiveCard && (
                      <span style={styles.liveBadge}>PLAYING</span>
                    )}
                    <span style={card.source === 'manual' ? styles.manualBadge : styles.aiBadge}>
                      {card.source === 'manual' ? 'MANUAL' : 'AI'}
                    </span>
                  </div>
                </div>

                {/* Non-blocking Warnings */}
                {warnings.length > 0 && (
                  <div style={styles.warningList}>
                    {warnings.map((w) => (
                      <div key={w.code} style={styles.warningRow}>
                        <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                        <span>{w.message}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Subtitle Content: Inline Text Editor OR Word-Synced Chips / Text Seek */}
                {isEditingText ? (
                  <div style={styles.inlineEditBox}>
                    <label htmlFor={`sub-text-${card.id}`} style={styles.fieldLabel}>
                      Edit Subtitle Text
                    </label>
                    <textarea
                      id={`sub-text-${card.id}`}
                      rows={2}
                      style={styles.textArea}
                      value={textDraft}
                      onChange={(e) => setTextDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          commitTextDraft();
                        } else if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditingTextCardId(null);
                          setTextDraft('');
                          setValidationError(null);
                        }
                      }}
                      autoFocus
                    />
                    {hasWords && (
                      <p style={styles.syncHint}>
                        Saving changed text removes old word timestamps and switches this card to card-level sync.
                      </p>
                    )}
                    <div style={styles.formButtons}>
                      <button
                        type="button"
                        style={styles.applyBtn}
                        onClick={commitTextDraft}
                      >
                        <Check size={16} aria-hidden="true" />
                        <span>Apply Text</span>
                      </button>
                      <button
                        type="button"
                        style={styles.cancelSmallBtn}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setEditingTextCardId(null);
                          setTextDraft('');
                          setValidationError(null);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : hasWords ? (
                  <div style={styles.wordStrip} aria-label="Word timestamps">
                    {card.words.map((w, wIdx) => {
                      const isActiveWord = isActiveCard && activeWordIndex === wIdx;
                      const wordEdit = card.word_edits && card.word_edits[wIdx];
                      if (editingWord && editingWord.cardId === card.id && editingWord.wordIndex === wIdx) {
                        return (
                          <input
                            key={`${card.id}-w-${wIdx}`}
                            data-testid="word-edit-input"
                            aria-label={`Edit word ${w.word}, timing preserved`}
                            style={{ ...styles.wordChip, width: `${Math.max(4, wordDraft.length + 2)}ch` }}
                            value={wordDraft}
                            autoFocus
                            onChange={(e) => setWordDraft(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onBlur={commitWordDraft}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') { e.preventDefault(); commitWordDraft(); }
                              else if (e.key === 'Escape') {
                                e.stopPropagation();
                                setEditingWord(null);
                                setWordDraft('');
                                setValidationError(null);
                              }
                            }}
                          />
                        );
                      }
                      return (
                        <button
                          key={`${card.id}-w-${wIdx}`}
                          type="button"
                          data-testid="word-chip"
                          data-word-edited={wordEdit ? 'true' : 'false'}
                          style={{
                            ...styles.wordChip,
                            ...(isActiveWord ? styles.activeWordChip : {}),
                            ...(wordEdit ? { textDecoration: 'underline dotted', textUnderlineOffset: 3 } : {}),
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (onSeek) onSeek(w.start_sec);
                            setEditingWord({ cardId: card.id, wordIndex: wIdx });
                            setWordDraft(w.word);
                          }}
                          title={`${fmtSec(w.start_sec)}s - ${fmtSec(w.end_sec)}s (click to seek and edit word, timing preserved)${wordEdit ? `, edited from "${wordEdit.original}"` : ''}`}
                          aria-label={`Edit word ${w.word} at ${fmtSec(w.start_sec)} seconds`}
                        >
                          {w.word}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div style={styles.segmentTextBlock}>
                    <button
                      type="button"
                      style={styles.textSeekBtn}
                      onClick={() => onSeek && onSeek(card.start_sec)}
                      title="Click to seek to subtitle start"
                    >
                      {card.text}
                    </button>
                    <span style={styles.syncHint}>Card sync only (no word timestamps)</span>
                  </div>
                )}

                {/* Timing Controls (VOD-Absolute Seconds) */}
                <div style={styles.timingGrid}>
                  <div style={styles.timingRow}>
                    <Label htmlFor={`sub-start-${card.id}`} style={styles.timingLabel}>Start (s)</Label>
                    <button
                      type="button"
                      style={styles.nudgeBtn}
                      onClick={() => handleNudge(card.id, 'start_sec', -0.1)}
                      aria-label={`Decrease card ${idx + 1} start time by 0.1 seconds`}
                    >
                      -0.1
                    </button>
                    <Input
                      id={`sub-start-${card.id}`}
                      type="text"
                      inputMode="decimal"
                      style={styles.timingInput}
                      className="h-auto" 
                      value={startInputVal}
                      onChange={(e) => {
                        const val = e.target.value;
                        setTimingDrafts((prev) => ({
                          ...prev,
                          [card.id]: { ...(prev[card.id] || {}), startStr: val },
                        }));
                      }}
                      onBlur={() => {
                        if (timingDrafts[card.id] && timingDrafts[card.id].startStr !== undefined) {
                          commitTimingDraft(card.id);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitTimingDraft(card.id);
                        }
                      }}
                    />
                    <button
                      type="button"
                      style={styles.nudgeBtn}
                      onClick={() => handleNudge(card.id, 'start_sec', 0.1)}
                      aria-label={`Increase card ${idx + 1} start time by 0.1 seconds`}
                    >
                      +0.1
                    </button>
                    <button
                      type="button"
                      style={styles.playheadBtn}
                      onClick={() => handleSetFromPlayhead(card.id, 'start_sec')}
                      title={`Set start to current playhead (${fmtSec(currentPlaySec)}s)`}
                      aria-label={`Set card ${idx + 1} start time to current playhead`}
                    >
                      @Play
                    </button>
                  </div>

                  <div style={styles.timingRow}>
                    <Label htmlFor={`sub-end-${card.id}`} style={styles.timingLabel}>End (s)</Label>
                    <button
                      type="button"
                      style={styles.nudgeBtn}
                      onClick={() => handleNudge(card.id, 'end_sec', -0.1)}
                      aria-label={`Decrease card ${idx + 1} end time by 0.1 seconds`}
                    >
                      -0.1
                    </button>
                    <Input
                      id={`sub-end-${card.id}`}
                      type="text"
                      inputMode="decimal"
                      style={styles.timingInput}
                      className="h-auto" 
                      value={endInputVal}
                      onChange={(e) => {
                        const val = e.target.value;
                        setTimingDrafts((prev) => ({
                          ...prev,
                          [card.id]: { ...(prev[card.id] || {}), endStr: val },
                        }));
                      }}
                      onBlur={() => {
                        if (timingDrafts[card.id] && timingDrafts[card.id].endStr !== undefined) {
                          commitTimingDraft(card.id);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitTimingDraft(card.id);
                        }
                      }}
                    />
                    <button
                      type="button"
                      style={styles.nudgeBtn}
                      onClick={() => handleNudge(card.id, 'end_sec', 0.1)}
                      aria-label={`Increase card ${idx + 1} end time by 0.1 seconds`}
                    >
                      +0.1
                    </button>
                    <button
                      type="button"
                      style={styles.playheadBtn}
                      onClick={() => handleSetFromPlayhead(card.id, 'end_sec')}
                      title={`Set end to current playhead (${fmtSec(currentPlaySec)}s)`}
                      aria-label={`Set card ${idx + 1} end time to current playhead`}
                    >
                      @Play
                    </button>
                  </div>
                </div>

                {/* Card Actions Row */}
                <div style={styles.cardActions}>
                  <button
                    type="button"
                    style={styles.cardActionBtn}
                    onClick={() => {
                      setEditingTextCardId(card.id);
                      setTextDraft(card.text);
                      setValidationError(null);
                    }}
                    aria-label={`Edit text of card ${idx + 1}`}
                  >
                    <Pencil size={16} aria-hidden="true" />
                    <span>Edit</span>
                  </button>

                  <button
                    type="button"
                    style={styles.cardActionBtn}
                    disabled={!splitInfo.canSplit}
                    onClick={() => handleSplit(card, splitInfo)}
                    title={
                      splitInfo.canSplit
                        ? (splitInfo.usesPlayhead
                          ? `Split card at current playhead (${fmtSec(splitInfo.targetSec)}s)`
                          : `Split card at midpoint (${fmtSec(splitInfo.targetSec)}s)`)
                        : splitInfo.reason
                    }
                    aria-label={`Split card ${idx + 1}`}
                  >
                    <Scissors size={16} aria-hidden="true" />
                    <span>{splitInfo.usesPlayhead ? `Split @ ${splitInfo.targetSec.toFixed(1)}s` : 'Split Mid'}</span>
                  </button>

                  <button
                    type="button"
                    style={styles.cardActionBtn}
                    disabled={!canMergeNext}
                    onClick={() => handleMergeNext(card.id)}
                    title={canMergeNext ? 'Merge this card with the next card' : 'No following card to merge'}
                    aria-label={`Merge card ${idx + 1} with next card`}
                  >
                    <Merge size={16} aria-hidden="true" />
                    <span>Merge</span>
                  </button>

                  {aiMatch && (
                    <button
                      type="button"
                      style={styles.cardActionBtn}
                      disabled={!canResetToAi}
                      onClick={() => handleResetSingleCard(card.id)}
                      title={
                        canResetToAi
                          ? 'Reset this card back to original AI timing and text'
                          : 'Card already matches original AI timing and text'
                      }
                      aria-label={`Reset card ${idx + 1} to original AI content`}
                    >
                      <RotateCcw size={16} aria-hidden="true" />
                      <span>Reset AI</span>
                    </button>
                  )}

                  <button
                    type="button"
                    style={styles.deleteBtn}
                    onClick={() => handleDeleteCard(card.id)}
                    title="Delete this subtitle card"
                    aria-label={`Delete card ${idx + 1}`}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const styles = {
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  toolbar: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    background: colors.surfaceRaised,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 6,
    padding: '8px 10px',
  },
  toolbarTopRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  playheadPill: {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    fontSize: 11,
    fontFamily: 'monospace',
    color: colors.text,
  },
  saveBadge: {
    fontSize: 10,
    fontWeight: 600,
    padding: '2px 6px',
    borderRadius: 4,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.textSubtle,
  },
  saveBadgeSaved: {
    color: colors.successSoft,
    background: colors.successSurface,
    borderColor: colors.successStrong,
  },
  saveBadgeSaving: {
    color: colors.accentSoft,
    background: colors.accentSurface,
    borderColor: colors.accentHover,
  },
  saveBadgeError: {
    color: colors.dangerSoft,
    background: colors.dangerSurface,
    borderColor: colors.dangerStrong,
  },
  toolbarActions: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  primaryActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: colors.accentHover,
    border: `1px solid ${colors.accent}`,
    color: colors.accentInk,
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
  },
  secondaryActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: colors.border,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    background: colors.dangerSurface,
    border: `1px solid ${colors.danger}`,
    color: colors.dangerSoft,
    padding: '7px 9px',
    borderRadius: 6,
    fontSize: 11,
    lineHeight: 1.35,
  },
  dismissErrorBtn: {
    marginLeft: 'auto',
    background: 'transparent',
    border: `1px solid ${colors.dangerStrong}`,
    color: colors.dangerSoft,
    borderRadius: 3,
    padding: 2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  },
  addForm: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.accent}`,
    borderRadius: 6,
    padding: 10,
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  addFormHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  addFormTitle: {
    fontSize: 11,
    fontWeight: 700,
    color: colors.text,
  },
  addTimeGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 8,
  },
  fieldGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  fieldLabel: {
    fontSize: 10,
    fontWeight: 600,
    color: colors.textSecondary,
  },
  inlineFieldRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
  },
  timeInput: {
    width: '100%',
    background: colors.background,
    border: `1px solid ${colors.textSubtle}`,
    borderRadius: 4,
    color: colors.text,
    padding: '4px 6px',
    fontSize: 11,
    fontFamily: 'monospace',
  },
  miniBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: colors.border,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    borderRadius: 4,
    padding: '4px 6px',
    cursor: 'pointer',
  },
  textArea: {
    width: '100%',
    background: colors.background,
    border: `1px solid ${colors.textSubtle}`,
    borderRadius: 4,
    color: colors.text,
    padding: '6px 8px',
    fontSize: 12,
    fontFamily: 'inherit',
    lineHeight: 1.4,
    resize: 'vertical',
  },
  formButtons: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
  },
  applyBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: colors.accentHover,
    border: `1px solid ${colors.accent}`,
    color: colors.accentInk,
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
  },
  cancelSmallBtn: {
    background: colors.border,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    padding: '4px 8px',
    borderRadius: 4,
    fontSize: 11,
    cursor: 'pointer',
  },
  emptyBox: {
    background: colors.surfaceRaised,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 6,
    padding: 14,
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  emptyHeadline: {
    fontSize: 12,
    fontWeight: 700,
    color: colors.text,
  },
  emptyDesc: {
    fontSize: 11,
    color: colors.textSecondary,
    lineHeight: 1.45,
  },
  emptyActions: {
    display: 'flex',
    gap: 6,
    flexWrap: 'wrap',
  },
  cardList: {
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  card: {
    background: colors.surfaceRaised,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.borderStrong,
    borderRadius: 6,
    padding: '8px 10px',
    display: 'flex',
    flexDirection: 'column',
    gap: 7,
    transition: 'border-color 0.12s ease, background 0.12s ease',
  },
  activeCard: {
    background: colors.surfaceTint,
    borderColor: colors.accent,
  },
  cardHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 6,
  },
  cardSeekBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    background: 'transparent',
    border: 'none',
    padding: 0,
    color: colors.accent,
    fontSize: 11,
    fontFamily: 'monospace',
    fontWeight: 600,
    cursor: 'pointer',
    textAlign: 'left',
  },
  cardIndex: {
    color: colors.text,
    fontWeight: 700,
  },
  cardRange: {
    color: colors.accent,
  },
  cardDuration: {
    color: colors.textSecondary,
    fontSize: 10,
  },
  badgeGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
  },
  liveBadge: {
    fontSize: 9,
    fontWeight: 700,
    color: colors.warningSoft,
    background: colors.surfaceSlate,
    border: `1px solid ${colors.warningSoft}`,
    padding: '1px 5px',
    borderRadius: 3,
  },
  aiBadge: {
    fontSize: 9,
    fontWeight: 700,
    color: colors.successSoft,
    background: colors.successSurface,
    border: `1px solid ${colors.successStrong}`,
    padding: '1px 5px',
    borderRadius: 3,
  },
  manualBadge: {
    fontSize: 9,
    fontWeight: 700,
    color: colors.warningSoft,
    background: colors.warningSurface,
    border: `1px solid ${colors.warningStrong}`,
    padding: '1px 5px',
    borderRadius: 3,
  },
  warningList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
  },
  warningRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    background: colors.warningSurface,
    border: `1px solid ${colors.warningStrong}`,
    color: colors.warningSoft,
    fontSize: 10,
    padding: '3px 6px',
    borderRadius: 4,
    lineHeight: 1.35,
  },
  wordStrip: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 4,
    alignItems: 'center',
  },
  wordChip: {
    background: colors.border,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.textSubtle,
    color: colors.text,
    borderRadius: 4,
    padding: '2px 6px',
    fontSize: 12,
    lineHeight: 1.3,
    cursor: 'pointer',
    transition: 'background 0.1s ease, border-color 0.1s ease',
  },
  activeWordChip: {
    background: colors.accentHover,
    borderColor: colors.warningSoft,
    color: colors.warningSoft,
    fontWeight: 700,
    textDecoration: 'underline',
  },
  segmentTextBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
  },
  textSeekBtn: {
    background: colors.surface,
    border: `1px solid ${colors.borderStrong}`,
    borderRadius: 4,
    color: colors.text,
    padding: '5px 7px',
    fontSize: 12,
    lineHeight: 1.4,
    textAlign: 'left',
    cursor: 'pointer',
  },
  syncHint: {
    fontSize: 10,
    color: colors.textSecondary,
  },
  inlineEditBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  timingGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    paddingTop: 2,
  },
  timingRow: {
    display: 'grid',
    gridTemplateColumns: '48px auto 1fr auto auto',
    alignItems: 'center',
    gap: 4,
  },
  timingLabel: {
    fontSize: 10,
    fontWeight: 600,
    color: colors.textSecondary,
  },
  nudgeBtn: {
    background: colors.border,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    borderRadius: 3,
    padding: '2px 5px',
    fontSize: 10,
    fontFamily: 'monospace',
    cursor: 'pointer',
  },
  timingInput: {
    width: '100%',
    minWidth: 52,
    background: colors.background,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    borderRadius: 3,
    padding: '2px 5px',
    fontSize: 11,
    fontFamily: 'monospace',
  },
  playheadBtn: {
    background: colors.accentSurface,
    border: `1px solid ${colors.accentHover}`,
    color: colors.accentSoft,
    borderRadius: 3,
    padding: '2px 6px',
    fontSize: 10,
    fontWeight: 600,
    cursor: 'pointer',
  },
  cardActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 4,
    paddingTop: 4,
    borderTop: `1px solid ${colors.border}`,
  },
  cardActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    background: colors.border,
    border: `1px solid ${colors.textSubtle}`,
    color: colors.text,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 10,
    fontWeight: 600,
    cursor: 'pointer',
  },
  deleteBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    marginLeft: 'auto',
    background: colors.dangerSurface,
    border: `1px solid ${colors.dangerStrong}`,
    color: colors.dangerSoft,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 10,
    fontWeight: 600,
    cursor: 'pointer',
  },
};
