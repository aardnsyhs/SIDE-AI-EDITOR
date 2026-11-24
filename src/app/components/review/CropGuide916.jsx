import React from 'react';

/**
 * 9:16 Portrait Framing Guide Overlay for 16:9 Source Footage.
 * Renders the deterministic 3-band vertical layout according to PRD.md:
 * - Top blur band: 460px (23.96%)
 * - Center sharp band: 1000px (52.08%)
 * - Bottom blur band: 460px (23.96%)
 * - Watermark anchor: Y=428 (22.29%)
 * - Subtitle anchor: Y=1562 (81.35%)
 */
export default function CropGuide916({
  cropOffsetX = 0.5,
  onChangeCropOffsetX,
  showOverlay = true,
  showGuides = true,
}) {
  if (!showOverlay) return null;

  // Portrait width percentage inside a 16:9 container:
  // (9/16) / (16/9) = 81 / 256 ≈ 31.6406%
  const PORTRAIT_WIDTH_PCT = 31.6406;
  const maxLeftPct = 100 - PORTRAIT_WIDTH_PCT;
  const leftPct = Math.max(0, Math.min(1.0, cropOffsetX)) * maxLeftPct;

  return (
    <div style={styles.overlayContainer} aria-hidden="true">
      {/* Left shaded letterbox */}
      <div style={{ ...styles.shade, left: 0, width: `${leftPct}%` }} />

      {/* 9:16 Crop Window */}
      <div
        style={{
          ...styles.cropWindow,
          left: `${leftPct}%`,
          width: `${PORTRAIT_WIDTH_PCT}%`,
        }}
      >
        {showGuides && (
          <>
            {/* Top Blur Band Guide (0 to 23.96%) */}
            <div style={styles.topBandGuide}>
              <span style={styles.bandLabel}>TOP BLUR (460px)</span>
            </div>

            {/* Watermark Anchor Marker (Y = 428 / 1920 ≈ 22.29%) */}
            <div style={styles.watermarkMarker}>
              <div style={styles.watermarkBox}>
                <span style={styles.watermarkText}>[ SIDE ] • oX</span>
              </div>
            </div>

            {/* Center Sharp Band Guide (23.96% to 76.04%) */}
            <div style={styles.centerBandGuide}>
              <span style={styles.centerLabel}>CENTER SHARP (1000px)</span>
            </div>

            {/* Subtitle Anchor Marker (Y = 1562 / 1920 ≈ 81.35%) */}
            <div style={styles.subtitleMarker}>
              <div style={styles.subtitleBox}>
                <span style={styles.subtitleText}>SAMPLE SUBTITLE</span>
              </div>
            </div>

            {/* Bottom Blur Band Guide (76.04% to 100%) */}
            <div style={styles.bottomBandGuide}>
              <span style={styles.bandLabel}>BOTTOM BLUR (460px)</span>
            </div>
          </>
        )}
      </div>

      {/* Right shaded letterbox */}
      <div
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
    borderLeft: '2px solid rgba(56, 189, 248, 0.8)',
    borderRight: '2px solid rgba(56, 189, 248, 0.8)',
    boxShadow: '0 0 20px rgba(0, 0, 0, 0.8)',
    display: 'flex',
    flexDirection: 'column',
  },
  topBandGuide: {
    height: '23.96%',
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
  watermarkMarker: {
    position: 'absolute',
    top: '22.29%',
    left: '50%',
    transform: 'translate(-50%, -50%)',
    zIndex: 3,
  },
  watermarkBox: {
    background: 'rgba(0, 0, 0, 0.75)',
    border: '1px solid rgba(255, 255, 255, 0.6)',
    borderRadius: 3,
    padding: '2px 6px',
    whiteSpace: 'nowrap',
  },
  watermarkText: {
    fontFamily: 'sans-serif',
    fontWeight: 700,
    fontSize: 10,
    color: '#ffffff',
  },
  centerBandGuide: {
    height: '52.08%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderBottom: '1px dashed rgba(255, 255, 255, 0.35)',
  },
  centerLabel: {
    fontSize: 10,
    fontFamily: 'monospace',
    color: 'rgba(56, 189, 248, 0.8)',
    letterSpacing: '0.06em',
    fontWeight: 600,
  },
  subtitleMarker: {
    position: 'absolute',
    top: '81.35%',
    left: '50%',
    transform: 'translate(-50%, -50%)',
    zIndex: 3,
    width: '85%',
    display: 'flex',
    justifyContent: 'center',
  },
  subtitleBox: {
    background: 'rgba(0, 0, 0, 0.85)',
    border: '1px solid #facc15',
    borderRadius: 3,
    padding: '3px 8px',
    textAlign: 'center',
  },
  subtitleText: {
    fontFamily: 'Impact, sans-serif',
    fontSize: 11,
    letterSpacing: '0.05em',
    color: '#ffffff',
    textShadow: '1px 1px 0 #000, -1px -1px 0 #000',
  },
  bottomBandGuide: {
    height: '23.96%',
    background: 'rgba(255, 255, 255, 0.04)',
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingBottom: 6,
  },
};
