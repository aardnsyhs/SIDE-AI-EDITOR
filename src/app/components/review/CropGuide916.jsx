import React, { useEffect, useRef, useState } from 'react';
import layoutConfig from '../../../../config/layout.json';
import typographyConfig from '../../../../config/typography.json';
import { colors } from '../../theme';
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
  showGuides = true,
  activeSubtitleCard = null,
}) {
  const cropWindowRef = useRef(null);
  const [cropHeightPx, setCropHeightPx] = useState(0);
  const [cropWidthPx, setCropWidthPx] = useState(0);
  // Crop drag state (2026-12-07): dragging the 9:16 window moves Crop X
  // directly. dragRef tracks the in-progress drag; justDraggedRef tells
  // the click handler a drag just ended, so the drag does not also fire
  // the viewport click-to-play. Plain clicks (under 4px of movement) are
  // not drags and fall through to the viewport click handler.
  const dragRef = useRef(null);
  const justDraggedRef = useRef(false);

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

  // Portrait width inside a 16:9 viewport: (9/16) / (16/9) = 81 / 256 = 31.640625%.
  const PORTRAIT_WIDTH_PCT = ((canvas.width / canvas.height) / (16 / 9)) * 100;
  const maxLeftPct = 100 - PORTRAIT_WIDTH_PCT;
  const leftPct = Math.max(0, Math.min(1.0, cropOffsetX)) * maxLeftPct;

  const topBandPct = (bands.top_blur.height / canvas.height) * 100;
  const centerBandPct = (bands.center_sharp.height / canvas.height) * 100;
  const bottomBandPct = (bands.bottom_blur.height / canvas.height) * 100;

  // Fallback scale ~0.16 handles pre-layout / SSR frames before ResizeObserver measures height.
  // The scale fits the 1080x1920 stage inside the crop window on BOTH axes.
  // Sizing from height alone assumed the crop is always exactly 9:16, but the
  // upper zone can flex-shrink the viewport in height (width stays 16:9), so
  // the crop is squeezed and a height-only scale left the stage narrower than
  // the crop. The stage is centred horizontally below, so the centred
  // subtitle and watermark no longer shift left by (cropWidth - stageWidth) / 2.
  const previewScale =
    cropWidthPx > 0 && cropHeightPx > 0
      ? Math.min(cropWidthPx / canvas.width, cropHeightPx / canvas.height)
      : 0.16;

  const subtitleText =
    activeSubtitleCard && typeof activeSubtitleCard.text === 'string'
      ? activeSubtitleCard.text.trim()
      : '';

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
    const viewportWidth =
      cropWindowRef.current?.parentElement?.getBoundingClientRect().width || 0;
    if (viewportWidth <= 0) return;
    dragRef.current = {
      startX: e.clientX,
      startOffset: cropOffsetX,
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
    const next =
      drag.startOffset +
      ((dx / drag.viewportWidth) * 100) / maxLeftPct;
    onChangeCropOffsetX(Math.max(0, Math.min(1, next)));
  };

  const endCropDrag = (e) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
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

      {/* Left shaded letterbox */}
      <div style={{ ...styles.shade, left: 0, width: `${leftPct}%` }} aria-hidden="true" />

      {/* 9:16 Crop Window (draggable: horizontal drag moves Crop X) */}
      <div
        ref={cropWindowRef}
        data-testid="crop-window-916"
        data-crop-drag="true"
        title="Drag to move the 9:16 crop (or use the Crop X slider)"
        onPointerDown={handleCropPointerDown}
        onPointerMove={handleCropPointerMove}
        onPointerUp={endCropDrag}
        onPointerCancel={endCropDrag}
        onLostPointerCapture={endCropDrag}
        onClick={handleCropClick}
        // The window contains text labels (band markers, subtitle,
        // watermark). Without this, the first drag selects that text, and
        // the next drag starting on the selection fires a native text
        // dragstart, which cancels the pointer stream mid-drag (verified
        // in Playwright: drag 2 died after one step with pointercancel).
        // userSelect none stops the selection from forming; onDragStart is
        // a second line of defence.
        onDragStart={(e) => e.preventDefault()}
        style={{
          ...styles.cropWindow,
          left: `${leftPct}%`,
          width: `${PORTRAIT_WIDTH_PCT}%`,
          pointerEvents: 'auto',
          cursor: 'ew-resize',
          touchAction: 'none',
          userSelect: 'none',
          WebkitUserSelect: 'none',
        }}
      >
        {showGuides && (
          <div style={styles.guidesWrapper} aria-hidden="true">
            <div style={{ ...styles.topBandGuide, height: `${topBandPct}%` }}>
              <span style={styles.bandLabel}>TOP BLUR ({bands.top_blur.height}px)</span>
            </div>

            <div style={{ ...styles.centerBandGuide, height: `${centerBandPct}%` }}>
              <span style={styles.centerLabel}>CENTER SHARP ({bands.center_sharp.height}px)</span>
            </div>

            <div style={{ ...styles.bottomBandGuide, height: `${bottomBandPct}%` }}>
              <span style={styles.bandLabel}>BOTTOM BLUR ({bands.bottom_blur.height}px)</span>
            </div>
          </div>
        )}

        {/* Virtual 1080x1920 stage scaled proportionally to preserve frozen brand coordinates */}
        <div
          data-testid="preview-stage-1080x1920"
          style={{
            position: 'absolute',
            top: 0,
            left: Math.max(0, (cropWidthPx - canvas.width * previewScale) / 2),
            width: canvas.width,
            height: canvas.height,
            transform: `scale(${previewScale})`,
            transformOrigin: 'top left',
            pointerEvents: 'none',
            zIndex: 3,
          }}
        >
          {showGuides && (
            <div
              data-testid="live-watermark-overlay"
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: wmCfg.anchor_y,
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

          {subtitleText.length > 0 && (
            <div
              data-testid="live-subtitle-overlay"
              role="region"
              aria-label="Live 9:16 subtitle preview"
              style={{
                position: 'absolute',
                top: subCfg.anchor_y,
                left: '50%',
                transform: 'translate(-50%, -50%)',
                maxWidth: effectiveMaxWidth,
                width: `${effectiveMaxWidth}px`,
                textAlign: subCfg.alignment,
                fontFamily: `'${subCfg.font_family}', sans-serif`,
                fontSize: subCfg.font_size_px,
                lineHeight: subCfg.line_height,
                color: subCfg.text_color,
                WebkitTextStroke: `${subCfg.stroke_width_px}px ${subCfg.stroke_color}`,
                paintOrder: 'stroke fill',
                filter: subtitleShadowFilter,
                textTransform: subCfg.casing === 'UPPERCASE' ? 'uppercase' : 'none',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'none',
              }}
            >
              {subtitleText}
            </div>
          )}
        </div>
      </div>

      {/* Right shaded letterbox */}
      <div
        aria-hidden="true"
        style={{
          ...styles.shade,
          left: `${leftPct + PORTRAIT_WIDTH_PCT}%`,
          right: 0,
          width: 'auto',
        }}
      />
    </div>
  );
}

const styles = {
  overlayContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    pointerEvents: 'none',
    overflow: 'hidden',
  },
  shade: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    background: 'rgba(0, 0, 0, 0.55)',
    backdropFilter: 'blur(2px)',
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
    overflow: 'hidden',
  },
  guidesWrapper: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    display: 'flex',
    flexDirection: 'column',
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
  },
  bottomBandGuide: {
    background: 'rgba(255, 255, 255, 0.04)',
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingBottom: 6,
  },
};
