/**
 * SIDE AI VIDEO EDITOR — Phase 3: Remotion Specimen Composition
 * 
 * Purpose: Isolated Remotion React composition for rendering controlled font, stroke, shadow, and blur variations.
 * Used for calibration dataset generation (TASK-SPEC-01/02/03).
 * 
 * Acceptance Criteria:
 * - Renders isolated text components with exact CSS prop control.
 * - Supports parameterized typography (Montserrat 600–800, 36–40px; Bungee stroke 3–7px, shadow offsets 0–8px).
 * - Supports blur variations (sigma 8–20).
 * - Generates PNG specimens with accompanying JSON ground-truth parameter manifests.
 */

import React from "react";
import { AbsoluteFill } from "remotion";
import { staticFile } from "remotion";

// Single Source of Truth: Consume authoritative config
import layoutConfig from "../../config/layout.json";
import typographyConfig from "../../config/typography.json";

// Specimen parameter interfaces
export interface MontserratSpecimenParams {
  fontWeight: 600 | 700 | 800;
  fontSizePx: number; // 36–40
  text: string;
  color: string;
  opacity: number;
  backgroundColor?: string;
}

export interface BungeeSpecimenParams {
  fontSizePx: number; // 54 (baseline), but allow 50–60 for calibration
  strokeWidthPx: number; // 3–7
  shadowOffsetX: number; // 0–8
  shadowOffsetY: number; // 0–8
  shadowBlurPx: number; // 0–8
  text: string;
  color: string;
  backgroundColor?: string;
  paintOrder?: string;
}

export interface BlurSpecimenParams {
  sigma: number; // 8–20
  brightnessOffset: number; // -0.1 to 0.1
}

export interface SpecimenGridProps {
  // Montserrat watermark parameters
  montserrat?: MontserratSpecimenParams;
  // Bungee subtitle parameters
  bungee?: BungeeSpecimenParams;
  // Background blur parameters
  blur?: BlurSpecimenParams;
  // Grid layout
  cellWidth?: number;
  cellHeight?: number;
  // For standalone rendering (no video background)
  standalone?: boolean;
}

// Default specimen parameters (baseline from authoritative config)
const DEFAULT_MONTSERRAT: MontserratSpecimenParams = {
  fontWeight: 700,
  fontSizePx: typographyConfig.watermark.font_size_px,
  text: typographyConfig.watermark.text,
  color: "#FFFFFF",
  opacity: typographyConfig.watermark.opacity,
};

const DEFAULT_BUNGEE: BungeeSpecimenParams = {
  fontSizePx: typographyConfig.subtitles.font_size_px,
  strokeWidthPx: typographyConfig.subtitles.stroke_width_px,
  shadowOffsetX: typographyConfig.subtitles.shadow?.offset_x_px ?? 3,
  shadowOffsetY: typographyConfig.subtitles.shadow?.offset_y_px ?? 3,
  shadowBlurPx: typographyConfig.subtitles.shadow?.blur_px ?? 4,
  text: "MENGKUDETA NEGARA INI",
  color: "#FFFFFF",
};

const DEFAULT_BLUR: BlurSpecimenParams = {
  sigma: layoutConfig.bands.top_blur.blur_sigma,
  brightnessOffset: layoutConfig.bands.top_blur.brightness_offset,
};

// Font loading styles (injected once)
const GlobalFontStyles: React.FC = () => (
  <>
    <style>
      {`
        @font-face {
          font-family: 'Montserrat';
          src: url('${staticFile("fonts/Montserrat-Bold.ttf")}') format('truetype');
          font-weight: 700;
          font-style: normal;
        }
        @font-face {
          font-family: 'Bungee RG';
          src: url('${staticFile("fonts/Bungee-Regular.ttf")}') format('truetype');
          font-weight: normal;
          font-style: normal;
        }
      `}
    </style>
  </>
);

