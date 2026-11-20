import React from "react";
import { Composition, staticFile } from "remotion";
import { SideVideoComposition } from "./Composition";
import layoutConfig from "../config/layout.json";

export const Root: React.FC = () => {
  return (
    <>
      <Composition
        id="SideVideo"
        component={SideVideoComposition}
        durationInFrames={60 * 15} // Exact 15s (900 frames @ 60fps)
        fps={layoutConfig.canvas.fps}
        width={layoutConfig.canvas.width}
        height={layoutConfig.canvas.height}
        defaultProps={{
          sourceVideoSrc: staticFile("qsv_base_15s.mp4"),
          precomposited: true,
          subtitles: [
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
          ],
          watermarkText: "[ SIDE ] • oX",
        }}
      />
    </>
  );
};
