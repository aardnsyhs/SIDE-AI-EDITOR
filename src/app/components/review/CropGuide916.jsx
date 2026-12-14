import React, { useEffect, useRef, useState } from 'react';
import layoutConfig from '../../../../config/layout.json';
import typographyConfig from '../../../../config/typography.json';
import { colors } from '../../theme';
import { HOOK_KINETIC, hookWordKineticState } from '../../../../shared/subtitleUtils';
import bungeeRegularUrl from '../../../../assets/fonts/Bungee-Regular.ttf';
import montserratBoldUrl from '../../../../assets/fonts/Montserrat-Bold.ttf';

/**
 * 9:16 Portrait Framing Guide & Live Subtitle Preview Overlay for 16:9 Source Footage.
 * Derives canvas geometry, 3-band bounds, watermark, and subtitle typography directly
 * from config/layout.json and config/typography.json without duplicating constants.
 */
export default function CropGuide916({
  cropOffsetX = 0.5,
  onChangeCropOffsetX,
  showOverlay = true,
  // Band guides (dashed separators + TOP BLUR / CENTER SHARP /
  // BOTTOM BLUR labels) are opt-in: they are calibration aids, not
  // part of the rendered clip, so they stay off until the user
  // explicitly enables them in MasterPlayer. The watermark is part
  // of the render preview and is gated separately; the subtitle
  // overlay is independent of both.
  showGuides = false,
  showWatermark = true,
  previewMode = 'composition',
  isContextSegment = false,
  isHookSegment = false,
  hookText = '',
  hookElapsedSec = 0,
  subtitleStyle = null,
  activeSubtitleCard = null,
  activeWordIndex = -1,
}) {
  const cropWindowRef = useRef(null);
  const [, setCropHeightPx] = useState(0);
  const [cropWidthPx, setCropWidthPx] = useState(0);
  // Crop drag state (2026-12-07): dragging the 9:16 window moves Crop X
  // directly. dragRef tracks the in-progress drag; justDraggedRef tells
  // the click handler a drag just ended, so the drag does not also fire
  // the viewport click-to-play. Plain clicks (under 4px of movement) are
  // not drags and fall through to the viewport click handler.
  const dragRef = useRef(null);
  const justDraggedRef = useRef(false);
  // UIUX P1: readout saat drag crop/subtitle anchor terlihat.
  const [cropDragPct, setCropDragPct] = useState(null);

  useEffect(() => {
    const el = cropWindowRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect && rect.height > 0) {
        setCropHeightPx(rect.height);
        if (rect.width > 0) setCropWidthPx(rect.width);
      }
    };

    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateSize);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [showOverlay]);

  if (!showOverlay) return null;

  const { canvas, bands } = layoutConfig;
  const subCfg = typographyConfig.subtitles;
  const wmCfg = typographyConfig.watermark;

  // Full 9:16 WYSIWYG composition: the preview viewport renders the entire
  // 1080x1920 composition (top blur 460px, center sharp 1000px, bottom blur 460px),
  // so stageTopPx is 0 and watermark (y=428) + subtitle (y=1562) project directly
  // inside the visible 9:16 viewport at their exact export coordinates.
  const sourceWidthRatio =
    bands.center_sharp.source_width_ratio ||
    (bands.center_sharp.width / bands.center_sharp.height) / (16 / 9);
  const portraitWidthPct = sourceWidthRatio * 100;
  const maxLeftPct = Math.max(1, 100 - portraitWidthPct);
  const maxPanRatio = Math.max(0.01, 1 / sourceWidthRatio - 1);
  const safeCropOffsetX =
    typeof cropOffsetX === 'number' && Number.isFinite(cropOffsetX)
      ? Math.max(0, Math.min(1, cropOffsetX))
      : 0.5;
  const isFootageMode = previewMode === 'footage';
  const leftPct = isFootageMode ? safeCropOffsetX * maxLeftPct : 0;

  const topBandPct = (bands.top_blur.height / canvas.height) * 100;
  const centerBandTopPct = (bands.center_sharp.y_start / canvas.height) * 100;
  const centerBandPct = (bands.center_sharp.height / canvas.height) * 100;
  const bottomBandTopPct = (bands.bottom_blur.y_start / canvas.height) * 100;
  const bottomBandPct = (bands.bottom_blur.height / canvas.height) * 100;

  const previewScale = cropWidthPx > 0 ? cropWidthPx / canvas.width : 0.16;
  const stageTopPx = isFootageMode ? -bands.center_sharp.y_start * previewScale : 0;
  const effectiveWatermarkTop = isFootageMode ? bands.center_sharp.y_start + 36 : wmCfg.anchor_y;
  const customFontSize =
    subtitleStyle && typeof subtitleStyle.fontSizePx === 'number' && Number.isFinite(subtitleStyle.fontSizePx)
      ? Math.max(36, Math.min(96, subtitleStyle.fontSizePx))
      : subCfg.font_size_px;
  const customTextColor =
    subtitleStyle && typeof subtitleStyle.textColor === 'string' && subtitleStyle.textColor.startsWith('#')
      ? subtitleStyle.textColor
      : subCfg.text_color;
  const customAnchorY =
    subtitleStyle && typeof subtitleStyle.anchorY === 'number' && Number.isFinite(subtitleStyle.anchorY)
      ? Math.max(1200, Math.min(1800, subtitleStyle.anchorY))
      : subCfg.anchor_y;
  const effectiveSubtitleTop = isFootageMode ? bands.center_sharp.y_end - 110 : customAnchorY;

  const subtitleText =
    activeSubtitleCard && typeof activeSubtitleCard.text === 'string'
      ? activeSubtitleCard.text.trim()
      : '';

  // Word-by-word karaoke highlight (preview only; the rendered clip
  // keeps the frozen whole-card typography). Only when the card's
  // word timings line up 1:1 with the displayed text tokens: a
  // mismatch (edited text, placeholder words) falls back to the
  // plain whole card rather than highlighting the wrong word or
  // changing the displayed text. Colour is the only difference
  // between word states, so line breaks and layout never shift.
  const subtitleTokens = subtitleText ? subtitleText.split(/\s+/) : [];
  const timedWords =
    activeSubtitleCard && Array.isArray(activeSubtitleCard.words)
      ? activeSubtitleCard.words
      : null;
  const hasWordSync =
    timedWords !== null &&
    timedWords.length === subtitleTokens.length &&
    timedWords.length > 0 &&
    timedWords.every(
      (w, i) =>
        w &&
        typeof w.word === 'string' &&
        w.word.trim().toLowerCase() === subtitleTokens[i].toLowerCase(),
    ) &&
    Number.isInteger(activeWordIndex) &&
    activeWordIndex >= 0 &&
    activeWordIndex < subtitleTokens.length;

  const subtitleShadowFilter = subCfg.shadow && subCfg.shadow.enabled
    ? `drop-shadow(${subCfg.shadow.offset_x_px}px ${subCfg.shadow.offset_y_px}px ${subCfg.shadow.blur_px}px ${subCfg.shadow.color})`
    : 'none';

  const watermarkShadow = wmCfg.shadow && wmCfg.shadow.enabled
    ? '0px 1px 3px rgba(0, 0, 0, 0.6)'
    : 'none';

  const subtitleSafeWidth = canvas.width - (2 * subCfg.safe_margin_x_px);
  const effectiveMaxWidth = Math.min(subCfg.max_width_px, subtitleSafeWidth);

  // Drag the crop window horizontally to change Crop X. The window's left
  // edge is leftPct = cropOffsetX * maxLeftPct of the viewport width, so a
  // horizontal pointer move maps back through the same formula the slider
  // uses. Pointer capture keeps the drag alive outside the window; the
  // pointerdown default is deliberately NOT prevented, because cancelling
  // pointerdown would also cancel the click a plain (non-drag) press
  // needs to reach the viewport click-to-play handler.
  const handleCropPointerDown = (e) => {
    if (!onChangeCropOffsetX) return;
    if (e.button !== undefined && e.button !== 0) return;
    const viewportWidth = isFootageMode
      ? (cropWindowRef.current?.parentElement?.getBoundingClientRect().width || 0)
      : (cropWindowRef.current?.getBoundingClientRect().width || 0);
    if (viewportWidth <= 0) return;
    dragRef.current = {
      startX: e.clientX,
      startOffset: safeCropOffsetX,
      viewportWidth,
      moved: false,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleCropPointerMove = (e) => {
    const drag = dragRef.current;
    if (!drag || !onChangeCropOffsetX) return;
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) > 4) drag.moved = true;
    if (!drag.moved) return;
    const next = isFootageMode
      ? drag.startOffset + ((dx / drag.viewportWidth) * 100) / maxLeftPct
      : drag.startOffset + dx / (drag.viewportWidth * maxPanRatio);
    const clamped = Math.max(0, Math.min(1, next));
    setCropDragPct(Math.round(clamped * 100));
    onChangeCropOffsetX(clamped);
  };

  const endCropDrag = (e) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setCropDragPct(null);
    justDraggedRef.current = drag.moved;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleCropClick = (e) => {
    if (justDraggedRef.current) {
      justDraggedRef.current = false;
      e.stopPropagation();
    }
  };

  return (
    <div style={styles.overlayContainer}>
      <style>
        {`
          @font-face {
            font-family: '${subCfg.font_family}';
            src: url('${bungeeRegularUrl}') format('truetype');
            font-weight: normal;
            font-style: normal;
          }
          @font-face {
            font-family: '${wmCfg.font_family}';
            src: url('${montserratBoldUrl}') format('truetype');
            font-weight: ${wmCfg.font_weight};
            font-style: normal;
          }
        `}
      </style>

      {isFootageMode && (
        <div style={{ ...styles.shade, left: 0, width: `${leftPct}%` }} aria-hidden="true" />
      )}

      {/* 9:16 Composition / Crop Window (draggable horizontally to pan Crop X) */}
      <div
        ref={cropWindowRef}
        data-testid="crop-window-916"
        data-crop-drag="true"
        data-preview-mode={previewMode}
        title="Seret untuk geser crop 9:16 (atau pakai slider Crop X)"
        onPointerDown={handleCropPointerDown}
        onPointerMove={handleCropPointerMove}
        onPointerUp={endCropDrag}
        onPointerCancel={endCropDrag}
        onLostPointerCapture={endCropDrag}
        onClick={handleCropClick}
        onDragStart={(e) => e.preventDefault()}
        style={{
          ...styles.cropWindow,
          left: `${leftPct}%`,
          width: isFootageMode ? `${portraitWidthPct}%` : '100%',
          pointerEvents: 'auto',
          cursor: 'ew-resize',
          touchAction: 'none',
          userSelect: 'none',
          WebkitUserSelect: 'none',
        }}
      >
        <span aria-hidden="true" style={{ ...styles.cropHandle, left: 0 }} />
        <span aria-hidden="true" style={{ ...styles.cropHandle, right: 0 }} />
        {cropDragPct !== null && (
          <span data-testid="crop-drag-readout" role="status" style={styles.cropReadout}>
            Crop X {cropDragPct}%
          </span>
        )}
        {showGuides && (
          <div style={styles.guidesWrapper} aria-hidden="true">
            <div
              style={{
                ...styles.topBandGuide,
                position: 'absolute',
                left: 0,
                right: 0,
                top: 0,
                height: `${topBandPct}%`,
              }}
            >
              <span style={styles.bandLabel}>TOP MATTE ({bands.top_blur.height}px)</span>
            </div>

            <div
              style={{
                ...styles.centerBandGuide,
                position: 'absolute',
                left: 0,
                right: 0,
                top: `${centerBandTopPct}%`,
                height: `${centerBandPct}%`,
              }}
            >
              <span style={styles.centerLabel}>CENTER SHARP ({bands.center_sharp.height}px)</span>
            </div>

            <div
              style={{
                ...styles.bottomBandGuide,
                position: 'absolute',
                left: 0,
                right: 0,
                top: `${bottomBandTopPct}%`,
                height: `${bottomBandPct}%`,
              }}
            >
              <span style={styles.bandLabel}>BOTTOM MATTE ({bands.bottom_blur.height}px)</span>
            </div>
          </div>
        )}

        {/* Virtual 1080x1920 stage scaled proportionally to preserve frozen brand coordinates */}
        <div
          data-testid="preview-stage-1080x1920"
          style={{
            position: 'absolute',
            top: stageTopPx,
            left: 0,
            width: canvas.width,
            height: canvas.height,
            transform: `scale(${previewScale})`,
            transformOrigin: 'top left',
            pointerEvents: 'none',
            zIndex: 3,
          }}
        >
          {isContextSegment && (
            <div
              data-testid="preview-context-badge"
              aria-label="Context lead-in segment"
              style={{
                position: 'absolute',
                top: 32,
                left: 32,
                padding: '10px 22px',
                borderRadius: 12,
                background: 'rgba(245, 158, 11, 0.92)',
                color: '#09090b',
                fontFamily: `'${wmCfg.font_family}', sans-serif`,
                fontWeight: 700,
                fontSize: 28,
                letterSpacing: '0.08em',
                userSelect: 'none',
              }}
            >
              KONTEKS
            </div>
          )}

          {isHookSegment && typeof hookText === 'string' && hookText.trim().length > 0 && (
            <div
              data-testid="preview-hook-overlay"
              role="region"
              aria-label={`Preview hook: ${hookText.trim()}`}
              style={{
                position: 'absolute',
                top: '50%',
                left: '50%',
                transform: 'translate(-50%, -50%)',
                maxWidth: effectiveMaxWidth,
                width: `${effectiveMaxWidth}px`,
                textAlign: 'center',
                fontFamily: `'${subCfg.font_family}', sans-serif`,
                fontSize: 64,
                lineHeight: 1.12,
                color: '#FFFFFF',
                // No outline/stroke on the hook (Mazino 2026-12-14):
                // matches subtitle style (stroke_width_px 0), soft
                // shadow only. ASS hook must likewise emit no border.
                WebkitTextStroke: '0px transparent',
                textShadow: '0px 4px 14px rgba(0, 0, 0, 0.55)',
                filter: subtitleShadowFilter,
                textTransform: 'uppercase',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'none',
              }}
            >
              {hookText.trim().split(/\s+/).filter(Boolean).map((word, wordIdx) => {
                const state = hookWordKineticState(wordIdx, hookElapsedSec, HOOK_KINETIC);
                return (
                  <React.Fragment key={`${wordIdx}-${word}`}>
                    {wordIdx > 0 ? ' ' : ''}
                    <span
                      data-testid="preview-hook-word"
                      data-visible={state.visible ? 'true' : 'false'}
                      style={{
                        display: 'inline-block',
                        opacity: state.opacity,
                        transform: `translateY(${state.translateYPx}px) scale(${state.scale})`,
                      }}
                    >
                      {word}
                    </span>
                  </React.Fragment>
                );
              })}
            </div>
          )}

          {showWatermark && (
            <div
              data-testid="live-watermark-overlay"
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: effectiveWatermarkTop,
                left: '50%',
                transform: 'translate(-50%, -50%)',
                color: wmCfg.text_color,
                fontFamily: `'${wmCfg.font_family}', sans-serif`,
                fontWeight: wmCfg.font_weight,
                fontSize: wmCfg.font_size_px,
                letterSpacing: '0.08em',
                whiteSpace: 'nowrap',
                userSelect: 'none',
                textShadow: watermarkShadow,
              }}
            >
              {wmCfg.text}
            </div>
          )}

          {!isHookSegment && subtitleText.length > 0 && (
            <div
              data-testid="live-subtitle-overlay"
              data-active-word-index={hasWordSync ? activeWordIndex : -1}
              role="region"
              aria-label={`Preview subtitle 9:16 langsung: ${subtitleText}`}
              style={{
                position: 'absolute',
                top: effectiveSubtitleTop,
                left: '50%',
                transform: 'translate(-50%, -50%)',
                maxWidth: effectiveMaxWidth,
                width: `${effectiveMaxWidth}px`,
                textAlign: subCfg.alignment,
                fontFamily: `'${subCfg.font_family}', sans-serif`,
                fontSize: customFontSize,
                lineHeight: subCfg.line_height,
                color: customTextColor,
                WebkitTextStroke: `${subCfg.stroke_width_px}px ${subCfg.stroke_color}`,
                paintOrder: 'stroke fill',
                filter: subtitleShadowFilter,
                textTransform: subCfg.casing === 'UPPERCASE' ? 'uppercase' : 'none',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'none',
              }}
            >
              {hasWordSync ? (
                <span aria-hidden="true">
                  {subtitleTokens.map((token, tokenIndex) => {
                    const unspokenMode = (subtitleStyle && subtitleStyle.unspokenMode) || 'dimmed';
                    const isUnspoken = tokenIndex > activeWordIndex;
                    const wordOpacity =
                      isUnspoken && unspokenMode === 'reveal'
                        ? 0
                        : isUnspoken && unspokenMode === 'dimmed'
                          ? 0.75
                          : 1;
                    const wordState = isUnspoken ? unspokenMode : tokenIndex === activeWordIndex ? 'active' : 'spoken';
                    return (
                      <React.Fragment key={`${tokenIndex}-${token}`}>
                        {tokenIndex > 0 ? ' ' : ''}
                        <span
                          data-testid={
                            tokenIndex === activeWordIndex
                              ? 'live-subtitle-active-word'
                              : undefined
                          }
                          data-word-state={wordState}
                          style={
                            tokenIndex === activeWordIndex
                              ? {
                                  // UIUX P1: pill gelap + kuning terang,
                                  // kontras tinggi di atas footage terang.
                                  // Preview-only; render tetap whole-card.
                                  color: typographyConfig.mode1_bumbu.active_word_color,
                                  background: 'rgba(0, 0, 0, 0.88)',
                                  borderRadius: '0.18em',
                                  padding: '0 0.14em',
                                  margin: '0 -0.14em',
                                  boxShadow: '0 0 0 0.04em rgba(0,0,0,0.88)',
                                  display: 'inline-block',
                                  transform: 'scale(1.06)',
                                  opacity: 1,
                                }
                              : { color: customTextColor, opacity: wordOpacity }
                          }
                        >
                          {token}
                        </span>
                      </React.Fragment>
                    );
                  })}
                </span>
              ) : (
                subtitleText
              )}
            </div>
          )}
        </div>
      </div>
      {isFootageMode && (
        <div
          aria-hidden="true"
          style={{
            ...styles.shade,
            left: `${leftPct + portraitWidthPct}%`,
            right: 0,
            width: 'auto',
          }}
        />
      )}
    </div>
  );
}

