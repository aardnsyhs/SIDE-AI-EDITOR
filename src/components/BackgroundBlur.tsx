import React from "react";
import layoutConfig from "../../config/layout.json";

interface BackgroundBlurProps {
  videoSrc?: string;
}

export const BackgroundBlur: React.FC<BackgroundBlurProps> = ({ videoSrc }) => {
  const { top_blur } = layoutConfig.bands;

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
        <video
          src={videoSrc}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            filter: `blur(${top_blur.blur_sigma}px) brightness(${top_blur.brightness_factor})`,
            transform: "scale(1.15)", // Prevents blur edge artifacts
          }}
        />
      ) : (
        <div
          style={{
            width: "100%",
            height: "100%",
            background:
              "radial-gradient(circle at 50% 50%, #202020 0%, #050505 100%)",
          }}
        />
      )}
    </div>
  );
};
