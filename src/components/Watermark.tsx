import React from "react";
import typographyConfig from "../../config/typography.json";

interface WatermarkProps {
  text?: string;
}

export const Watermark: React.FC<WatermarkProps> = ({
  text = typographyConfig.watermark.text,
}) => {
  const { anchor_y, font_size_px, text_color, font_weight } =
    typographyConfig.watermark;

  return (
    <div
      style={{
        position: "absolute",
        top: anchor_y,
        left: "50%",
        transform: "translate(-50%, -50%)",
        color: text_color,
        fontFamily: "'Montserrat', sans-serif",
        fontWeight: font_weight,
        fontSize: font_size_px,
        letterSpacing: "0.08em",
        whiteSpace: "nowrap",
        pointerEvents: "none",
        userSelect: "none",
        zIndex: 10,
        textShadow: "0px 1px 3px rgba(0, 0, 0, 0.6)",
      }}
    >
      {text}
    </div>
  );
};