const styles = {
  cropHandle: {
    position: 'absolute',
    top: '50%',
    transform: 'translateY(-50%)',
    width: 6,
    height: 56,
    borderRadius: 3,
    background: 'rgba(56, 189, 248, 0.9)',
    boxShadow: '0 0 0 1px rgba(0,0,0,0.6)',
    pointerEvents: 'none',
    zIndex: 4,
  },
  cropReadout: {
    position: 'absolute',
    top: 10,
    left: '50%',
    transform: 'translateX(-50%)',
    background: '#facc15',
    color: '#111827',
    fontFamily: 'monospace',
    fontWeight: 700,
    fontSize: 12,
    borderRadius: 4,
    padding: '2px 8px',
    pointerEvents: 'none',
    zIndex: 5,
    whiteSpace: 'nowrap',
  },
  overlayContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    pointerEvents: 'none',
    overflow: 'visible',
  },
  shade: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    background: 'rgba(0, 0, 0, 0.55)',
  },
  cropWindow: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    // Thinner guide lines (2026-12-07): 1px at 0.55 reads as a guide,
    // not a frame, on the 150% DPI Windows screen. Geometry unchanged.
    borderLeft: `1px solid ${colors.skyBorder}`,
    borderRight: `1px solid ${colors.skyBorder}`,
    boxShadow: '0 0 20px rgba(0, 0, 0, 0.8)',
    overflow: 'visible',
  },
  guidesWrapper: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'visible',
  },
  topBandGuide: {
    borderBottom: '1px dashed rgba(255, 255, 255, 0.35)',
    background: 'rgba(255, 255, 255, 0.04)',
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'center',
    paddingTop: 6,
  },
  bandLabel: {
    fontSize: 9,
    fontFamily: 'monospace',
    color: 'rgba(255, 255, 255, 0.6)',
    letterSpacing: '0.05em',
    maxWidth: 'calc(100% - 8px)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'center',
  },
  centerBandGuide: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderBottom: '1px dashed rgba(255, 255, 255, 0.35)',
  },
  centerLabel: {
    fontSize: 10,
    fontFamily: 'monospace',
    color: colors.skyBorder,
    letterSpacing: '0.06em',
    fontWeight: 600,
    maxWidth: 'calc(100% - 8px)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'center',
  },
  bottomBandGuide: {
    background: 'rgba(255, 255, 255, 0.04)',
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingBottom: 6,
  },
};