// Individual Montserrat specimen cell
export const MontserratSpecimen: React.FC<{
  params: MontserratSpecimenParams;
  x: number;
  y: number;
  width: number;
  height: number;
}> = ({ params, x, y, width, height }) => {
  const { fontWeight, fontSizePx, text, color, opacity } = params;
  
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: width,
        height: height,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: params.backgroundColor || "#2A2A2A",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          color: color,
          fontFamily: "'Montserrat', sans-serif",
          fontWeight: fontWeight,
          fontSize: fontSizePx,
          letterSpacing: "0.08em",
          whiteSpace: "nowrap",
          opacity: opacity,
          textShadow: "none",
        }}
      >
        {text}
      </div>
    </div>
  );
};

// Individual Bungee specimen cell
export const BungeeSpecimen: React.FC<{
  params: BungeeSpecimenParams;
  x: number;
  y: number;
  width: number;
  height: number;
}> = ({ params, x, y, width, height }) => {
  const {
    fontSizePx,
    strokeWidthPx,
    shadowOffsetX,
    shadowOffsetY,
    shadowBlurPx,
    text,
    color,
  } = params;

  const shadowEnabled = shadowBlurPx > 0 || shadowOffsetX > 0 || shadowOffsetY > 0;
  const dropShadow = shadowEnabled
    ? `drop-shadow(${shadowOffsetX}px ${shadowOffsetY}px ${shadowBlurPx}px rgba(0,0,0,0.7))`
    : "none";

  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: width,
        height: height,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: params.backgroundColor || "#2A2A2A",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          fontFamily: "'Bungee RG', 'Bungee', cursive, sans-serif",
          fontSize: fontSizePx,
          lineHeight: 1.2,
          color: color,
          WebkitTextStroke: `${strokeWidthPx}px #000000`,
          paintOrder: params.paintOrder || "stroke fill",
          filter: dropShadow,
          textTransform: "uppercase",
          whiteSpace: "pre-wrap",
          textAlign: "center",
          maxWidth: "90%",
        }}
      >
        {text}
      </div>
    </div>
  );
};

// Blur specimen cell (simulated via CSS backdrop-filter for visualization)
export const BlurSpecimen: React.FC<{
  params: BlurSpecimenParams;
  x: number;
  y: number;
  width: number;
  height: number;
}> = ({ params, x, y, width, height }) => {
  const { sigma, brightnessOffset } = params;
  
  // Simulate blur via backdrop-filter (for visualization; actual blur is FFmpeg-based in production)
  const blurValue = sigma > 0 ? `${sigma}px` : "0px";
  const brightnessValue = 1 + brightnessOffset; // Convert additive to multiplicative

  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: width,
        height: height,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#111111",
        overflow: "hidden",
        // Simulate blur effect (CSS approximation for specimen purposes)
        backdropFilter: `blur(${blurValue}) brightness(${brightnessValue})`,
        WebkitBackdropFilter: `blur(${blurValue}) brightness(${brightnessValue})`,
      }}
    >
      <div
        style={{
          color: "#FFFFFF",
          fontFamily: "sans-serif",
          fontSize: 14,
          textAlign: "center",
          backgroundColor: "rgba(0,0,0,0.5)",
          padding: 4,
          borderRadius: 4,
        }}
      >
        σ={sigma}, brightness={brightnessOffset}
      </div>
    </div>
  );
};

