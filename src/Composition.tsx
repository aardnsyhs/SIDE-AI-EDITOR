import React from "react";
import { AbsoluteFill } from "remotion";
import { BackgroundBlur } from "./components/BackgroundBlur";
import { Watermark } from "./components/Watermark";
import { Subtitle } from "./components/Subtitle";
import { CompositionProps } from "./types";
import layoutConfig from "../config/layout.json";

export const SideVideoComposition: React.FC<CompositionProps> = ({
  sourceVideoSrc,
  subtitles,
  watermarkText = "[ SIDE ] • oX",
}) => {
  const { top_blur, center_sharp } = layoutConfig.bands;

  return (
    <AbsoluteFill style={{ backgroundColor: "#000000", overflow: "hidden" }}>
      {/* Layer 1: Ambient Gaussian Blurred Background */}
      <BackgroundBlur videoSrc={sourceVideoSrc} />

      {/* Layer 2: Center Crisp Gameplay (1080x1000 px, Y: 460 to 1460) */}
      <div
        style={{
          position: "absolute",
          top: top_blur.y_end,
          left: 0,
          width: center_sharp.width,
          height: center_sharp.height,
          overflow: "hidden",
        }}
      >
        {sourceVideoSrc ? (
          <video
            src={sourceVideoSrc}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />
        ) : (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: "#181818",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#666666",
              fontFamily: "sans-serif",
              fontSize: 32,
            }}
          >
            Gameplay Frame (1080x1000)
          </div>
        )}
      </div>

      {/* Layer 3: Watermark Component (Y: 431) */}
      <Watermark text={watermarkText} />

      {/* Layer 4: Subtitle Component (Y: 1562) */}
      <Subtitle cards={subtitles} />
    </AbsoluteFill>
  );
};
