import React, { useState, useEffect } from "react";
import { useCurrentFrame, staticFile, delayRender, continueRender } from "remotion";
import { SubtitleCard } from "../types";
import typographyConfig from "../../config/typography.json";

interface SubtitleProps {
  cards: SubtitleCard[];
  fontSize?: number;
  strokeWidth?: number;
  shadow?: boolean;
}

export const Subtitle: React.FC<SubtitleProps> = ({
  cards,
  fontSize,
  strokeWidth,
  shadow: shadowOverride,
}) => {
  const [handle] = useState(() => delayRender("Loading Bungee-Regular font"));

  useEffect(() => {
    if (typeof document !== "undefined" && document.fonts) {
      document.fonts.ready
        .then(() => {
          continueRender(handle);
        })
        .catch((err) => {
          console.error("Font loading error:", err);
          continueRender(handle);
        });
    } else {
      continueRender(handle);
    }
  }, [handle]);

  const frame = useCurrentFrame();
  const currentCard = cards.find(
    (c) => frame >= c.startFrame && frame < c.endFrame
  );

  if (!currentCard) {
    return null;
  }

  const {
    anchor_y,
    font_size_px,
    text_color,
    stroke_color,
    stroke_width_px,
    shadow,
    max_width_px,
    line_height,
  } = typographyConfig.subtitles;

  const effectiveFontSize = fontSize ?? font_size_px;
  const effectiveStrokeWidth = strokeWidth ?? stroke_width_px;
  
  // Single Source of Truth: if shadow is disabled in config and not overridden, use "none"
  const isShadowEnabled = shadowOverride !== undefined ? shadowOverride : shadow?.enabled;
  const effectiveDropShadow = isShadowEnabled
    ? `drop-shadow(${shadow.offset_x_px}px ${shadow.offset_y_px}px ${shadow.blur_px}px ${shadow.color})`
    : "none";

  return (
    <>
      <style>
        {`
          @font-face {
            font-family: 'Bungee RG';
            src: url('${staticFile("fonts/Bungee-Regular.ttf")}') format('truetype');
            font-weight: normal;
            font-style: normal;
          }
        `}
      </style>
      <div
        style={{
          position: "absolute",
          top: anchor_y,
          left: "50%",
          transform: "translate(-50%, -50%)",
          maxWidth: max_width_px,
          width: "90%",
          textAlign: "center",
          fontFamily: "'Bungee RG', 'Bungee', cursive, sans-serif",
          fontSize: effectiveFontSize,
          lineHeight: line_height,
          color: text_color,
          WebkitTextStroke: `${effectiveStrokeWidth}px ${stroke_color}`,
          paintOrder: "stroke fill",
          filter: effectiveDropShadow,
          textTransform: "uppercase",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          zIndex: 20,
          pointerEvents: "none",
          userSelect: "none",
        }}
      >
        {currentCard.text}
      </div>
    </>
  );
};
