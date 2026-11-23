import React, { useState, useEffect } from "react";
import { staticFile, delayRender, continueRender } from "remotion";
import typographyConfig from "../../config/typography.json";

interface WatermarkProps {
  text?: string;
  fontSize?: number;
  opacity?: number;
  shadow?: boolean;
}

export const Watermark: React.FC<WatermarkProps> = ({
  text = typographyConfig.watermark.text,
  fontSize,
  opacity,
  shadow: shadowOverride,
}) => {
  const [handle] = useState(() => delayRender("Loading Montserrat-Bold font"));

  useEffect(() => {
    if (typeof document !== "undefined" && document.fonts) {
      document.fonts.ready
        .then(() => {
          const isLoaded = document.fonts.check("700 38px Montserrat");
          if (!isLoaded) {
            console.warn("Montserrat 700 font check returned false; continuing render");
          }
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

  const { anchor_y, font_size_px, text_color, font_weight, shadow } =
    typographyConfig.watermark;

  const effectiveFontSize = fontSize ?? font_size_px;
  const effectiveColor = opacity !== undefined ? `rgba(255, 255, 255, ${opacity})` : text_color;
  
  // Single Source of Truth: if shadow is disabled in config and not overridden, use "none"
  const isShadowEnabled = shadowOverride !== undefined ? shadowOverride : shadow?.enabled;
  const effectiveShadow = isShadowEnabled ? "0px 1px 3px rgba(0, 0, 0, 0.6)" : "none";

  return (
    <>
      <style>
        {`
          @font-face {
            font-family: 'Montserrat';
            src: url('${staticFile("fonts/Montserrat-Bold.ttf")}') format('truetype');
            font-weight: 700;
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
          color: effectiveColor,
          fontFamily: "'Montserrat', sans-serif",
          fontWeight: font_weight,
          fontSize: effectiveFontSize,
          letterSpacing: "0.08em",
          whiteSpace: "nowrap",
          pointerEvents: "none",
          userSelect: "none",
          zIndex: 10,
          textShadow: effectiveShadow,
        }}
      >
        {text}
      </div>
    </>
  );
};