// Main SpecimenGrid composition
export const SpecimenGrid: React.FC<SpecimenGridProps> = ({
  montserrat,
  bungee,
  blur,
  cellWidth = 540,
  cellHeight = 300,
  standalone = true,
}) => {
  const mergedMontserrat: MontserratSpecimenParams = { ...DEFAULT_MONTSERRAT, ...(montserrat || {}) };
  const mergedBungee: BungeeSpecimenParams = { ...DEFAULT_BUNGEE, ...(bungee || {}) };
  const mergedBlur: BlurSpecimenParams = { ...DEFAULT_BLUR, ...(blur || {}) };

  const canvasWidth = layoutConfig.canvas.width;
  const canvasHeight = layoutConfig.canvas.height;

  // Layout: 2x2 grid (Montserrat top-left, Bungee top-right, Blur bottom-left, Combined bottom-right)
  const grid = [
    { type: "montserrat" as const, params: mergedMontserrat },
    { type: "bungee" as const, params: mergedBungee },
    { type: "blur" as const, params: mergedBlur },
    { type: "combined" as const, params: { montserrat: mergedMontserrat, bungee: mergedBungee, blur: mergedBlur } },
  ];

  return (
    <AbsoluteFill style={{ backgroundColor: "#000000" }}>
      <GlobalFontStyles />
      {grid.map((cell, index) => {
        const row = Math.floor(index / 2);
        const col = index % 2;
        const x = col * cellWidth;
        const y = row * cellHeight;

        switch (cell.type) {
          case "montserrat":
            return (
              <MontserratSpecimen
                key={`montserrat-${index}`}
                params={cell.params}
                x={x}
                y={y}
                width={cellWidth}
                height={cellHeight}
              />
            );
          case "bungee":
            return (
              <BungeeSpecimen
                key={`bungee-${index}`}
                params={cell.params}
                x={x}
                y={y}
                width={cellWidth}
                height={cellHeight}
              />
            );
          case "blur":
            return (
              <BlurSpecimen
                key={`blur-${index}`}
                params={cell.params}
                x={x}
                y={y}
                width={cellWidth}
                height={cellHeight}
              />
            );
          case "combined":
            // Combined cell: Montserrat + Bungee over blurred background
            return (
              <div
                key={`combined-${index}`}
                style={{
                  position: "absolute",
                  left: x,
                  top: y,
                  width: cellWidth,
                  height: cellHeight,
                  backgroundColor: "#000000",
                  overflow: "hidden",
                }}
              >
                {/* Blur background */}
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: "100%",
                    backdropFilter: `blur(${cell.params.blur.sigma}px) brightness(${1 + cell.params.blur.brightnessOffset})`,
                    WebkitBackdropFilter: `blur(${cell.params.blur.sigma}px) brightness(${1 + cell.params.blur.brightnessOffset})`,
                  }}
                />
                {/* Montserrat watermark */}
                <div
                  style={{
                    position: "absolute",
                    top: cellHeight / 3,
                    left: "50%",
                    transform: "translateX(-50%)",
                    color: cell.params.montserrat.color,
                    fontFamily: "'Montserrat', sans-serif",
                    fontWeight: cell.params.montserrat.fontWeight,
                    fontSize: cell.params.montserrat.fontSizePx,
                    letterSpacing: "0.08em",
                    opacity: cell.params.montserrat.opacity,
                    textShadow: "none",
                  }}
                >
                  {cell.params.montserrat.text}
                </div>
                {/* Bungee subtitle */}
                <div
                  style={{
                    position: "absolute",
                    top: (2 * cellHeight) / 3,
                    left: "50%",
                    transform: "translateX(-50%)",
                    fontFamily: "'Bungee RG', 'Bungee', cursive, sans-serif",
                    fontSize: cell.params.bungee.fontSizePx,
                    lineHeight: 1.2,
                    color: cell.params.bungee.color,
                    WebkitTextStroke: `${cell.params.bungee.strokeWidthPx}px #000000`,
                    paintOrder: "stroke fill",
                    filter: cell.params.bungee.shadowBlurPx > 0 || cell.params.bungee.shadowOffsetX > 0 || cell.params.bungee.shadowOffsetY > 0
                      ? `drop-shadow(${cell.params.bungee.shadowOffsetX}px ${cell.params.bungee.shadowOffsetY}px ${cell.params.bungee.shadowBlurPx}px rgba(0,0,0,0.7))`
                      : "none",
                    textTransform: "uppercase",
                    textAlign: "center",
                  }}
                >
                  {cell.params.bungee.text}
                </div>
              </div>
            );
          default:
            return null;
        }
      })}
    </AbsoluteFill>
  );
};
