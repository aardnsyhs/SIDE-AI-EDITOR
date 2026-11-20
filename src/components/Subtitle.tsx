import React from "react";
import { useCurrentFrame, staticFile } from "remotion";
import { SubtitleCard } from "../types";
import typographyConfig from "../../config/typography.json";

interface SubtitleProps {
  cards: SubtitleCard[];
}

export const Subtitle: React.FC<SubtitleProps> = ({ cards }) => {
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
          fontSize: font_size_px,
          lineHeight: line_height,
          color: text_color,
          WebkitTextStroke: `${stroke_width_px}px ${stroke_color}`,
          textShadow: `${shadow.offset_x_px}px ${shadow.offset_y_px}px ${shadow.blur_px}px ${shadow.color}`,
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
