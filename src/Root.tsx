import React from "react";
import { Composition, staticFile } from "remotion";
import { SideVideoComposition } from "./Composition";
import { SpecimenGrid, MontserratSpecimenParams, BungeeSpecimenParams, BlurSpecimenParams } from "./specimens/SpecimenGrid";
import { CompositionProps } from "./types";
import layoutConfig from "../config/layout.json";

const defaultSubtitles = [
  {
    id: "slice-sub-1",
    startFrame: 30,
    endFrame: 180,
    text: "MENGKUDETA NEGARA INI",
  },
  {
    id: "slice-sub-2",
    startFrame: 210,
    endFrame: 450,
    text: "SATU SETENGAH JAM NELPON\nKAN",
  },
  {
    id: "slice-sub-3",
    startFrame: 480,
    endFrame: 750,
    text: "INI BUKAN MAIN MAIN",
  },
  {
    id: "slice-sub-4",
    startFrame: 780,
    endFrame: 880,
    text: "KITA HARUS SIAP",
  },
];

export const Root: React.FC = () => {
  return (
    <>
      {/* 1. Baseline Phase 2B Composition with Dynamic Metadata Support */}
      <Composition
        id="SideVideo"
        component={SideVideoComposition as any}
        calculateMetadata={({ props }) => {
          const fps = layoutConfig.canvas.fps || 60;
          const durationInFrames =
            (props as any)?.durationInFrames ||
            ((props as any)?.durationInSeconds
              ? Math.round((props as any).durationInSeconds * fps)
              : 60 * 15);
          return {
            durationInFrames: Math.max(1, durationInFrames),
            fps,
            width: layoutConfig.canvas.width,
            height: layoutConfig.canvas.height,
            props: {
              ...(props as any),
              durationInFrames,
            },
          };
        }}
        durationInFrames={60 * 15}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("qsv_base_15s.mp4"),
          precomposited: true,
          subtitles: defaultSubtitles,
          watermarkText: "[ SIDE ] • oX",
        }}
      />

      {/* 2. Calibration Test: Typography Candidate A (Moderate 36px/54px) */}
      <Composition
        id="SideVideo-Calib-Typo-CandidateA"
        component={SideVideoComposition as any}
        durationInFrames={60 * 15}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("qsv_base_15s.mp4"),
          precomposited: true,
          subtitles: defaultSubtitles,
          watermarkText: "[ SIDE ] • oX",
          typographyOverrides: {
            watermarkFontSize: 36,
            watermarkOpacity: 0.90,
            watermarkShadow: false,
            subtitleFontSize: 54,
            subtitleStrokeWidth: 3.0,
            subtitleShadow: false,
          },
        }}
      />

      {/* 3. Calibration Test: Typography Candidate B (Primary Proposed 38px/58px) */}
      <Composition
        id="SideVideo-Calib-Typo-CandidateB"
        component={SideVideoComposition as any}
        durationInFrames={60 * 15}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("qsv_base_15s.mp4"),
          precomposited: true,
          subtitles: defaultSubtitles,
          watermarkText: "[ SIDE ] • oX",
          typographyOverrides: {
            watermarkFontSize: 38,
            watermarkOpacity: 0.90,
            watermarkShadow: false,
            subtitleFontSize: 58,
            subtitleStrokeWidth: 3.0,
            subtitleShadow: false,
          },
        }}
      />

      {/* 4. Calibration Test: Combined Candidate with Calibrated BoxBlur */}
      <Composition
        id="SideVideo-Calib-Combined-BoxBlur"
        component={SideVideoComposition as any}
        durationInFrames={60 * 15}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("calib_base_boxblur10.mp4"),
          precomposited: true,
          subtitles: defaultSubtitles,
          watermarkText: "[ SIDE ] • oX",
          typographyOverrides: {
            watermarkFontSize: 38,
            watermarkOpacity: 0.90,
            watermarkShadow: false,
            subtitleFontSize: 58,
            subtitleStrokeWidth: 3.0,
            subtitleShadow: false,
          },
        }}
      />

      {/* 5. Calibration Test: Combined Candidate with Calibrated GBlur */}
      <Composition
        id="SideVideo-Calib-Combined-GBlur"
        component={SideVideoComposition as any}
        durationInFrames={60 * 15}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("calib_base_gblur12.mp4"),
          precomposited: true,
          subtitles: defaultSubtitles,
          watermarkText: "[ SIDE ] • oX",
          typographyOverrides: {
            watermarkFontSize: 38,
            watermarkOpacity: 0.90,
            watermarkShadow: false,
            subtitleFontSize: 58,
            subtitleStrokeWidth: 3.0,
            subtitleShadow: false,
          },
        }}
      />

      {/* Phase 3: Specimen Grid Composition for Calibration */}
      <Composition
        id="SpecimenGrid"
        component={SpecimenGrid}
        durationInFrames={1}
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          standalone: true,
        }}
      />
    </>
  );
};
