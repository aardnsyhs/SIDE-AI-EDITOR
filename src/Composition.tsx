import React from "react";
import { AbsoluteFill, Video, staticFile } from "remotion";
import { BackgroundBlur } from "./components/BackgroundBlur";
import { Watermark } from "./components/Watermark";
import { Subtitle } from "./components/Subtitle";
import { CompositionProps } from "./types";
import layoutConfig from "../config/layout.json";

export const SideVideoComposition: React.FC<CompositionProps> = ({
  sourceVideoSrc,
  subtitles,
  watermarkText = "[ SIDE ] • oX",
  precomposited = false,
  typographyOverrides,
}) => {
  const { top_blur, center_sharp } = layoutConfig.bands;

  const resolvedVideoSrc =
    sourceVideoSrc &&
    !sourceVideoSrc.startsWith("http://") &&
    !sourceVideoSrc.startsWith("https://") &&
    !sourceVideoSrc.startsWith("blob:") &&
    !sourceVideoSrc.startsWith("/")
      ? staticFile(sourceVideoSrc)
      : sourceVideoSrc;

  return (
    <AbsoluteFill style={{ backgroundColor: "#000000", overflow: "hidden" }}>
      {precomposited ? (
        /* Hardware QSV precomposited base video (1080x1920) */
        <Video
          src={resolvedVideoSrc}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
          }}
        />
      ) : (
        <>
          {/* Layer 1: Ambient Gaussian Blurred Background (Y: 0 to 1920) */}
          <BackgroundBlur videoSrc={resolvedVideoSrc} />

          {/* Layer 2: Center Crisp Gameplay (1080x1000 px, Y: 460 to 1460) */}
          <div
            style={{
              position: "absolute",
              top: top_blur.y_end,
              left: 0,
              width: center_sharp.width,
              height: center_sharp.height,
              overflow: "hidden",
              backgroundColor: "#111111",
            }}
          >
            {sourceVideoSrc ? (
              <Video
                src={sourceVideoSrc}
                style={{
                  position: "absolute",
                  left: "50%",
                  top: 0,
                  height: "100%",
                  width: "auto",
                  transform: "translateX(-50%)",
                  objectFit: "cover",
                }}
              />
            ) : (
              <div
                style={{
                  position: "absolute",
                  left: "50%",
                  top: 0,
                  width: 1778, // Exact 16:9 width scaled to 1000px height
                  height: 1000,
                  transform: "translateX(-50%)",
                  background: "linear-gradient(135deg, #1d2671 0%, #c33764 100%)",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  boxShadow: "inset 0 0 100px rgba(0,0,0,0.5)",
                }}
              >
                <div
                  style={{
                    color: "#ffffff",
                    fontFamily: "sans-serif",
                    fontSize: 36,
                    fontWeight: "bold",
                  }}
                >
                  GTA V RP GAMEPLAY (16:9 Center Crop)
                </div>
                <div
                  style={{
                    color: "#dddddd",
                    fontFamily: "monospace",
                    fontSize: 22,
                    marginTop: 10,
                  }}
                >
                  Sharp Window: 1080 x 1000 px | Symmetrical 460 / 1000 / 460
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* Layer 3: Watermark Component (Y: 431) */}
      <Watermark
        text={watermarkText}
        fontSize={typographyOverrides?.watermarkFontSize}
        opacity={typographyOverrides?.watermarkOpacity}
        shadow={typographyOverrides?.watermarkShadow}
      />

      {/* Layer 4: Subtitle Component (Y: 1562) */}
      <Subtitle
        cards={subtitles}
        fontSize={typographyOverrides?.subtitleFontSize}
        strokeWidth={typographyOverrides?.subtitleStrokeWidth}
        shadow={typographyOverrides?.subtitleShadow}
      />
    </AbsoluteFill>
  );
};
