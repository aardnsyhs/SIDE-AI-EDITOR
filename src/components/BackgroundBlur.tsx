import React from "react";
import { Video } from "remotion";
import layoutConfig from "../../config/layout.json";

interface BackgroundBlurProps {
  videoSrc?: string;
}

export const BackgroundBlur: React.FC<BackgroundBlurProps> = ({ videoSrc }) => {
  const { top_blur } = layoutConfig.bands;
  const brightnessValue = 1.0 + (top_blur.brightness_offset ?? -0.02);

  return (
    <div
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        overflow: "hidden",
        backgroundColor: "#050505",
      }}
    >
      {videoSrc ? (
        <Video
          src={videoSrc}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            filter: `blur(${top_blur.blur_sigma}px) brightness(${brightnessValue})`,
            transform: "scale(1.15)", // Prevents blur edge bleed
          }}
        />
      ) : (
        <div
          style={{
            width: "100%",
            height: "100%",
            background:
              "linear-gradient(180deg, #1e3c72 0%, #2a5298 25%, #2c3e50 50%, #050505 100%)",
            filter: `blur(${top_blur.blur_sigma}px) brightness(${brightnessValue})`,
            transform: "scale(1.15)",
          }}
        />
      )}
    </div>
  );
};
